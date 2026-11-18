import { Queue, Worker } from "bullmq";
import { getPrismaClient, Message } from "@crm/db";
import {
  QUEUE_AI_REPLIES,
  QUEUE_AI_FOLLOW_UPS,
  QUEUE_OUTBOUND_MESSAGES,
  AiReplyJob,
  AiFollowUpJob,
  OutboundMessageSequenceJob,
  MessageDirection,
  MessageStatus,
  MessageType,
  OBJECTIVE_TAGS_PT,
  canonicalObjectiveTag,
} from "@crm/shared";
import {
  AiError,
  AiStage,
  AiTurn,
  allowedUrls,
  buildConversationContext,
  buildSystemPrompt,
  findActivationKeyword,
  findUnknownUrl,
  followUpAt,
  followUpTurn,
  generateAiReply,
  isBusinessHours,
} from "@crm/ai";
import { createRedisClient } from "../redis";
import { publishRealtimeEvent } from "../pubsub";
import { isContactTyping } from "./typing";
import { hasActiveFlowRun } from "../flows/flow-inbound";

const prisma = getPrismaClient();

const aiRepliesQueue = new Queue<AiReplyJob>(QUEUE_AI_REPLIES, { connection: createRedisClient() });
const aiFollowUpsQueue = new Queue<AiFollowUpJob>(QUEUE_AI_FOLLOW_UPS, { connection: createRedisClient() });
const outboundMessagesQueue = new Queue<OutboundMessageSequenceJob>(QUEUE_OUTBOUND_MESSAGES, { connection: createRedisClient() });

// Guard rails — the assistant must never run away with a conversation:
// - it waits 30s to 1min (random, so it doesn't feel like a bot) after the last inbound message,
//   so several short messages get one reply...
const DEBOUNCE_MIN_MS = 30_000;
const DEBOUNCE_MAX_MS = 60_000;
// - ...and while the customer is typing it keeps pushing the reply back, up to a limit;
const TYPING_RECHECK_MS = 10_000;
const MAX_TYPING_WAITS = 12;
// - at most this many replies per conversation in 24h, then it hands off to the team;
const MAX_REPLIES_PER_DAY = 25;
// - a reply longer than this (all its messages together) is not sent (hand off instead) — real
//   replies are a few short lines;
const MAX_REPLY_CHARS = 1200;
// Pause between the short messages of one reply, on top of each one's "digitando…".
const BETWEEN_MESSAGES_MS = 1_500;
// How much of the conversation the assistant reads.
const HISTORY_LIMIT = 40;

// How long "digitando…" shows before a reply goes out — roughly typing speed, within bounds.
function typingDuration(text: string) {
  return Math.min(8_000, Math.max(2_000, text.length * 30));
}

// Called for every live inbound message, right after it's recorded. Applies the keyword's origin
// tag, switches the assistant on for the conversation when the message matches an activation
// phrase, and schedules the (debounced) reply. Never sends anything itself. Returns whether a
// reply was scheduled.
export async function onInboundMessageForAi(organizationId: string, conversationId: string, contactId: string, message: Message) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { aiEnabled: true, anthropicApiKey: true, aiKeywords: true },
  });
  if (!org) return false;

  const keyword = message.content ? findActivationKeyword(message.content, org.aiKeywords) : null;
  if (keyword?.origin) await tagContact(organizationId, contactId, keyword.origin);

  if (!org.aiEnabled || !org.anthropicApiKey) return false;

  if (keyword) {
    // Only an automatic (null) conversation is switched on by a keyword — one an attendant or the
    // Inbox toggle switched off stays off.
    const switched = await prisma.conversation.updateMany({ where: { id: conversationId, aiEnabled: null }, data: { aiEnabled: true } });
    if (switched.count) publishRealtimeEvent({ type: "conversation.updated", organizationId, conversationId });
  }

  const delay = DEBOUNCE_MIN_MS + Math.floor(Math.random() * (DEBOUNCE_MAX_MS - DEBOUNCE_MIN_MS));
  await aiRepliesQueue.add(
    "reply",
    { organizationId, conversationId, messageId: message.id },
    { delay, jobId: `ai-${message.id}`, removeOnComplete: true, removeOnFail: 200 },
  );
  return true;
}

