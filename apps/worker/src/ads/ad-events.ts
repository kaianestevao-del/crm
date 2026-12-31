import { AdClick, getPrismaClient } from "@crm/db";
import { AD_EVENT_UNCONFIRMED, AdEventName, META_GRAPH_API_BASE, firstPurchaseAfterClick } from "@crm/shared";

const prisma = getPrismaClient();

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Meta refuses events older than 7 days; the margin leaves room for the retries.
const MAX_EVENT_AGE = 6.5 * DAY;
// Time to undo a card dropped in the wrong column or a payment typed wrong before Meta hears it.
const SETTLE = 10 * MINUTE;
const MAX_CLICK_AGE = 90 * DAY;
const MAX_ATTEMPTS = 6;

// Reads what already happened in the CRM instead of hooking into each place that moves a deal
// (Kanban, AI, Funil, MCP, imports), so no path can be forgotten and a restart loses nothing.
export async function sweepAdEvents(now = new Date()) {
  const orgs = await prisma.organization.findMany({
    where: { adEventsEnabled: true, adEventsEnabledAt: { not: null }, adEventsDatasetId: { not: null } },
    select: { id: true, adEventsEnabledAt: true, adEventsDatasetId: true, adEventsQualifiedStageId: true },
  });
  for (const org of orgs) {
    try {
      await detectEvents(org.id, org.adEventsEnabledAt!, org.adEventsQualifiedStageId, now);
      await sendPending(org.id, org.adEventsDatasetId!, now);
    } catch (err) {
      console.error("ad_events_sweep_failed", { organizationId: org.id, err });
    }
  }
}

async function detectEvents(organizationId: string, enabledAt: Date, qualifiedStageId: string | null, now: Date) {
  const contacts = await prisma.contact.findMany({
    where: {
      organizationId,
      adClicks: { some: { clickedAt: { gte: new Date(now.getTime() - MAX_CLICK_AGE) }, ctwaClid: { not: null } } },
    },
    select: {
      id: true,
      adClicks: { orderBy: { clickedAt: "asc" } },
      adEvents: { select: { eventName: true } },
      deals: {
        select: {
          payments: { select: { id: true, value: true, paidAt: true } },
          stageHistory: {
            where: { stageId: qualifiedStageId ?? "" },
            select: { enteredAt: true, exitedAt: true },
            orderBy: { enteredAt: "asc" },
          },
        },
      },
    },
  });

  // Nothing from before the switch was turned on is ever sent.
  const oldest = new Date(Math.max(enabledAt.getTime(), now.getTime() - MAX_EVENT_AGE));

  for (const contact of contacts) {
    const firstClickAt = contact.adClicks[0].clickedAt;
    const { purchase, existingCustomer } = firstPurchaseAfterClick(
      contact.deals.flatMap((d) => d.payments),
      firstClickAt,
    );
    if (existingCustomer) continue; // already a patient: nothing about her goes to Meta

    const done = new Set(contact.adEvents.map((e) => e.eventName));
    const add = async (
      eventName: AdEventName,
      happenedAt: Date,
      extra: { value?: number; paymentId?: string; sendAfter?: Date } = {},
    ) => {
      if (done.has(eventName)) return;
      // A payment typed with only a date is saved as noon: keep it after the click, never ahead of now.
      const eventTime = new Date(Math.min(Math.max(happenedAt.getTime(), firstClickAt.getTime()), now.getTime()));
      if (eventTime < oldest) return;
      const click = lastClickBefore(contact.adClicks, eventTime);
      if (!click) return;
      await prisma.adEvent.createMany({
        data: [{ organizationId, contactId: contact.id, adClickId: click.id, eventName, eventTime, ...extra }],
        skipDuplicates: true,
      });
    };

    await add("LeadSubmitted", firstClickAt);

    const settled = contact.deals
      .flatMap((d) => d.stageHistory)
      .filter((h) => h.enteredAt >= firstClickAt && (h.exitedAt ?? now).getTime() - h.enteredAt.getTime() >= SETTLE)
      .sort((a, b) => a.enteredAt.getTime() - b.enteredAt.getTime())[0];
    if (settled) await add("QualifiedLead", settled.enteredAt);

    if (purchase) {
      await add("Purchase", purchase.paidAt, {
        value: purchase.value,
        paymentId: purchase.id,
        sendAfter: new Date(now.getTime() + SETTLE),
      });
    }
  }
}

