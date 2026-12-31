import { Prisma } from "@crm/db";
import { prisma } from "../../prisma";
import { HttpError } from "../../utils/httpError";

// Generic read access to every table, always limited to one organization. There's deliberately
// no raw SQL: anyone can register an organization in this CRM, so a query the AI writes must
// not be able to reach another org's rows or a credential column.

type Where = Record<string, unknown>;
const direct = (organizationId: string): Where => ({ organizationId });

// How each table is tied to an organization. A table missing here is not reachable at all, so a
// new model stays private until someone adds it. (McpKey is left out on purpose.)
const SCOPES: Record<string, (organizationId: string) => Where> = {
  Organization: (id) => ({ id }),
  User: (organizationId) => ({ memberships: { some: { organizationId } } }),
  Membership: direct,
  WhatsappSession: direct,
  Contact: direct,
  Tag: direct,
  ContactTag: (organizationId) => ({ contact: { organizationId } }),
  WhatsappLabel: (organizationId) => ({ whatsappSession: { organizationId } }),
  ContactWhatsappLabel: (organizationId) => ({ contact: { organizationId } }),
  Note: direct,
  QuickReplyCategory: direct,
  QuickReply: direct,
  QuickReplyStep: (organizationId) => ({ quickReply: { organizationId } }),
  Conversation: direct,
  ScheduledMessage: direct,
  AutoTagRule: direct,
  AutoTagRuleTag: (organizationId) => ({ rule: { organizationId } }),
  Message: (organizationId) => ({ conversation: { organizationId } }),
  Pipeline: direct,
  PipelineStage: (organizationId) => ({ pipeline: { organizationId } }),
  Deal: direct,
  DealPayment: (organizationId) => ({ deal: { organizationId } }),
  DealStageHistory: (organizationId) => ({ deal: { organizationId } }),
  DealFollowUpContact: (organizationId) => ({ dealStageHistory: { deal: { organizationId } } }),
  MessageTemplate: direct,
  Campaign: direct,
  CampaignRecipient: (organizationId) => ({ campaign: { organizationId } }),
  AiPlan: direct,
  AiKeyword: direct,
  AiLink: direct,
  Flow: direct,
  FlowRun: direct,
  FlowEvent: direct,
  AdClick: direct,
  AdEvent: direct,
};

// Passwords, API keys and WhatsApp credentials: not readable, filterable or sortable (a filter
// alone would be enough to guess one letter by letter).
const isSecret = (field: string) => /hash|secret|token|apikey|password|qrcode|pairingcode/i.test(field);

type Field = Prisma.DMMF.Field;

interface Table {
  name: string;
  fields: Map<string, Field>;
  scope: (organizationId: string) => Where;
}

const tables = new Map<string, Table>();
for (const model of Prisma.dmmf.datamodel.models) {
  const scope = SCOPES[model.name];
  if (!scope) continue;
  const fields = model.fields.filter((f) => f.kind !== "object" && !isSecret(f.name));
  tables.set(model.name, { name: model.name, fields: new Map(fields.map((f) => [f.name, f])), scope });
}

export const TABLE_NAMES = [...tables.keys()];

const enumValues = new Map(Prisma.dmmf.datamodel.enums.map((e) => [e.name, e.values.map((v) => v.name)]));

export function describeTables() {
  return [...tables.values()].map((table) => ({
    tabela: table.name,
    campos: Object.fromEntries(
      [...table.fields.values()].map((f) => [
        f.name,
        (enumValues.get(f.type)?.join(" | ") ?? f.type) + (f.isList ? "[]" : "") + (f.isRequired ? "" : " (pode ser nulo)"),
      ]),
    ),
  }));
}

function getTable(name: string): Table {
  const table = tables.get(name);
  if (!table) throw new HttpError(400, `Tabela desconhecida: ${name}. Use listar_tabelas.`);
  return table;
}

function getField(table: Table, name: string): Field {
  const field = table.fields.get(name);
  if (!field) throw new HttpError(400, `Campo desconhecido em ${table.name}: ${name}. Use listar_tabelas.`);
  return field;
}

// Only the calls used here — every delegate has them, but their types can't be unioned.
interface Delegate {
  findMany(args: object): Promise<Record<string, unknown>[]>;
  count(args: object): Promise<number>;
  groupBy(args: object): Promise<Record<string, unknown>[]>;
  aggregate(args: object): Promise<Record<string, unknown>>;
}

function delegate(table: Table): Delegate {
  const key = table.name.charAt(0).toLowerCase() + table.name.slice(1);
  return (prisma as unknown as Record<string, Delegate>)[key];
}

const NUMERIC = ["Int", "Float", "Decimal", "BigInt"];

function convert(field: Field, value: unknown): unknown {
  const invalid = () => new HttpError(400, `Valor inválido para ${field.name} (${field.type}): ${JSON.stringify(value)}`);
  if (value === null) return null;
  if (field.type === "DateTime") {
    const date = typeof value === "string" ? new Date(value) : new Date(NaN);
    if (Number.isNaN(date.getTime())) throw invalid();
    return date;
  }
  if (NUMERIC.includes(field.type)) {
    const number = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof number !== "number" || !Number.isFinite(number)) throw invalid();
    if (field.type === "Int" && !Number.isInteger(number)) throw invalid();
    return number;
  }
  if (field.type === "Boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "false") return value === "true";
    throw invalid();
  }
  if (field.kind === "enum" && !enumValues.get(field.type)?.includes(String(value))) throw invalid();
  if (typeof value === "object") throw invalid();
  return String(value);
}

