export enum Role {
  OWNER = "OWNER",
  ADMIN = "ADMIN",
  AGENT = "AGENT",
}

// Per-Agent module access. OWNER/ADMIN always see every module regardless of this list — it
// only ever restricts AGENT accounts, one on/off switch per module (no separate view/edit
// distinction, by request).
export const MODULE_KEYS = ["inbox", "contacts", "dashboard", "kanban", "autoatendimento"] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

export const MODULE_LABELS: Record<ModuleKey, string> = {
  inbox: "Caixa de Entrada",
  contacts: "Contatos",
  dashboard: "Dashboard",
  kanban: "Kanban",
  autoatendimento: "Autoatendimento",
};

// What a pipeline stage means for Dashboard metrics, independent of its display name (each
// org names its own stages) — assigned by the owner in Configurações.
export const PIPELINE_STAGE_ROLES = ["FOLLOW_UP", "UNFOLLOW", "ACTIVE_PATIENT", "LOST_PATIENT"] as const;
export type PipelineStageRole = (typeof PIPELINE_STAGE_ROLES)[number];
export const PIPELINE_STAGE_ROLE_LABELS: Record<PipelineStageRole, string> = {
  FOLLOW_UP: "Follow-up",
  UNFOLLOW: "Perdido (Unfollow)",
  ACTIVE_PATIENT: "Paciente Ativa",
  LOST_PATIENT: "Paciente Vencida",
};

// What a Deal's value refers to — set together with the value itself, from the conversation.
export const PLAN_TYPES = [
  "MENSAL",
  "TRIMESTRAL",
  "SEMESTRAL",
  "ANUAL",
  "DESAFIO_7",
  "DESAFIO_14",
  "DESAFIO_21",
  "DESAFIO_30",
  "AVULSO",
] as const;
export type PlanType = (typeof PLAN_TYPES)[number];

export const PLAN_TYPE_LABELS: Record<PlanType, string> = {
  MENSAL: "Mensal",
  TRIMESTRAL: "Trimestral",
  SEMESTRAL: "Semestral",
  ANUAL: "Anual",
  DESAFIO_7: "Desafio de 7 dias",
  DESAFIO_14: "Desafio de 14 dias",
  DESAFIO_21: "Desafio de 21 dias",
  DESAFIO_30: "Desafio de 30 dias",
  AVULSO: "Comprou avulso",
};

export const PAYMENT_METHODS = ["CREDIT_CARD", "PIX"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CREDIT_CARD: "Cartão de Crédito",
  PIX: "Pix",
};

// A contact's arrival month is stored as a single "Mês/Ano" Tag (e.g. "Setembro/2026") — set
// automatically by the worker on first contact, and editable from the Timeline picker in the
// conversation view. Shared so the worker (auto-tagging), API (Dashboard cohort query) and web
// (Timeline picker, and filtering these out of the generic tag dropdown) all agree on the format.
export const MONTH_NAMES_PT = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
] as const;

export function isMonthYearTagName(name: string): boolean {
  return new RegExp(`^(${MONTH_NAMES_PT.join("|")})/\\d{4}$`).test(name);
}

// Canonical acquisition-channel tags, applied from the Timeline picker (a contact can carry
// more than one — they may have reached out through different channels over time). Anything
// else falls into the Dashboard's "Outra origem" bucket.
export const ORIGIN_TAGS_PT = [
  "Link na Bio do Instagram",
  "Social Selling Instagram",
  "Social Selling WhatsApp",
  "Social Selling Stories",
  "Site",
  "Tráfego Pago",
  "Diagnóstico Nutricional",
  "Indicação",
  "Parcerias Médicas",
] as const;

// The only "Objetivo" tags a contact can carry — the contact's "+ Objetivo" picker, the Inbox
// filter and the AI assistant all use exactly this list. Any other Tag (origins, arrival month,
// old hand-made ones like "Paciente ativo") is never treated as an objective; patient status
// comes from the Kanban stage instead.
export const OBJECTIVE_TAGS_PT = [
  "Ganho de massa muscular",
  "Definição muscular",
  "Emagrecimento",
  "Saúde da mulher",
  "Saúde geral",
  "Tratamento e comportamento alimentar",
] as const;