// Pushes the reply back a few seconds because the customer is still typing. False once it already
// waited long enough — then it answers anyway (a stuck "composing" must not silence it forever).
async function waitForTyping(job: AiReplyJob, sessionId: string, waJid: string) {
  const waits = job.typingWaits ?? 0;
  if (waits >= MAX_TYPING_WAITS || !isContactTyping(sessionId, waJid)) return false;
  await aiRepliesQueue.add(
    "reply",
    { ...job, typingWaits: waits + 1 },
    { delay: TYPING_RECHECK_MS, jobId: `ai-${job.messageId}-t${waits + 1}`, removeOnComplete: true, removeOnFail: 200 },
  );
  return true;
}

// Reuses the org's existing Tag for that objective (even one typed by hand as "Saúde em geral"),
// creating the canonical one only when there's none yet.
async function addObjectiveTag(organizationId: string, contactId: string, objective: string) {
  const tags = await prisma.tag.findMany({ where: { organizationId } });
  const tag =
    tags.find((t) => canonicalObjectiveTag(t.name) === objective) ??
    (await prisma.tag.upsert({
      where: { organizationId_name: { organizationId, name: objective } },
      update: {},
      create: { organizationId, name: objective },
    }));
  const added = await prisma.contactTag.createMany({ data: [{ contactId, tagId: tag.id }], skipDuplicates: true });
  if (added.count) publishRealtimeEvent({ type: "contact.updated", organizationId, contactId });
}

async function tagContact(organizationId: string, contactId: string, tagName: string) {
  const tag = await prisma.tag.upsert({
    where: { organizationId_name: { organizationId, name: tagName } },
    update: {},
    create: { organizationId, name: tagName },
  });
  await prisma.contactTag.createMany({ data: [{ contactId, tagId: tag.id }], skipDuplicates: true });
  publishRealtimeEvent({ type: "contact.updated", organizationId, contactId });
}

// What the assistant "sees" for each message — media it can't open is described, so it knows to
// hand off instead of pretending it read it.
function turnText(m: Message): string {
  const caption = m.content?.trim();
  switch (m.type) {
    case MessageType.TEXT:
      return caption ?? "";
    case MessageType.AUDIO:
      return m.transcript?.trim() ? `(áudio transcrito) ${m.transcript.trim()}` : "[enviou um áudio que não foi transcrito]";
    case MessageType.IMAGE:
      return caption ? `[enviou uma foto] ${caption}` : "[enviou uma foto]";
    case MessageType.VIDEO:
      return caption ? `[enviou um vídeo] ${caption}` : "[enviou um vídeo]";
    case MessageType.DOCUMENT:
      return caption ? `[enviou um documento] ${caption}` : "[enviou um documento]";
    case MessageType.STICKER:
      return "[enviou uma figurinha]";
    default:
      return caption ? caption : "[enviou uma mensagem que não dá para ler]";
  }
}

