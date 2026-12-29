import crypto from "crypto";
import { Request, Response } from "express";
import { accessFromKey, accessFromKeyId, ISSUER, MCP_URL, readToken, signToken } from "./mcp-auth";

// Minimal OAuth 2.1 (authorization code + PKCE + dynamic registration) in front of the MCP
// server, because ChatGPT and Muse can't send a fixed key. The "login" is pasting the MCP key.
// Nothing is stored: clients, codes and tokens are signed, and each points at the McpKey row.

const CODE_TTL = 120;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 24 * 60 * 60;

// Codes already exchanged, until they'd have expired anyway. In memory is enough: the API is a
// single process and a code only lives two minutes.
const usedCodes = new Map<string, number>();

export function protectedResourceMetadata(_req: Request, res: Response) {
  res.json({
    resource: MCP_URL,
    authorization_servers: [ISSUER],
    bearer_methods_supported: ["header"],
    scopes_supported: ["crm"],
    resource_name: "CRM WhatsApp",
  });
}

export function authorizationServerMetadata(_req: Request, res: Response) {
  res.json({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    registration_endpoint: `${ISSUER}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["crm"],
    authorization_response_iss_parameter_supported: true,
  });
}

function isAllowedRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1000) return false;
  try {
    const url = new URL(value);
    if (url.hash) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch {
    return false;
  }
}

export function registerClient(req: Request, res: Response) {
  const redirectUris = req.body?.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(isAllowedRedirect)) {
    return res.status(400).json({ error: "invalid_redirect_uri" });
  }
  const name = typeof req.body.client_name === "string" ? req.body.client_name.slice(0, 80) : "Aplicativo de IA";
  res.status(201).json({
    client_id: signToken("client", { name, redirectUris }),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "crm",
  });
}

interface Client {
  name: string;
  redirectUris: string[];
}

// Apps installed on the computer (Claude Code...) pick a new local port each time.
function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const a = new URL(registered);
  const b = new URL(requested);
  if (a.protocol !== "http:") return false;
  a.port = b.port = "";
  return a.href === b.href;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function sendPage(res: Response, status: number, body: string) {
  res
    .status(status)
    .set({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    })
    .type("html")
    .send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar ao CRM WhatsApp</title><style>
body{font-family:system-ui,sans-serif;background:#f9fafb;color:#111827;margin:0;padding:24px;display:grid;place-items:center;min-height:90vh}
main{box-sizing:border-box;background:#fff;border:1px solid #e5e7eb;border-radius:16px;padding:24px;max-width:420px;width:100%}
h1{font-size:18px;margin:0 0 12px}p,label{font-size:14px;line-height:1.5;color:#4b5563}b{color:#111827;overflow-wrap:anywhere}
input{box-sizing:border-box;width:100%;font-size:16px;padding:10px 12px;margin:6px 0 16px;border:1px solid #6b7280;border-radius:12px}
button{width:100%;font-size:15px;font-weight:600;padding:11px;border:0;border-radius:12px;background:#111827;color:#fff;cursor:pointer}
.erro{color:#b91c1c}</style></head><body><main>${body}</main></body></html>`);
}

// GET shows the screen, POST receives the key. Both carry the same OAuth parameters.
export async function authorize(req: Request, res: Response) {
  const source = (req.method === "POST" ? req.body : req.query) as Record<string, unknown>;
  const param = (name: string) => (typeof source?.[name] === "string" ? (source[name] as string) : "");

  const client = readToken<Client>("client", param("client_id"));
  const redirectUri = param("redirect_uri");
  // Until both are known to be good, errors stay on this page — never redirect to an unchecked URL.
  if (!client || !isAllowedRedirect(redirectUri) || !client.redirectUris.some((uri) => redirectMatches(uri, redirectUri))) {
    return sendPage(res, 400, "<h1>Pedido de conexão inválido</h1><p>Volte ao aplicativo de IA, remova o conector e adicione de novo com o link do CRM.</p>");
  }

  const redirect = (params: Record<string, string>) => {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (param("state")) url.searchParams.set("state", param("state"));
    url.searchParams.set("iss", ISSUER);
    res.set("Referrer-Policy", "no-referrer").redirect(302, url.toString());
  };

  if (param("response_type") !== "code") return redirect({ error: "unsupported_response_type" });
  if (param("code_challenge_method") !== "S256" || !param("code_challenge")) {
    return redirect({ error: "invalid_request", error_description: "PKCE S256 required" });
  }
  if (!isOurResource(param("resource"))) return redirect({ error: "invalid_target" });

  let error = "";
  if (req.method === "POST") {
    const access = await accessFromKey(param("key"));
    if (access) {
      const code = signToken(
        "code",
        { keyId: access.keyId, clientId: param("client_id"), redirectUri, challenge: param("code_challenge") },
        CODE_TTL,
      );
      return redirect({ code });
    }
    error = '<p class="erro" role="alert">Chave inválida ou revogada. Confira na aba Conexão do CRM.</p>';
  }

  const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource", "scope"]
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(param(name))}">`)
    .join("");
  sendPage(
    res,
    error ? 401 : 200,
    `<h1>Conectar ao CRM WhatsApp</h1>
<p><b>${escapeHtml(client.name)}</b> quer acessar os dados do seu CRM. Depois de autorizar, você volta para <b>${escapeHtml(new URL(redirectUri).host)}</b>.</p>
<p>Só continue se foi você quem começou esta conexão e reconhece esse endereço.</p>
${error}<form method="post" action="/oauth/authorize">${hidden}
<label for="key">Chave de acesso (CRM → Conexão → MCP / API)</label>
<input id="key" name="key" type="password" autocomplete="off" required autofocus>
<button type="submit">Autorizar</button></form>`,
  );
}

function isOurResource(resource: unknown): boolean {
  if (!resource) return true;
  return typeof resource === "string" && [MCP_URL, ISSUER].includes(resource.replace(/\/+$/, ""));
}

export async function token(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  const body = (req.body ?? {}) as Record<string, unknown>;
  const fail = (error: string) => res.status(400).json({ error });
  if (!isOurResource(body.resource)) return fail("invalid_target");

  let keyId: string;
  let clientId: string;

  if (body.grant_type === "authorization_code") {
    const code = readToken<{ keyId: string; clientId: string; redirectUri: string; challenge: string }>("code", body.code);
    if (!code || code.clientId !== body.client_id || code.redirectUri !== body.redirect_uri) return fail("invalid_grant");
    if (typeof body.code_verifier !== "string") return fail("invalid_grant");
    if (crypto.createHash("sha256").update(body.code_verifier).digest("base64url") !== code.challenge) return fail("invalid_grant");

    const now = Date.now();
    for (const [jti, expires] of usedCodes) if (expires < now) usedCodes.delete(jti);
    if (usedCodes.has(code.jti)) return fail("invalid_grant");
    usedCodes.set(code.jti, now + CODE_TTL * 1000);
    ({ keyId, clientId } = code);
  } else if (body.grant_type === "refresh_token") {
    const refresh = readToken<{ keyId: string; clientId: string }>("refresh", body.refresh_token);
    if (!refresh || refresh.clientId !== body.client_id) return fail("invalid_grant");
    ({ keyId, clientId } = refresh);
  } else {
    return fail("unsupported_grant_type");
  }

  if (!(await accessFromKeyId(keyId))) return fail("invalid_grant");
  res.json({
    access_token: signToken("access", { keyId }, ACCESS_TTL),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: signToken("refresh", { keyId, clientId }, REFRESH_TTL),
    scope: "crm",
  });
}