// Accent-, case- and filler-word-insensitive, so a Tag created by hand as "Saúde em geral" or
// "ganho de massa muscular" still counts as the canonical objective.
function objectiveKey(name: string) {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !["e", "em", "de", "da", "do", "das", "dos"].includes(w))
    .join(" ");
}

// The canonical objective a Tag name stands for, or null when it isn't one of the six.
export function canonicalObjectiveTag(name: string): (typeof OBJECTIVE_TAGS_PT)[number] | null {
  const key = objectiveKey(name);
  return OBJECTIVE_TAGS_PT.find((o) => objectiveKey(o) === key) ?? null;
}

export function isObjectiveTagName(name: string): boolean {
  return canonicalObjectiveTag(name) !== null;
}

export enum SessionStatus {
  PENDING = "PENDING",
  CONNECTED = "CONNECTED",
  DISCONNECTED = "DISCONNECTED",
  LOGGED_OUT = "LOGGED_OUT",
}

export enum MessageDirection {
  INBOUND = "INBOUND",
  OUTBOUND = "OUTBOUND",
}

export enum MessageType {
  TEXT = "TEXT",
  IMAGE = "IMAGE",
  AUDIO = "AUDIO",
  VIDEO = "VIDEO",
  DOCUMENT = "DOCUMENT",
  STICKER = "STICKER",
  CONTACT = "CONTACT",
  LOCATION = "LOCATION",
  UNKNOWN = "UNKNOWN",
}

export enum MessageStatus {
  PENDING = "PENDING",
  SENT = "SENT",
  DELIVERED = "DELIVERED",
  READ = "READ",
  FAILED = "FAILED",
}

// Redis pub/sub channel used by the worker to notify the API of realtime events,
// which the API then relays to connected browser clients over Socket.IO.
export const REALTIME_CHANNEL = "crm:realtime";

// `status` is a plain string (not the SessionStatus enum) because these events cross a
// JSON serialization boundary (worker -> Redis -> API -> Socket.IO); the worker's copy of
// SessionStatus comes from the generated Prisma client, which is a structurally-compatible
// but nominally distinct type from the enum declared in this file.
export type RealtimeEvent =
  | { type: "session.qr"; organizationId: string; sessionId: string; qr: string }
  | { type: "session.pairingCode"; organizationId: string; sessionId: string; pairingCode: string }
  | { type: "session.status"; organizationId: string; sessionId: string; status: string; phoneNumber?: string | null }
  | { type: "message.new"; organizationId: string; conversationId: string; message: unknown }
  | { type: "message.updated"; organizationId: string; conversationId: string; message: unknown }
  | { type: "conversation.updated"; organizationId: string; conversationId: string }
  | { type: "contact.updated"; organizationId: string; contactId: string }
  | { type: "campaign.updated"; organizationId: string; campaignId: string };

// BullMQ queue names shared between the API (producer) and the worker (consumer).
export const QUEUE_OUTBOUND_MESSAGES = "outbound-messages";
export const QUEUE_SESSION_COMMANDS = "session-commands";
// Raw Meta webhook payloads land here (from the API's public webhook route) so the actual
// Contact/Conversation/Message writes happen in the worker, same as every other WhatsApp event.
export const QUEUE_INBOUND_CLOUD_MESSAGES = "inbound-cloud-messages";
// Producer and consumer both live in the worker process (it's the only one with access to
// the org's Groq key and the audio files), but the queue name is still shared so the API
// could enqueue directly in the future without going through the worker's HTTP surface.
export const QUEUE_TRANSCRIBE_AUDIO = "transcribe-audio";

// AI assistant replies: one delayed job per inbound message (jobId = message id). When it fires,
// it only answers if that message is still the conversation's latest — so a burst of short
// messages gets a single reply to all of them, see apps/worker/src/ai/ai-reply-worker.ts.
export const QUEUE_AI_REPLIES = "ai-replies";

