import crypto from "crypto";
import jwt from "jsonwebtoken";
import { JwtPayload, Role } from "@crm/shared";
import { prisma } from "../../prisma";
import { env } from "../../env";

export const ISSUER = env.PUBLIC_URL.replace(/\/+$/, "");
export const MCP_URL = `${ISSUER}/mcp`;

const KEY_PREFIX = "crm_mcp_";
// Never the plain JWT_SECRET: a token issued here must not be accepted by requireAuth (it would
// arrive without an organizationId), nor a CRM login token be accepted by the MCP server.
const TOKEN_SECRET = crypto.createHmac("sha256", env.JWT_SECRET).update("mcp-oauth").digest("hex");

type TokenType = "client" | "code" | "access" | "refresh" | "send";

export function signToken(typ: TokenType, payload: object, expiresIn?: number): string {
  return jwt.sign({ ...payload, typ }, TOKEN_SECRET, {
    algorithm: "HS256",
    jwtid: crypto.randomUUID(),
    ...(expiresIn ? { expiresIn } : {}),
  });
}

export function readToken<T>(typ: TokenType, token: unknown): (T & { jti: string }) | null {
  if (typeof token !== "string") return null;
  try {
    const payload = jwt.verify(token, TOKEN_SECRET, { algorithms: ["HS256"] }) as T & { typ: string; jti: string };
    return payload.typ === typ ? payload : null;
  } catch {
    return null;
  }
}

export function hashKey(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex");
}

export function generateKey(): string {
  return KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
}

export interface McpAccess {
  keyId: string;
  canWrite: boolean;
  auth: JwtPayload;
}

async function loadAccess(where: { id: string } | { keyHash: string }): Promise<McpAccess | null> {
  const key = await prisma.mcpKey.findUnique({ where });
  if (!key || key.revokedAt) return null;

  const membership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: key.createdByUserId, organizationId: key.organizationId } },
  });
  if (!membership || (membership.role !== Role.OWNER && membership.role !== Role.ADMIN)) return null;

  if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) {
    await prisma.mcpKey.updateMany({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
  }
  return {
    keyId: key.id,
    canWrite: key.canWrite,
    auth: { sub: key.createdByUserId, organizationId: key.organizationId, role: membership.role as Role },
  };
}

export async function accessFromKey(key: unknown): Promise<McpAccess | null> {
  if (typeof key !== "string" || !key.trim().startsWith(KEY_PREFIX)) return null;
  return loadAccess({ keyHash: hashKey(key.trim()) });
}

export async function accessFromKeyId(id: string): Promise<McpAccess | null> {
  return loadAccess({ id });
}

// The credential on an MCP request: the key itself, or an access token from the OAuth screen.
export async function accessFromCredential(credential: string): Promise<McpAccess | null> {
  if (credential.startsWith(KEY_PREFIX)) return accessFromKey(credential);
  const token = readToken<{ keyId: string }>("access", credential);
  return token ? accessFromKeyId(token.keyId) : null;
}
