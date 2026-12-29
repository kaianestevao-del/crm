import { Request, Response } from "express";
import { z } from "zod";
import { JwtPayload, PAYMENT_METHODS, PLAN_TYPES } from "@crm/shared";
import { prisma } from "../../prisma";
import { HttpError } from "../../utils/httpError";
import { addContactTag, createContact, createContactNote, removeContactTag, updateContactName, updateContactObjective } from "../contacts/contacts.controller";
import { sendMessage } from "../conversations/conversations.controller";
import { getDashboardAverages, getDashboardSummary } from "../dashboard/dashboard.controller";
import { addDealPayment, setContactDealStage } from "../pipelines/pipelines.controller";
import { createTag } from "../tags/tags.controller";
import { confirmMessage, prepareMessage } from "./mcp-send";
import { aggregateTable, describeTables, OPERATORS, queryTable, TABLE_NAMES } from "./mcp-tables";

interface Tool {
  name: string;
  title: string;
  description: string;
  writes: boolean;
  // Reaches the contact and can't be undone — AI apps are told so and should ask before running it.
  sends?: boolean;
  inputSchema: object;
  run: (auth: JwtPayload, args: unknown, keyId: string) => Promise<unknown>;
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

// Runs one of the CRM's own route handlers and returns what it would have answered, so a change
// made through the MCP follows exactly the same rules as one made on screen.
async function call(handler: Handler, auth: JwtPayload, input: { params?: object; body?: object; query?: object }): Promise<any> {
  let status = 200;
  let body: any;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: unknown) {
      body = value;
      return res;
    },
  };
  await handler({ auth, params: {}, body: {}, query: {}, ...input } as unknown as Request, res as unknown as Response);
  if (status >= 400) throw new HttpError(status, body?.error ?? "erro");
  return body;
}

const str = (description: string) => ({ type: "string", description });
const object = (properties: Record<string, object>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const tableJson = { type: "string", enum: TABLE_NAMES, description: "Nome da tabela" };
const filtersJson = {
  type: "array",
  description: "Condições combinadas com E. Datas em ISO 8601 com fuso, ex: 2026-12-01T00:00:00-03:00.",
  items: object(
    {
      campo: str("Nome do campo"),
      operador: { type: "string", enum: [...OPERATORS], description: '"contem" ignora maiúsculas; "em" recebe uma lista; "nulo" não precisa de valor' },
      valor: {
        description: "Valor comparado",
        anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: ["string", "number"] } }],
      },
    },
    ["campo", "operador"],
  ),
};
const filtersSchema = z
  .array(z.object({ campo: z.string(), operador: z.enum(OPERATORS), valor: z.unknown().optional() }))
  .max(20)
  .optional();

const querySchema = z.object({
  tabela: z.string(),
  campos: z.array(z.string()).optional(),
  filtros: filtersSchema,
  ordenar_por: z.string().optional(),
  ordem: z.enum(["asc", "desc"]).optional(),
  limite: z.number().int().min(1).max(200).optional(),
  pular: z.number().int().min(0).optional(),
});
const aggregateSchema = z.object({
  tabela: z.string(),
  filtros: filtersSchema,
  agrupar_por: z.array(z.string()).max(4).optional(),
  somar: z.array(z.string()).max(5).optional(),
});
const contactSchema = z.object({ contato_id: z.string().min(1) });

async function ownedContact(auth: JwtPayload, id: string) {
  const contact = await prisma.contact.findFirst({ where: { id, organizationId: auth.organizationId } });
  if (!contact) throw new HttpError(404, "Contato não encontrado.");
  return contact;
}

const contactIdJson = str("id do contato (tabela Contact)");
const messageSchema = contactSchema.extend({ texto: z.string().trim().min(1) });

