import { Request, Response } from "express";
import { z } from "zod";
import { AD_EVENT_UNCONFIRMED, META_GRAPH_API_BASE, Role, firstPurchaseAfterClick } from "@crm/shared";
import { prisma } from "../../prisma";
import { HttpError } from "../../utils/httpError";

function requireOwnerOrAdmin(req: Request) {
  const role = req.auth!.role;
  if (role !== Role.OWNER && role !== Role.ADMIN) throw new HttpError(403, "only_owner_or_admin_can_change_this");
}

export async function getAdEvents(req: Request, res: Response) {
  requireOwnerOrAdmin(req);
  const organizationId = req.auth!.organizationId;

  const [org, stages, events, contacts] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: organizationId } }),
    prisma.pipelineStage.findMany({
      where: { pipeline: { organizationId } },
      orderBy: [{ pipelineId: "asc" }, { order: "asc" }],
      select: { id: true, name: true },
    }),
    prisma.adEvent.findMany({
      where: { organizationId },
      orderBy: { eventTime: "desc" },
      take: 30,
      select: {
        id: true,
        eventName: true,
        eventTime: true,
        value: true,
        status: true,
        error: true,
        contact: { select: { name: true, phoneNumber: true } },
      },
    }),
    prisma.contact.findMany({
      where: { organizationId, adClicks: { some: {} } },
      select: {
        adClicks: { orderBy: { clickedAt: "asc" }, select: { adId: true, headline: true, clickedAt: true } },
        deals: {
          select: {
            payments: { select: { value: true, paidAt: true } },
            stageHistory: { select: { stageId: true, enteredAt: true } },
          },
        },
      },
    }),
  ]);

  const qualifiedStageId = org.adEventsQualifiedStageId ?? org.aiStageNegotiationId;

  // Results per ad come from the CRM itself, not from what was sent, so they work with the
  // notices turned off too. Each person counts once, for the last ad she clicked.
  const ads = new Map<string, { adId: string | null; headline: string | null; people: number; qualified: number; buyers: number; revenue: number }>();
  for (const contact of contacts) {
    const first = contact.adClicks[0];
    const last = contact.adClicks[contact.adClicks.length - 1];
    const { purchase, existingCustomer } = firstPurchaseAfterClick(contact.deals.flatMap((d) => d.payments), first.clickedAt);
    if (existingCustomer) continue;
    const key = last.adId ?? "";
    const row = ads.get(key) ?? { adId: last.adId, headline: last.headline, people: 0, qualified: 0, buyers: 0, revenue: 0 };
    row.people += 1;
    if (contact.deals.some((d) => d.stageHistory.some((h) => h.stageId === qualifiedStageId && h.enteredAt >= first.clickedAt))) {
      row.qualified += 1;
    }
    if (purchase) {
      row.buyers += 1;
      row.revenue += purchase.value;
    }
    ads.set(key, row);
  }

  res.json({
    enabled: org.adEventsEnabled,
    qualifiedStageId,
    stages,
    ads: [...ads.values()].sort((a, b) => b.revenue - a.revenue || b.people - a.people),
    events: events.map(({ contact, ...event }) => ({ ...event, contactName: contact.name ?? contact.phoneNumber })),
  });
}

// Meta keeps one dataset per WhatsApp account; this creates it, or returns the one that exists.
async function ensureDataset(organizationId: string): Promise<string> {
  const session = await prisma.whatsappSession.findFirst({
    where: { organizationId, provider: "CLOUD_API", archivedAt: null },
  });
  if (!session?.cloudApiAccessToken || !session.cloudApiWabaId) throw new HttpError(400, "whatsapp_official_required");

  const res = await fetch(`${META_GRAPH_API_BASE}/${session.cloudApiWabaId}/dataset`, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.cloudApiAccessToken}` },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  const body = (await res?.json().catch(() => null)) as { id?: string; error?: { message?: string } } | null;
  if (!res?.ok || !body?.id) {
    console.error("ad_events_dataset_failed", { status: res?.status, error: body?.error });
    throw new HttpError(502, "meta_dataset_failed");
  }
  return body.id;
}

const updateSchema = z.object({ enabled: z.boolean().optional(), qualifiedStageId: z.string().optional() });

export async function updateAdEvents(req: Request, res: Response) {
  requireOwnerOrAdmin(req);
  const organizationId = req.auth!.organizationId;
  const input = updateSchema.parse(req.body);
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });

  if (input.qualifiedStageId) {
    const stage = await prisma.pipelineStage.findFirst({
      where: { id: input.qualifiedStageId, pipeline: { organizationId } },
      select: { id: true },
    });
    if (!stage) throw new HttpError(404, "stage_not_found");
  }
  const stageId = input.qualifiedStageId ?? org.adEventsQualifiedStageId ?? org.aiStageNegotiationId;

  const turningOn = input.enabled === true && !org.adEventsEnabled;
  if (turningOn && !stageId) throw new HttpError(400, "qualified_stage_required");
  const datasetId = turningOn ? await ensureDataset(organizationId) : undefined;

  await prisma.organization.update({
    where: { id: organizationId },
    data: {
      adEventsQualifiedStageId: stageId,
      ...(turningOn ? { adEventsEnabled: true, adEventsEnabledAt: new Date(), adEventsDatasetId: datasetId } : {}),
      ...(input.enabled === false ? { adEventsEnabled: false } : {}),
    },
  });
  await getAdEvents(req, res);
}

export async function retryAdEvents(req: Request, res: Response) {
  requireOwnerOrAdmin(req);
  await prisma.adEvent.updateMany({
    where: {
      organizationId: req.auth!.organizationId,
      status: "FAILED",
      error: { not: AD_EVENT_UNCONFIRMED },
      eventTime: { gte: new Date(Date.now() - 6.5 * 24 * 60 * 60 * 1000) },
    },
    data: { status: "PENDING", attempts: 0, sendAfter: new Date() },
  });
  await getAdEvents(req, res);
}