function lastClickBefore(clicks: AdClick[], at: Date) {
  return clicks.filter((c) => c.ctwaClid && c.clickedAt <= at).pop();
}

async function sendPending(organizationId: string, datasetId: string, now: Date) {
  // The process died mid-send: Meta may or may not have it, and it doesn't deduplicate, so
  // sending again could count a sale twice.
  await prisma.adEvent.updateMany({
    where: { organizationId, status: "SENDING", updatedAt: { lt: new Date(now.getTime() - SETTLE) } },
    data: { status: "FAILED", error: AD_EVENT_UNCONFIRMED },
  });

  const events = await prisma.adEvent.findMany({
    where: { organizationId, status: "PENDING", sendAfter: { lte: now } },
    include: { adClick: true },
    orderBy: { eventTime: "asc" },
    take: 50,
  });
  if (events.length === 0) return;

  const session = await prisma.whatsappSession.findFirst({
    where: { organizationId, provider: "CLOUD_API", archivedAt: null, cloudApiAccessToken: { not: null } },
    select: { cloudApiAccessToken: true, cloudApiWabaId: true },
  });
  if (!session) return;

  for (const event of events) {
    let value = event.value;
    if (event.eventName === "Purchase") {
      const payment = event.paymentId
        ? await prisma.dealPayment.findUnique({ where: { id: event.paymentId }, select: { value: true } })
        : null;
      if (!payment || payment.value <= 0) {
        // Removed in time. Dropping the row lets the corrected payment be picked up next.
        await prisma.adEvent.delete({ where: { id: event.id } });
        continue;
      }
      value = payment.value;
    }

    const claimed = await prisma.adEvent.updateMany({
      where: { id: event.id, status: "PENDING" },
      data: { status: "SENDING", attempts: { increment: 1 }, value },
    });
    if (claimed.count === 0) continue;

    const attempts = event.attempts + 1;
    const result = await postToMeta(datasetId, session.cloudApiAccessToken!, {
      event_name: event.eventName,
      event_time: Math.floor(event.eventTime.getTime() / 1000),
      event_id: event.id,
      action_source: "business_messaging",
      messaging_channel: "whatsapp",
      // Only the click id Meta itself created: no name, phone, objective or conversation.
      user_data: {
        whatsapp_business_account_id: event.adClick.wabaId ?? session.cloudApiWabaId,
        ctwa_clid: event.adClick.ctwaClid,
      },
      ...(event.eventName === "Purchase" ? { custom_data: { currency: "BRL", value } } : {}),
    });

    const retry = !result.ok && result.retryable && attempts < MAX_ATTEMPTS;
    await prisma.adEvent.update({
      where: { id: event.id },
      data: result.ok
        ? { status: "SENT", sentAt: new Date(), error: null }
        : {
            status: retry ? "PENDING" : "FAILED",
            error: result.error,
            sendAfter: new Date(now.getTime() + 2 ** attempts * MINUTE),
          },
    });
    if (!result.ok) console.error("ad_event_send_failed", { id: event.id, retry, error: result.error });
  }
}

type SendResult = { ok: true } | { ok: false; retryable: boolean; error: string };

async function postToMeta(datasetId: string, token: string, event: Record<string, unknown>): Promise<SendResult> {
  try {
    const res = await fetch(`${META_GRAPH_API_BASE}/${datasetId}/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ data: [event] }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => null)) as {
      events_received?: number;
      error?: { message?: string; error_user_msg?: string; is_transient?: boolean };
    } | null;
    if (res.ok && body?.events_received === 1) return { ok: true };
    const error = (body?.error?.error_user_msg ?? body?.error?.message ?? `HTTP ${res.status}`).slice(0, 500);
    return { ok: false, retryable: res.status === 429 || res.status >= 500 || !!body?.error?.is_transient, error };
  } catch (err) {
    // A timeout may have reached Meta, and a repeat would count twice; anything else never left.
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return { ok: false, retryable: !timedOut, error: timedOut ? AD_EVENT_UNCONFIRMED : "Sem conexão com a Meta." };
  }
}
