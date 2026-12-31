import { getPrismaClient } from "@crm/db";

const prisma = getPrismaClient();

// Sent by Meta only on the message born from a click on an ad (or on a post's button).
export interface CloudApiReferral {
  source_type?: string; // "ad" | "post"
  source_id?: string;
  source_url?: string;
  headline?: string;
  ctwa_clid?: string;
}

// Always recorded, even with the notices to Meta turned off: this alone tells which ad brought
// each person, and it can't be recovered later.
export async function recordAdClick(input: {
  organizationId: string;
  waJid: string;
  waMessageId: string;
  clickedAt: Date;
  wabaId: string | null;
  referral: CloudApiReferral;
}) {
  const { organizationId, waMessageId, referral } = input;
  if (referral.source_type !== "ad") return;

  const contact = await prisma.contact.findUnique({
    where: { organizationId_waJid: { organizationId, waJid: input.waJid } },
    select: { id: true },
  });
  if (!contact) return;

  await prisma.adClick.upsert({
    where: { organizationId_waMessageId: { organizationId, waMessageId } },
    update: {}, // Meta redelivers webhooks
    create: {
      organizationId,
      contactId: contact.id,
      waMessageId,
      ctwaClid: referral.ctwa_clid || null,
      adId: referral.source_id || null,
      headline: referral.headline || null,
      sourceUrl: referral.source_url || null,
      wabaId: input.wabaId,
      clickedAt: input.clickedAt,
    },
  });
}
