import crypto from "crypto";
import { JwtPayload, MessageDirection } from "@crm/shared";
import { prisma } from "../../prisma";
import { createRedisClient } from "../../redis";
import { HttpError } from "../../utils/httpError";
import { withSignature } from "../conversations/conversations.controller";
import { readToken, signToken } from "./mcp-auth";

// Sending takes two calls so the user can read the message before it leaves: prepareMessage only
// describes it and issues a code, and confirmMessage accepts that code once, for that exact
// message. The server can't see whether the user really said yes — that part rests on the AI and
// on the AI app's own permission prompt.

const CODE_TTL_SECONDS = 30 * 60;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_LENGTH = 4096;

interface SendCode {
  keyId: string;
  conversationId: string;
  textHash: string;
}

const redis = createRedisClient();
const hashText = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

async function loadMessage(auth: JwtPayload, contactId: string, text: string) {
  // The Inbox fills these in at send time; here they would make the message differ from the preview.
  if (text.includes("{{")) throw new HttpError(400, "Escreva o texto final, sem variáveis como {{nome}}.");

  const contact = await prisma.contact.findFirst({ where: { id: contactId, organizationId: auth.organizationId } });
  if (!contact) throw new HttpError(404, "Contato não encontrado.");

  // Archived sessions count, as in the Inbox: Meta's webhook can still deliver through a Cloud API
  // session that was archived, and its conversations keep sending fine.
  const conversation = await prisma.conversation.findFirst({
    where: { contactId, organizationId: auth.organizationId, whatsappSession: { status: "CONNECTED" } },
    orderBy: { lastMessageAt: "desc" },
    include: { whatsappSession: { select: { provider: true } } },
  });
  if (!conversation) throw new HttpError(400, "Este contato não tem conversa em um WhatsApp conectado. Inicie pelo CRM.");

  if (conversation.whatsappSession.provider === "CLOUD_API") {
    const recent = await prisma.message.findFirst({
      where: {
        conversationId: conversation.id,
        direction: MessageDirection.INBOUND,
        createdAt: { gt: new Date(Date.now() - WINDOW_MS) },
      },
      select: { id: true },
    });
    if (!recent) {
      throw new HttpError(400, "Fora da janela de 24h: o contato não escreveu nas últimas 24 horas, e o WhatsApp só aceita um template aprovado (Campanhas, no CRM).");
    }
  }

  const sender = await prisma.user.findUniqueOrThrow({ where: { id: auth.sub } });
  const finalText = withSignature(text, sender);
  if (finalText.length > MAX_LENGTH) throw new HttpError(400, `Mensagem longa demais: o limite é ${MAX_LENGTH} caracteres.`);
  return { contact, conversation, finalText };
}

export async function prepareMessage(auth: JwtPayload, keyId: string, contactId: string, text: string) {
  const { contact, conversation, finalText } = await loadMessage(auth, contactId, text);
  const payload: SendCode = { keyId, conversationId: conversation.id, textHash: hashText(finalText) };
  return {
    enviada: false,
    destinatario: { nome: contact.name, telefone: contact.phoneNumber },
    texto_final: finalText,
    aviso:
      conversation.aiEnabled === false
        ? null
        : "Ao enviar, a IA de atendimento e as automações em andamento param nesta conversa, como quando alguém responde pela Caixa de Entrada.",
    codigo: signToken("send", payload, CODE_TTL_SECONDS),
    proximo_passo: "Mostre destinatário, texto_final e aviso ao usuário e espere ele autorizar antes de chamar enviar_mensagem.",
  };
}

// Returns the conversation to send on, or throws. A code is spent here, before the send: if
// something fails afterwards, a new preview is safer than the contact getting the message twice.
export async function confirmMessage(auth: JwtPayload, keyId: string, contactId: string, text: string, code: string) {
  const payload = readToken<SendCode>("send", code);
  if (!payload || payload.keyId !== keyId) {
    throw new HttpError(400, "Código inválido ou vencido. Chame preparar_mensagem e peça a autorização de novo.");
  }
  const { conversation, finalText } = await loadMessage(auth, contactId, text);
  if (payload.conversationId !== conversation.id || payload.textHash !== hashText(finalText)) {
    throw new HttpError(400, "O contato ou o texto mudou desde a prévia. Chame preparar_mensagem e peça a autorização de novo.");
  }
  const firstUse = await redis.set(`mcp:send:${payload.jti}`, "1", "EX", CODE_TTL_SECONDS, "NX");
  if (!firstUse) throw new HttpError(400, "Este código já foi usado. Confira em ler_conversa se a mensagem saiu antes de preparar outra.");

  // A conversation "deleted" from the inbox would otherwise stay hidden after this message.
  if (conversation.status !== "OPEN") {
    await prisma.conversation.update({ where: { id: conversation.id }, data: { status: "OPEN" } });
  }
  return conversation.id;
}