async function processAiReply(job: AiReplyJob) {
  const { organizationId, conversationId, messageId } = job;

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { contact: true },
  });
  if (!conversation) return;

  // Debounce: only the newest message's job answers. If anything came after this message (more
  // messages from the customer, or an attendant's reply), this job steps aside.
  const latest = await prisma.message.findFirst({ where: { conversationId }, orderBy: { createdAt: "desc" } });
  if (latest?.id !== messageId) return;

  if (await waitForTyping(job, conversation.whatsappSessionId, conversation.contact.waJid)) return;

  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
  if (!org.aiEnabled || !org.anthropicApiKey) return;
  // Only a conversation switched on by an activation keyword or the Inbox toggle — whatever the
  // contact's funnel stage (active or expired patient included), nothing else turns it on.
  if (conversation.aiEnabled !== true) return;
  // A Funil flow started after this reply was scheduled — the flow has the conversation now.
  if (await hasActiveFlowRun(conversationId)) return;

  const expiredPatient = await isExpiredPatient(organizationId, conversation.contactId);

  const repliesToday = await prisma.message.count({
    where: { conversationId, sentByAi: true, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
  });
  if (repliesToday >= MAX_REPLIES_PER_DAY) {
    await handOff(organizationId, conversationId, conversation.contactId, "Limite de respostas automáticas do dia atingido.");
    return;
  }

  const { turns, systemPrompt, context, allowed } = await loadAiInputs(org, conversation, expiredPatient);

  let reply;
  try {
    reply = await generateAiReply(org.anthropicApiKey, systemPrompt, turns, context);
  } catch (err) {
    console.error("ai_reply_failed", { conversationId, error: err instanceof AiError ? err.code : err });
    await handOff(organizationId, conversationId, conversation.contactId, "A IA não conseguiu responder (erro técnico). Responda manualmente.");
    return;
  }

  // Last checks before anything reaches the customer.
  let blocked: string | null = null;
  if (!reply.reply && !reply.handoff) blocked = "A IA gerou uma resposta vazia.";
  else if (reply.reply.length > MAX_REPLY_CHARS) blocked = "A IA gerou uma resposta longa demais.";
  else if (findUnknownUrl(reply.reply, allowed)) blocked = "A IA tentou enviar um link que não está cadastrado.";
  if (blocked) {
    console.error("ai_reply_blocked", { conversationId, blocked, reply: reply.reply });
    await handOff(organizationId, conversationId, conversation.contactId, blocked, reply.summary);
    return;
  }

  // The Claude call takes a few seconds — if someone wrote meanwhile, or the assistant was switched
  // off, drop this reply (a newer job, if any, answers with the full picture).
  const [stillLatest, fresh] = await Promise.all([
    prisma.message.findFirst({ where: { conversationId }, orderBy: { createdAt: "desc" }, select: { id: true } }),
    prisma.conversation.findUnique({ where: { id: conversationId }, select: { aiEnabled: true } }),
  ]);
  if (stillLatest?.id !== messageId || fresh?.aiEnabled === false) return;
  // She started typing while the reply was being written — ask again once she's done, with
  // whatever she adds.
  if (await waitForTyping(job, conversation.whatsappSessionId, conversation.contact.waJid)) return;

  const lastSentId = reply.messages.length ? await sendAiMessages(organizationId, conversation, reply.messages) : null;
  if (lastSentId && !reply.handoff && reply.followUp) await scheduleFollowUp(organizationId, conversationId, lastSentId);

  if (reply.objective && reply.objective !== conversation.contact.objective) {
    await prisma.contact.update({ where: { id: conversation.contactId }, data: { objective: reply.objective.slice(0, 200) } });
    publishRealtimeEvent({ type: "contact.updated", organizationId, contactId: conversation.contactId });
  }

  // The "Objetivo" tag the team used to add by hand — only one of the six fixed objectives.
  const objective = reply.objectiveTag ? canonicalObjectiveTag(reply.objectiveTag) : null;
  if (objective) await addObjectiveTag(organizationId, conversation.contactId, objective);

  await advanceDeal(org, conversation.contactId, conversation.contact.name ?? conversation.contact.phoneNumber, reply.stage).catch((err) =>
    console.error("ai_advance_deal_failed", err),
  );

  if (reply.handoff)
    await handOff(organizationId, conversationId, conversation.contactId, reply.handoffReason || "A IA transferiu a conversa.", reply.summary);
}

// Everything the assistant reads for one conversation: its history, the org's system prompt
// and the per-conversation context — shared by replies and follow-ups.
async function loadAiInputs(
  org: { id: string; name: string; aiPrompt: string; aiSchedulingEnabled: boolean; aiSchedulingUrl: string | null },
  conversation: { id: string; contact: { name: string | null; objective: string | null } },
  expiredPatient: boolean,
) {
  const history = await prisma.message.findMany({
    where: { conversationId: conversation.id, revokedAt: null },
    orderBy: { createdAt: "desc" },
    take: HISTORY_LIMIT,
  });
  const turns: AiTurn[] = history
    .reverse()
    .map((m) => ({ role: m.direction === MessageDirection.INBOUND ? ("customer" as const) : ("assistant" as const), text: turnText(m) }))
    .filter((t) => t.text);

  const [plans, links] = await Promise.all([
    prisma.aiPlan.findMany({ where: { organizationId: org.id }, orderBy: { order: "asc" } }),
    prisma.aiLink.findMany({ where: { organizationId: org.id }, orderBy: { order: "asc" } }),
  ]);
  const schedulingUrl = org.aiSchedulingEnabled && org.aiSchedulingUrl?.trim() ? org.aiSchedulingUrl.trim() : null;
  const systemPrompt = buildSystemPrompt(org.name, org.aiPrompt, plans, links, schedulingUrl, [...OBJECTIVE_TAGS_PT]);
  const context = buildConversationContext({
    contactName: conversation.contact.name,
    objective: conversation.contact.objective,
    expiredPatient,
  });
  return { turns, systemPrompt, context, allowed: allowedUrls(plans, links, schedulingUrl) };
}