export const tools: Tool[] = [
  {
    name: "listar_tabelas",
    title: "Listar tabelas",
    description: "Lista todas as tabelas do CRM com seus campos e tipos. Os campos terminados em Id ligam uma tabela à outra.",
    writes: false,
    inputSchema: object({}),
    run: async () => describeTables(),
  },
  {
    name: "consultar_tabela",
    title: "Consultar tabela",
    description: "Lê linhas de qualquer tabela do CRM, com filtros, ordenação e paginação. Devolve o total e, se houver mais, proximo_pular.",
    writes: false,
    inputSchema: object(
      {
        tabela: tableJson,
        campos: { type: "array", items: { type: "string" }, description: "Campos a devolver (padrão: todos)" },
        filtros: filtersJson,
        ordenar_por: str("Campo de ordenação"),
        ordem: { type: "string", enum: ["asc", "desc"] },
        limite: { type: "integer", minimum: 1, maximum: 200, description: "Padrão 50" },
        pular: { type: "integer", minimum: 0, description: "Quantas linhas pular" },
      },
      ["tabela"],
    ),
    run: (auth, args) => queryTable(auth.organizationId, querySchema.parse(args)),
  },
  {
    name: "agregar_tabela",
    title: "Contar e somar",
    description: "Conta linhas e calcula soma e média de campos numéricos, com filtros e agrupamento opcional. Ex: contar Deal por stageId, somar value de DealPayment.",
    writes: false,
    inputSchema: object(
      {
        tabela: tableJson,
        filtros: filtersJson,
        agrupar_por: { type: "array", items: { type: "string" }, maxItems: 4 },
        somar: { type: "array", items: { type: "string" }, maxItems: 5, description: "Campos numéricos" },
      },
      ["tabela"],
    ),
    run: (auth, args) => aggregateTable(auth.organizationId, aggregateSchema.parse(args)),
  },
  {
    name: "ver_contato",
    title: "Ver ficha do contato",
    description: "Ficha completa de um contato: abas (tags), notas, negócios com etapa e pagamentos, e conversas.",
    writes: false,
    inputSchema: object({ contato_id: contactIdJson }, ["contato_id"]),
    run: async (auth, args) => {
      const contact = await ownedContact(auth, contactSchema.parse(args).contato_id);
      return prisma.contact.findUnique({
        where: { id: contact.id },
        include: {
          tags: { select: { tag: { select: { id: true, name: true } } } },
          notes: { orderBy: { createdAt: "desc" }, select: { id: true, content: true, createdAt: true } },
          deals: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              title: true,
              createdAt: true,
              stage: { select: { id: true, name: true, role: true } },
              payments: { orderBy: { paidAt: "asc" }, select: { id: true, value: true, planType: true, paymentMethod: true, paidAt: true } },
            },
          },
          conversations: { select: { id: true, status: true, lastMessageAt: true, unreadCount: true, aiEnabled: true } },
        },
      });
    },
  },
  {
    name: "ler_conversa",
    title: "Ler conversa",
    description: "Mensagens trocadas com um contato, em ordem cronológica, incluindo a transcrição dos áudios. Começa pelas mais recentes; use pular para voltar no tempo.",
    writes: false,
    inputSchema: object(
      {
        contato_id: contactIdJson,
        limite: { type: "integer", minimum: 1, maximum: 200, description: "Padrão 50" },
        pular: { type: "integer", minimum: 0, description: "Quantas mensagens recentes pular" },
      },
      ["contato_id"],
    ),
    run: async (auth, args) => {
      const { contato_id, limite, pular } = contactSchema
        .extend({ limite: z.number().int().min(1).max(200).default(50), pular: z.number().int().min(0).default(0) })
        .parse(args);
      const contact = await ownedContact(auth, contato_id);
      const where = { conversation: { contactId: contact.id, organizationId: auth.organizationId } };
      const [total, messages] = await Promise.all([
        prisma.message.count({ where }),
        prisma.message.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: limite,
          skip: pular,
          select: {
            createdAt: true,
            direction: true,
            type: true,
            content: true,
            transcript: true,
            status: true,
            revokedAt: true,
            sentByAi: true,
            sentByFlow: true,
            sentByUser: { select: { name: true } },
          },
        }),
      ]);
      const next = pular + messages.length;
      return {
        contato: { id: contact.id, nome: contact.name, telefone: contact.phoneNumber },
        total,
        proximo_pular: next < total ? next : null,
        mensagens: messages.reverse(),
      };
    },
  },
  {
    name: "ver_dashboard",
    title: "Ver Dashboard",
    description: "Os mesmos números da tela Dashboard: pacientes ativas e vencidas, faturamento, ticket médio, LTV, coortes, tempo de resposta e tempo por etapa.",
    writes: false,
    inputSchema: object({ dias: { type: "integer", enum: [1, 7, 15, 30, 90], description: "Período das médias (padrão: desde sempre)" } }),
    run: async (auth, args) => {
      const { dias } = z.object({ dias: z.number().refine((d) => [1, 7, 15, 30, 90].includes(d)).optional() }).parse(args);
      const [resumo, medias] = await Promise.all([
        call(getDashboardSummary, auth, {}),
        call(getDashboardAverages, auth, { query: { days: dias } }),
      ]);
      return { resumo_desde_sempre: resumo, medias_no_periodo: medias };
    },
  },
  {
    name: "criar_contato",
    title: "Criar contato",
    description: "Cadastra um contato. Se o telefone já existir, só atualiza o nome.",
    writes: true,
    inputSchema: object({ telefone: str("DDI + DDD + número, só dígitos"), nome: str("Nome") }, ["telefone", "nome"]),
    run: (auth, args) => {
      const { telefone, nome } = z
        .object({ telefone: z.string().refine((v) => v.replace(/\D/g, "").length >= 10, "telefone incompleto"), nome: z.string().trim().min(1) })
        .parse(args);
      return call(createContact, auth, { body: { phoneNumber: telefone, name: nome } });
    },
  },
  {
    name: "atualizar_contato",
    title: "Atualizar contato",
    description: "Altera o nome e/ou o objetivo de um contato.",
    writes: true,
    inputSchema: object({ contato_id: contactIdJson, nome: str("Novo nome"), objetivo: str("Novo objetivo; vazio apaga") }, ["contato_id"]),
    run: async (auth, args) => {
      const { contato_id, nome, objetivo } = contactSchema
        .extend({ nome: z.string().trim().min(1).optional(), objetivo: z.string().optional() })
        .parse(args);
      const params = { id: contato_id };
      let contact: unknown;
      if (nome !== undefined) contact = await call(updateContactName, auth, { params, body: { name: nome } });
      if (objetivo !== undefined) contact = await call(updateContactObjective, auth, { params, body: { objective: objetivo } });
      if (!contact) throw new HttpError(400, "Informe nome ou objetivo.");
      return contact;
    },
  },
  {
    name: "adicionar_nota",
    title: "Adicionar nota",
    description: "Escreve uma nota interna na ficha do contato. A paciente não vê.",
    writes: true,
    inputSchema: object({ contato_id: contactIdJson, texto: str("Texto da nota") }, ["contato_id", "texto"]),
    run: (auth, args) => {
      const { contato_id, texto } = contactSchema.extend({ texto: z.string().trim().min(1) }).parse(args);
      return call(createContactNote, auth, { params: { id: contato_id }, body: { content: texto } });
    },
  },
  {
    name: "adicionar_aba",
    title: "Adicionar aba (tag)",
    description: "Coloca uma aba (tag) no contato. Cria a aba se ainda não existir: consulte a tabela Tag antes, para não duplicar com outro nome.",
    writes: true,
    inputSchema: object({ contato_id: contactIdJson, aba: str("Nome da aba") }, ["contato_id", "aba"]),
    run: async (auth, args) => {
      const { contato_id, aba } = contactSchema.extend({ aba: z.string().trim().min(1) }).parse(args);
      await ownedContact(auth, contato_id);
      const tag = await call(createTag, auth, { body: { name: aba } });
      return call(addContactTag, auth, { params: { id: contato_id }, body: { tagId: tag.id } });
    },
  },
  {
    name: "remover_aba",
    title: "Remover aba (tag)",
    description: "Tira uma aba (tag) do contato. A aba continua existindo no CRM.",
    writes: true,
    inputSchema: object({ contato_id: contactIdJson, aba_id: str("id da aba (tabela Tag)") }, ["contato_id", "aba_id"]),
    run: (auth, args) => {
      const { contato_id, aba_id } = contactSchema.extend({ aba_id: z.string().min(1) }).parse(args);
      return call(removeContactTag, auth, { params: { id: contato_id, tagId: aba_id } });
    },
  },
  {
    name: "mover_etapa",
    title: "Mover no Kanban",
    description: "Move o contato para uma etapa do Kanban. Se ele ainda não estiver no funil, entra nessa etapa.",
    writes: true,
    inputSchema: object({ contato_id: contactIdJson, etapa_id: str("id da etapa (tabela PipelineStage)") }, ["contato_id", "etapa_id"]),
    run: (auth, args) => {
      const { contato_id, etapa_id } = contactSchema.extend({ etapa_id: z.string().min(1) }).parse(args);
      return call(setContactDealStage, auth, { params: { contactId: contato_id }, body: { stageId: etapa_id } });
    },
  },
  {
    name: "registrar_pagamento",
    title: "Registrar pagamento",
    description: "Lança um pagamento recebido. Cada chamada cria um lançamento novo: confira os pagamentos em ver_contato antes de repetir.",
    writes: true,
    inputSchema: object(
      {
        contato_id: contactIdJson,
        valor: { type: "number", exclusiveMinimum: 0, description: "Valor em reais" },
        plano: { type: "string", enum: [...PLAN_TYPES] },
        forma: { type: "string", enum: [...PAYMENT_METHODS] },
        pago_em: str("Data ISO 8601 (padrão: agora)"),
        marcar_ativa: { type: "boolean", description: "Também mover para a etapa de paciente ativa" },
      },
      ["contato_id", "valor"],
    ),
    run: (auth, args) => {
      const input = contactSchema
        .extend({
          valor: z.number().positive(),
          plano: z.enum(PLAN_TYPES).optional(),
          forma: z.enum(PAYMENT_METHODS).optional(),
          pago_em: z.string().datetime({ offset: true }).optional(),
          marcar_ativa: z.boolean().optional(),
        })
        .parse(args);
      return call(addDealPayment, auth, {
        params: { contactId: input.contato_id },
        body: {
          value: input.valor,
          planType: input.plano,
          paymentMethod: input.forma,
          paidAt: input.pago_em ? new Date(input.pago_em).toISOString() : undefined,
          markActive: input.marcar_ativa,
        },
      });
    },
  },
  {
    name: "preparar_mensagem",
    title: "Preparar mensagem",
    description:
      "Primeiro passo para enviar um WhatsApp. NÃO envia nada: devolve o destinatário, o texto_final como a pessoa vai receber e um codigo de confirmação. Mostre destinatário e texto_final ao usuário e espere a autorização dele.",
    writes: true,
    inputSchema: object({ contato_id: contactIdJson, texto: str("Texto da mensagem, sem assinatura (o CRM acrescenta, se estiver ligada)") }, ["contato_id", "texto"]),
    run: (auth, args, keyId) => {
      const { contato_id, texto } = messageSchema.parse(args);
      return prepareMessage(auth, keyId, contato_id, texto);
    },
  },
  {
    name: "enviar_mensagem",
    title: "Enviar mensagem de WhatsApp",
    description:
      "ENVIA um WhatsApp de verdade, sem como desfazer. Só chame depois que o usuário viu o texto_final de preparar_mensagem e respondeu autorizando este envio. Repita o mesmo contato_id e texto; o codigo vale para um único envio, por 30 minutos.",
    writes: true,
    sends: true,
    inputSchema: object(
      { contato_id: contactIdJson, texto: str("Exatamente o texto passado a preparar_mensagem"), codigo: str("codigo devolvido por preparar_mensagem") },
      ["contato_id", "texto", "codigo"],
    ),
    run: async (auth, args, keyId) => {
      const { contato_id, texto, codigo } = messageSchema.extend({ codigo: z.string().min(1) }).parse(args);
      const conversationId = await confirmMessage(auth, keyId, contato_id, texto, codigo);
      const { messages } = await call(sendMessage, auth, { params: { id: conversationId }, body: { text: texto } });
      return {
        mensagem_id: messages[0].id,
        situacao: "Na fila de envio. Confira em ler_conversa: SENT = enviada, FAILED = o WhatsApp recusou. Não reenvie sem o usuário pedir.",
      };
    },
  },
];