export const OPERATORS = ["igual", "diferente", "contem", "comeca_com", "maior", "maior_igual", "menor", "menor_igual", "em", "nulo"] as const;

export interface Filter {
  campo: string;
  operador: (typeof OPERATORS)[number];
  valor?: unknown;
}

const COMPARE = { maior: "gt", maior_igual: "gte", menor: "lt", menor_igual: "lte" } as const;

function buildCondition(table: Table, filter: Filter): Where {
  const field = getField(table, filter.campo);
  const { operador, valor } = filter;
  const unsupported = new HttpError(400, `O operador "${operador}" não funciona no campo ${field.name} (${field.type}${field.isList ? "[]" : ""}).`);

  if (field.type === "Json") throw unsupported;
  if (field.isList) {
    if (operador !== "contem" || valor === undefined) throw unsupported;
    return { [field.name]: { has: convert(field, valor) } };
  }
  if (operador === "nulo") {
    if (field.isRequired) throw unsupported;
    return valor === false ? { NOT: { [field.name]: null } } : { [field.name]: null };
  }
  // Without this, a forgotten value would become `undefined`, which Prisma treats as "no filter".
  if (valor === undefined) throw new HttpError(400, `Faltou o valor do filtro em ${field.name}.`);
  if (valor === null && field.isRequired) throw unsupported;

  switch (operador) {
    case "igual":
      return { [field.name]: { equals: convert(field, valor) } };
    case "diferente":
      if (valor === null) return { NOT: { [field.name]: null } };
      // SQL's `<>` silently drops null rows; "different from X" should include them.
      return {
        OR: [{ [field.name]: { not: convert(field, valor) } }, ...(field.isRequired ? [] : [{ [field.name]: null }])],
      };
    case "em":
      if (!Array.isArray(valor) || valor.includes(null)) throw unsupported;
      return { [field.name]: { in: valor.map((v) => convert(field, v)) } };
    case "contem":
    case "comeca_com":
      if (field.type !== "String" || valor === null) throw unsupported;
      return { [field.name]: { [operador === "contem" ? "contains" : "startsWith"]: convert(field, valor), mode: "insensitive" } };
    default:
      if (field.kind === "enum" || field.type === "Boolean" || valor === null) throw unsupported;
      return { [field.name]: { [COMPARE[operador]]: convert(field, valor) } };
  }
}

function buildWhere(table: Table, organizationId: string, filters: Filter[]): Where {
  return { AND: [table.scope(organizationId), ...filters.map((f) => buildCondition(table, f))] };
}

export interface QueryInput {
  tabela: string;
  campos?: string[];
  filtros?: Filter[];
  ordenar_por?: string;
  ordem?: "asc" | "desc";
  limite?: number;
  pular?: number;
}

export async function queryTable(organizationId: string, input: QueryInput) {
  const table = getTable(input.tabela);
  const names = input.campos?.length ? input.campos : [...table.fields.keys()];
  const where = buildWhere(table, organizationId, input.filtros ?? []);
  const limit = input.limite ?? 50;
  const skip = input.pular ?? 0;

  // Ties broken by the primary key, so walking through the pages never repeats or skips a row.
  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === table.name)!;
  const primaryKey = model.primaryKey?.fields ?? model.fields.filter((f) => f.isId).map((f) => f.name);
  const sortField = input.ordenar_por ? getField(table, input.ordenar_por).name : null;
  const orderBy = [
    ...(sortField ? [{ [sortField]: input.ordem ?? "asc" }] : []),
    ...primaryKey.filter((f) => f !== sortField).map((f) => ({ [f]: "asc" })),
  ];

  const [total, rows] = await Promise.all([
    delegate(table).count({ where }),
    delegate(table).findMany({
      where,
      select: Object.fromEntries(names.map((n) => [getField(table, n).name, true])),
      orderBy,
      take: limit,
      skip,
    }),
  ]);
  return { total, proximo_pular: skip + rows.length < total ? skip + rows.length : null, linhas: rows };
}

export interface AggregateInput {
  tabela: string;
  filtros?: Filter[];
  agrupar_por?: string[];
  somar?: string[];
}

export async function aggregateTable(organizationId: string, input: AggregateInput) {
  const table = getTable(input.tabela);
  const where = buildWhere(table, organizationId, input.filtros ?? []);
  const sums = (input.somar ?? []).map((name) => {
    const field = getField(table, name);
    if (!NUMERIC.includes(field.type)) throw new HttpError(400, `${name} não é numérico.`);
    return field.name;
  });
  const stats = sums.length ? Object.fromEntries(sums.map((n) => [n, true])) : undefined;
  const totals = stats ? { _sum: stats, _avg: stats } : {};

  if (!input.agrupar_por?.length) return delegate(table).aggregate({ where, _count: { _all: true }, ...totals });

  const by = input.agrupar_por.map((name) => {
    const field = getField(table, name);
    if (field.type === "Json") throw new HttpError(400, `Não dá para agrupar por ${name}.`);
    return field.name;
  });
  const MAX_GROUPS = 500;
  const groups = await delegate(table).groupBy({
    by,
    where,
    _count: { _all: true },
    ...totals,
    orderBy: by.map((n) => ({ [n]: "asc" })),
    take: MAX_GROUPS + 1,
  });
  return { grupos: groups.slice(0, MAX_GROUPS), incompleto: groups.length > MAX_GROUPS };
}