async function isExpiredPatient(organizationId: string, contactId: string) {
  const deal = await prisma.deal.findFirst({
    where: { organizationId, contactId },
    orderBy: { createdAt: "desc" },
    include: { stage: true },
  });
  return deal?.stage.role === "LOST_PATIENT";
}

// One follow-up per silence: scheduled after each AI reply at the time followUpAt picks (inside
// her 24h window and business hours). Any later message — hers, an attendant's — makes it a no-op.
async function scheduleFollowUp(organizationId: string, conversationId: string, messageId: string) {
  const lastInbound = await prisma.message.findFirst({
    where: { conversationId, direction: MessageDirection.INBOUND },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!lastInbound) return;
  const at = followUpAt(lastInbound.createdAt, new Date());
  if (!at) return;
  await aiFollowUpsQueue.add(
    "follow-up",
    { organizationId, conversationId, messageId },
    { delay: at.getTime() - Date.now(), jobId: `followup-${messageId}`, removeOnComplete: true, removeOnFail: 200 },
  );
}

async function processFollowUp(job: AiFollowUpJob) {
  const { organizationId, conversationId, messageId } = job;
  const latest = await prisma.message.findFirst({ where: { conversationId }, orderBy: { createdAt: "desc" }, select: { id: true } });
  if (latest?.id !== messageId) return; // she answered, or someone else wrote

  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, include: { contact: true } });
  if (!conversation || conversation.aiEnabled !== true) return;
  const org = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
  if (!org.aiEnabled || !org.anthropicApiKey) return;
  if (await hasActiveFlowRun(conversationId)) return;

  // Safety net: the job could fire late (worker restart) — never outside business hours or the window.
  const lastInbound = await prisma.message.findFirst({
    where: { conversationId, direction: MessageDirection.INBOUND },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const now = new Date();
  if (!lastInbound || !isBusinessHours(now) || now.getTime() - lastInbound.createdAt.getTime() > 23.5 * 60 * 60 * 1000) return;

  const expiredPatient = await isExpiredPatient(organizationId, conversation.contactId);
  const { turns, systemPrompt, context, allowed } = await loadAiInputs(org, conversation, expiredPatient);
  const hours = Math.max(1, Math.round((now.getTime() - lastInbound.createdAt.getTime()) / 3_600_000));

  let reply;
  try {
    reply = await generateAiReply(org.anthropicApiKey, systemPrompt, [...turns, followUpTurn(hours)], context);
  } catch (err) {
    console.error("ai_follow_up_failed", { conversationId, error: err instanceof AiError ? err.code : err });
    return;
  }
  // A follow-up is a nudge, not a new turn: one message, or nothing if anything looks off.
  const text = reply.messages[0];
  if (reply.handoff || !text || text.length > MAX_REPLY_CHARS || findUnknownUrl(text, allowed)) {
    console.error("ai_follow_up_skipped", { conversationId, reply: reply.reply, handoff: reply.handoff });
    return;
  }
  const still = await prisma.message.findFirst({ where: { conversationId }, orderBy: { createdAt: "desc" }, select: { id: true } });
  if (still?.id !== messageId) return;
  await sendAiMessages(organizationId, conversation, [text]);
}

export function createAiFollowUpWorker() {
  return new Worker<AiFollowUpJob>(
    QUEUE_AI_FOLLOW_UPS,
    async (job) => {
      await processFollowUp(job.data);
    },
    { connection: createRedisClient(), concurrency: 5 },
  );
}

// Records each short message and sends them as one sequence job, so they reach the customer in
// order (separate jobs could run in parallel), each with its own "digitando…".
async function sendAiMessages(
  organizationId: string,
  conversation: { id: string; whatsappSessionId: string; contact: { waJid: string } },
  texts: string[],
): Promise<string | null> {
  // Cloud API shows "digitando…" against her last message.
  const lastInbound = await prisma.message.findFirst({
    where: { conversationId: conversation.id, direction: MessageDirection.INBOUND, waMessageId: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { waMessageId: true },
  });

  const steps: OutboundMessageSequenceJob["steps"] = [];
  for (const text of texts) {
    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEXT,
        content: text,
        status: MessageStatus.PENDING,
        sentByAi: true,
      },
    });
    publishRealtimeEvent({ type: "message.new", organizationId, conversationId: conversation.id, message });
    steps.push({
      messageId: message.id,
      text,
      typingMs: typingDuration(text),
      typingForWaMessageId: lastInbound?.waMessageId ?? undefined,
    });
  }
  await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: new Date() } });
  publishRealtimeEvent({ type: "conversation.updated", organizationId, conversationId: conversation.id });

  await outboundMessagesQueue.add("send-sequence", {
    organizationId,
    sessionId: conversation.whatsappSessionId,
    conversationId: conversation.id,
    waJid: conversation.contact.waJid,
    delayMs: BETWEEN_MESSAGES_MS,
    steps,
  });
  return steps[steps.length - 1]?.messageId ?? null;
}