export interface AiReplyJob {
  organizationId: string;
  conversationId: string;
  messageId: string;
  // How many times this reply was already pushed back because the customer was typing.
  typingWaits?: number;
}

// AI follow-up: one delayed job after each AI reply (jobId = the reply's last message id). When it
// fires it only sends if that message is still the conversation's latest — she didn't answer —
// see followUpAt in packages/ai and apps/worker/src/ai/ai-reply-worker.ts.
export const QUEUE_AI_FOLLOW_UPS = "ai-follow-ups";

export interface AiFollowUpJob {
  organizationId: string;
  conversationId: string;
  messageId: string;
}

// Funil (automação de fluxo): one job per step that has to happen later — a "wait" item, or the
// "no reply in X" timer of a block waiting for an answer. `token` must still match the run's,
// see FlowRun in the Prisma schema; see apps/worker/src/flows/flow-engine.ts.
export const QUEUE_FLOW_STEPS = "flow-steps";

export interface FlowStepJob {
  runId: string;
  token: string;
  // "continue" resumes after a wait item; "noReply" follows the block's no-reply arrow.
  kind: "continue" | "noReply";
}

export type FlowWaitUnit = "seconds" | "minutes" | "hours" | "days";

// What a "Mensagem" block sends, in order. A question or buttons item stops the block until she
// answers; buttons must be the block's last item (each button has its own arrow out).
export type FlowItem =
  | { id: string; kind: "text"; text: string }
  | { id: string; kind: "media"; mediaType: "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT"; url: string; caption?: string; fileName?: string }
  | { id: string; kind: "wait"; amount: number; unit: FlowWaitUnit }
  | { id: string; kind: "question"; text: string; saveTo: "name" | "objective" | "note" | "none" }
  | { id: string; kind: "buttons"; text: string; buttons: { id: string; label: string }[] }
  | { id: string; kind: "link"; text: string; label: string; url: string };

export type FlowAction =
  | { kind: "addTag"; tag: string }
  | { kind: "removeTag"; tag: string }
  | { kind: "moveStage"; stageId: string }
  // Ends the flow and lets the AI assistant take the conversation from here.
  | { kind: "startAi" }
  // Ends the flow, switches the AI off and leaves a note for the team (conversation marked unread).
  | { kind: "handoff"; note: string };

export type FlowNode =
  | {
      id: string;
      type: "trigger";
      position: { x: number; y: number };
      // oncePerContact: a contact who already received this flow doesn't start it again.
      data: { keywords: string[]; oncePerContact?: boolean };
    }
  | {
      id: string;
      type: "message";
      position: { x: number; y: number };
      data: { title?: string; items: FlowItem[]; noReplyAfter?: { amount: number; unit: FlowWaitUnit } };
    }
  | { id: string; type: "action"; position: { x: number; y: number }; data: { title?: string; actions: FlowAction[] } };

// sourceHandle: "next", "noReply" or "btn:<button id>".
export interface FlowEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
}

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

// The editor's numbers (GET /flows/:id/stats). Every count is of runs (one per time a contact
// went through the flow), so a block's percentages compare against how many runs reached it.
export interface FlowNodeStats {
  entered: number;
  delivered: number;
  read: number;
  failed: number;
  answered: number;
  noReply: number;
  // Button id → runs that tapped it.
  buttons: Record<string, number>;
}

export interface FlowStats {
  runs: { total: number; contacts: number; done: number; active: number; stopped: number };
  nodes: Record<string, FlowNodeStats>;
}

export const FLOW_WAIT_UNIT_MS:Record<FlowWaitUnit, number> = {
  seconds: 1000,
  minutes: 60 * 1000,
  hours: 60 * 60 * 1000,
  days: 24 * 60 * 60 * 1000,
};

// WhatsApp's own limits for reply buttons (Cloud API): at most 3, titles up to 20 characters.
export const FLOW_MAX_BUTTONS = 3;
export const FLOW_BUTTON_LABEL_MAX = 20;

