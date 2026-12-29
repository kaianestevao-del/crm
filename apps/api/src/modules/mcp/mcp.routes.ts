import express, { Router } from "express";
import { asyncHandler } from "../../utils/asyncHandler";
import { requireAuth } from "../../middleware/auth";
import { authorizationServerMetadata, authorize, protectedResourceMetadata, registerClient, token } from "./mcp-oauth.controller";
import { createMcpKey, listMcpKeys, revokeMcpKey } from "./mcp-keys.controller";
import { handleMcp } from "./mcp-server";

// Called by the AI apps — paths fixed by the MCP/OAuth specs, no CRM login involved.
export const mcpRouter = Router();
const form = express.urlencoded({ extended: false, limit: "50kb" });

mcpRouter.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);
mcpRouter.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);
mcpRouter.get("/.well-known/oauth-authorization-server", authorizationServerMetadata);
mcpRouter.post("/oauth/register", registerClient);
mcpRouter.get("/oauth/authorize", asyncHandler(authorize));
mcpRouter.post("/oauth/authorize", form, asyncHandler(authorize));
mcpRouter.post("/oauth/token", form, asyncHandler(token));
mcpRouter.all("/mcp", asyncHandler(handleMcp));

// Called by the CRM's own Conexão page.
export const mcpKeysRouter = Router();
mcpKeysRouter.use(requireAuth);
mcpKeysRouter.get("/", asyncHandler(listMcpKeys));
mcpKeysRouter.post("/", asyncHandler(createMcpKey));
mcpKeysRouter.delete("/:id", asyncHandler(revokeMcpKey));