// Switches the assistant off for this conversation and leaves the reason as a note on the contact,
// with the conversation marked unread so the team sees it.
async function handOff(organizationId: string, conversationId: string, contactId: string, reason: string, summary = "") {
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { aiEnabled: false, unreadCount: { increment: 1 }, status: "OPEN" },
  });
  await prisma.note.create({ data: { organizationId, contactId, content: `🤖 IA transferiu a conversa: ${reason}${summary ? `\nResumo: ${summary}` : ""}` } });
  publishRealtimeEvent({ type: "conversation.updated", organizationId, conversationId });
  publishRealtimeEvent({ type: "contact.updated", organizationId, contactId });
}

// Moves the lead along the stages picked in the AI tab — only forward, and only while the deal is
// in one of those stages (a deal the team put anywhere else is never touched). A contact with no
// deal yet gets one in the matching stage.
async function advanceDeal(
  org: { id: string; aiStageStartId: string | null; aiStageQualifyingId: string | null; aiStageNegotiationId: string | null },
  contactId: string,
  title: string,
  stage: AiStage,
) {
  const sequence = [org.aiStageStartId, org.aiStageQualifyingId, org.aiStageNegotiationId];
  const targetIndex = ["inicio", "qualificando", "negociacao"].indexOf(stage);
  // The furthest configured stage at or before the reported one.
  let targetId: string | null = null;
  for (let i = targetIndex; i >= 0 && !targetId; i--) targetId = sequence[i];
  if (!targetId) return;

  const target = await prisma.pipelineStage.findFirst({ where: { id: targetId, pipeline: { organizationId: org.id } } });
  if (!target) return;

  const deal = await prisma.deal.findFirst({ where: { organizationId: org.id, contactId }, orderBy: { createdAt: "desc" } });
  const lastInColumn = await prisma.deal.findFirst({ where: { stageId: target.id }, orderBy: { order: "desc" } });
  const order = (lastInColumn?.order ?? -1) + 1;

  if (!deal) {
    await prisma.$transaction(async (tx) => {
      const created = await tx.deal.create({
        data: { organizationId: org.id, pipelineId: target.pipelineId, stageId: target.id, contactId, title, order },
      });
      await tx.dealStageHistory.create({ data: { dealId: created.id, stageId: target.id, enteredAt: created.createdAt } });
    });
    return;
  }

  const currentIndex = sequence.indexOf(deal.stageId);
  if (currentIndex < 0 || sequence.indexOf(target.id) <= currentIndex) return;

  // Same bookkeeping as pipelines.controller.ts transitionDealStage, so the Dashboard's
  // time-in-stage metrics stay right.
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.deal.update({ where: { id: deal.id }, data: { stageId: target.id, pipelineId: target.pipelineId, order } });
    await tx.dealStageHistory.updateMany({ where: { dealId: deal.id, stageId: deal.stageId, exitedAt: null }, data: { exitedAt: now } });
    await tx.dealStageHistory.create({ data: { dealId: deal.id, stageId: target.id, enteredAt: now } });
  });
}

export function createAiReplyWorker() {
  return new Worker<AiReplyJob>(
    QUEUE_AI_REPLIES,
    async (job) => {
      await processAiReply(job.data);
    },
    // One reply at a time per worker slot is plenty; failures are logged and handed off above, so
    // BullMQ never retries a reply that might already have been sent.
    { connection: createRedisClient(), concurrency: 5 },
  );
}