export interface TranscribeAudioJob {
  organizationId: string;
  messageId: string;
  // Absolute URL the audio file can be fetched from (see OutboundMessageJob.mediaUrl).
  mediaUrl: string;
}

export interface OutboundMessageJob {
  organizationId: string;
  sessionId: string;
  conversationId: string;
  messageId: string;
  waJid: string;
  text?: string;
  // Absolute URL (e.g. http://api-host:4000/uploads/...) so the worker process — which may
  // run on a different host than the API — can fetch the file regardless of where it's hosted.
  mediaUrl?: string;
  mediaType?: MessageType;
  mediaName?: string;
  // Set to send a Message Template instead of a free-form message — the only way to reach a
  // contact outside the 24h customer-service window (Campaigns always set this).
  templateName?: string;
  templateLanguage?: string;
  templateParams?: string[];
  // Picks the Meta endpoint: MARKETING templates go through the Marketing Messages API
  // (/marketing_messages), since Cloud API stops delivering marketing on Oct 13, 2027; every
  // other template (and every non-template message) stays on Cloud API's /messages.
  templateCategory?: "MARKETING" | "UTILITY";
  // Present only for campaign sends — the worker updates this CampaignRecipient's status
  // (SENT/FAILED) after attempting the send, alongside the regular Message it always creates.
  campaignRecipientId?: string;
  // Show "digitando…" to the contact for this long before sending (the AI assistant sets it so
  // its replies don't land out of nowhere). On Cloud API it needs typingForWaMessageId: Meta shows
  // the indicator as a reaction to her last message (and marks it read).
  typingMs?: number;
  typingForWaMessageId?: string;
  // Interactive messages (Funil). Cloud API sends real reply buttons / a link button; Baileys gets
  // the same thing as plain text (numbered options, or the link written out).
  buttons?: { id: string; title: string }[];
  ctaUrl?: { label: string; url: string };
}

// A multi-step quick reply (e.g. text, then a document, then a follow-up text) is sent as
// one job with job.name "send-sequence" instead of several separate "send" jobs — the
// outbound queue's concurrency (multiple *different* jobs run in parallel) would otherwise
// not guarantee these parts arrive to the customer in the order they were configured.
export interface OutboundMessageSequenceJob {
  organizationId: string;
  sessionId: string;
  conversationId: string;
  waJid: string;
  // Milliseconds to wait between each step's send (not before the first) — see
  // Organization.quickReplyStepDelaySeconds. Resolved once by the API when the job is built,
  // not re-read per step by the worker.
  delayMs?: number;
  steps: Omit<OutboundMessageJob, "organizationId" | "sessionId" | "conversationId" | "waJid">[];
}

export interface InboundCloudMessageJob {
  sessionId: string;
  organizationId: string;
  // Raw `entry[].changes[].value` object from Meta's webhook POST — parsed in the worker,
  // which is also where the Cloud API credentials needed to resolve media live.
  payload: unknown;
}

export const WHATSAPP_PROVIDERS = ["BAILEYS", "CLOUD_API"] as const;
export type WhatsappProvider = (typeof WHATSAPP_PROVIDERS)[number];

export type SessionCommand = "START" | "LOGOUT" | "RESTART";

export interface SessionCommandJob {
  sessionId: string;
  command: SessionCommand;
  // START only: request a pairing code for this phone number instead of a scannable QR code —
  // for a team member linking a number remotely, the way WhatsApp Web's own "link with phone
  // number" flow works.
  pairingPhoneNumber?: string;
}

// A single scheduled message tied to one conversation. The API enqueues this as a delayed
// BullMQ job (jobId = the ScheduledMessage row's id, so it can be cancelled by removing the
// job); the worker looks the row up by id when the delay elapses and sends it then.
export const QUEUE_SCHEDULED_MESSAGES = "scheduled-messages";

export interface ScheduledMessageJob {
  scheduledMessageId: string;
}

// Fires on a cron schedule (see daily-backup-worker.ts) — no payload needed, the processor
// always dumps the whole database fresh.
export const QUEUE_DAILY_BACKUP = "daily-backup";

