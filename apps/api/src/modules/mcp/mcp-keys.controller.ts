import { Request, Response } from "express";
import { z } from "zod";
import { Role } from "@crm/shared";
import { prisma } from "../../prisma";
import { HttpError } from "../../utils/httpError";
import { generateKey, hashKey, MCP_URL } from "./mcp-auth";

const publicFields = { id: true, name: true, keyHint: true, canWrite: true, createdAt: true, lastUsedAt: true } as const;

// The role in the login token can be up to 7 days old, and a key opens the whole CRM — so check
// the membership as it is now.
async function requireOwnerOrAdmin(req: Request) {
  const { sub, organizationId } = req.auth!;
  const membership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: sub, organizationId } },
  });
  if (membership?.role !== Role.OWNER && membership?.role !== Role.ADMIN) {
    throw new HttpError(403, "only_owner_or_admin_can_change_this");
  }
}

export async function listMcpKeys(req: Request, res: Response) {
  await requireOwnerOrAdmin(req);
  const keys = await prisma.mcpKey.findMany({
    where: { organizationId: req.auth!.organizationId, revokedAt: null },
    orderBy: { createdAt: "desc" },
    select: publicFields,
  });
  res.json({ url: MCP_URL, keys });
}

const createSchema = z.object({ name: z.string().trim().min(1).max(60), canWrite: z.boolean() });

export async function createMcpKey(req: Request, res: Response) {
  await requireOwnerOrAdmin(req);
  const input = createSchema.parse(req.body);
  const key = generateKey();
  const created = await prisma.mcpKey.create({
    data: {
      name: input.name,
      canWrite: input.canWrite,
      keyHash: hashKey(key),
      keyHint: key.slice(-4),
      organizationId: req.auth!.organizationId,
      createdByUserId: req.auth!.sub,
    },
    select: publicFields,
  });
  // The only time the full key ever leaves the server.
  res.status(201).json({ ...created, key });
}

export async function revokeMcpKey(req: Request, res: Response) {
  await requireOwnerOrAdmin(req);
  const { count } = await prisma.mcpKey.updateMany({
    where: { id: req.params.id, organizationId: req.auth!.organizationId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count === 0) throw new HttpError(404, "mcp_key_not_found");
  res.json({ ok: true });
}