// Same delayed-job pattern as QUEUE_SCHEDULED_MESSAGES (jobId = Campaign id, so a scheduled
// send can be cancelled with queue.remove(campaignId)) — but for the whole per-recipient
// dispatch loop instead of one message. An immediate send just uses delay: 0, so both the
// "send now" and "send later" paths in sendCampaign share this one code path in the worker.
export const QUEUE_CAMPAIGN_DISPATCH = "campaign-dispatch";

export interface CampaignDispatchJob {
  campaignId: string;
}

// Contact tags a campaign's template variable can use — a subset of the quick-reply tags
// (see applyTags in conversations.controller.ts) that make sense for a mass send.
export const CAMPAIGN_PARAM_TAGS = [
  { tag: "{{nome}}", label: "Primeiro nome" },
  { tag: "{{telefone}}", label: "Telefone" },
] as const;

// Resolves one campaign template variable for a given recipient. Meta rejects a parameter
// containing newlines/tabs or 4+ consecutive spaces, and an empty one — so whitespace is
// collapsed here, and an empty result is left for the caller to treat as a failure.
export function renderCampaignParam(value: string, contact: { name: string | null; phoneNumber: string }): string {
  const firstName = contact.name?.trim().split(/\s+/)[0] || "";
  return value
    .replaceAll("{{nome}}", firstName)
    .replaceAll("{{telefone}}", contact.phoneNumber)
    .replace(/\s+/g, " ")
    .trim();
}

// Fills Meta's numbered placeholders ({{1}}, {{2}}...) in a template body — used to store the
// text the customer actually received on the Message row, instead of the raw placeholders.
export function fillTemplateBody(bodyText: string, params: string[]): string {
  return bodyText.replace(/\{\{(\d+)\}\}/g, (match, n) => params[Number(n) - 1] ?? match);
}

// Every Meta Graph API call (Cloud API sends, templates, media, Marketing Messages API) goes
// through this one base URL, so moving to a new version is a single edit here. Each version is
// shut off ~2 years after release — see developers.facebook.com/docs/graph-api/changelog.
export const META_GRAPH_API_BASE = "https://graph.facebook.com/v26.0";

export interface JwtPayload {
  sub: string; // userId
  organizationId: string;
  role: Role;
}

// Avisos para a Meta: sweeps the CRM once a minute for leads from ads that moved forward.
export const QUEUE_AD_EVENTS = "ad-events";

export const AD_EVENT_LABELS = {
  LeadSubmitted: "Chegou pelo anúncio",
  QualifiedLead: "Qualificada",
  Purchase: "Primeira compra",
} as const;
// Error of an event that may or may not have reached Meta. Never resent, not even by hand: Meta
// doesn't deduplicate these, so a repeat could count a sale twice.
export const AD_EVENT_UNCONFIRMED = "Sem confirmação: não dá para saber se a Meta recebeu.";
export type AdEventName = keyof typeof AD_EVENT_LABELS;

// Payments entered after the fact only carry a date (saved as noon), so one made on the same
// day as the click can look earlier than it. Comparing by day, in Brasília, avoids that.
export function brasiliaDayStart(date: Date): Date {
  const offset = 3 * 60 * 60 * 1000;
  const local = new Date(date.getTime() - offset);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() + offset);
}

// The purchase an ad can take credit for: the person's first payment ever, made from the day of
// the click on. Someone who had already paid before is an existing patient — null, so renewals
// never count. `existingCustomer` tells the two "no purchase" cases apart.
export function firstPurchaseAfterClick<P extends { value: number; paidAt: Date }>(
  payments: P[],
  firstClickAt: Date,
): { purchase: P | null; existingCustomer: boolean } {
  const paid = payments.filter((p) => p.value > 0).sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());
  const existingCustomer = paid.length > 0 && paid[0].paidAt < brasiliaDayStart(firstClickAt);
  return { purchase: existingCustomer ? null : (paid[0] ?? null), existingCustomer };
}
