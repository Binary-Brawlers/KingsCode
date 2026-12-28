// Optional OAuth resource on the same trusted HTTPS origin as KingsCode Connect.
// Never forward arbitrary paths, bearer tokens or headers to a machine.
import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import relay, { mayServe, reachAccount, type Env } from "./index.ts";
import { failure, readBody, tokenId } from "./contract.ts";
export { ConnectAccount } from "./account.ts";
export { CloudAccount } from "./cloud.ts";

interface GatewayEnv extends Env {
  /** Per address, for creating OAuth clients. Assistants share addresses, so keep it generous. */
  REGISTER_LIMIT?: RateLimit;
  /** Per KingsCode account, for tool calls. */
  CALL_LIMIT?: RateLimit;
}

interface OAuthEnv extends GatewayEnv {
  OAUTH_PROVIDER: OAuthHelpers;
}

async function limited(limit: RateLimit | undefined, key: string): Promise<boolean> {
  return limit !== undefined && !(await limit.limit({ key })).success;
}

const OFFLINE =
  "The computer running KingsCode is offline. Ask the user to turn it on and open KingsCode, then try again.";
const TIMED_OUT =
  "KingsCode did not answer in time. The request may still have gone through, so check thread_list before trying again.";

/** Assistants hide HTTP errors, so tell the model why a tool call could not reach the computer. */
function explain(response: Response, data: string): Response {
  const text = response.status === 503 ? OFFLINE : response.status === 504 ? TIMED_OUT : null;
  if (text === null) return response;
  try {
    const { id, method } = JSON.parse(data) ?? {};
    if (method !== "tools/call" || (typeof id !== "string" && typeof id !== "number"))
      return response;
    const result = { content: [{ type: "text", text }], isError: true };
    return Response.json(
      { jsonrpc: "2.0", id, result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return response;
  }
}

type Grant = { account: string; machine: string; secret: string };

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function authorize(request: Request, env: OAuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (new URL(request.url).pathname !== "/authorize") return failure(404, "not_found");
  if (request.method === "GET") {
    const auth = await oauth.parseAuthRequest(request);
    const client = await oauth.describeConsent(auth);
    if (
      auth.responseType !== "code" ||
      !auth.codeChallenge ||
      auth.codeChallengeMethod !== "S256" ||
      (!client.redirectIsLoopback && !client.redirectUri.startsWith("https://"))
    )
      return failure(400, "https_and_pkce_required");
    const { headers, handle } = await oauth.beginConsent(auth);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    headers.set("Referrer-Policy", "same-origin");
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'unsafe-inline'",
    );
    return new Response(
      `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Connect to KingsCode</title><style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font:16px/1.55 system-ui;max-width:32rem;margin:8vh auto;padding:1.4rem;overflow-wrap:anywhere}input,button{font:inherit;padding:.65rem;border-radius:.5rem;border:1px solid #8888}input{width:100%;box-sizing:border-box;margin:.5rem 0 1rem}button{cursor:pointer}button:first-of-type{background:#2850b5;color:white}</style>
    <h1>Connect to KingsCode</h1>
    <ol><li>Open KingsCode on the computer with your projects. New here? <a href="https://kingscode.dev" target="_blank" rel="noreferrer">Get KingsCode</a>.</li>
    <li>Go to <strong>Settings → Environments → Connect an assistant</strong>. Turn on KingsCode Connect first if it is off. On a server, run <code>kingscode connect assistant</code>.</li>
    <li>Choose your projects, copy the code and paste it here.</li></ol>
    ${client.redirectIsLoopback ? "<p><strong>Local callback.</strong> Any process on your computer may receive this code. Continue only if you started a trusted local client.</p>" : ""}
    <form method="post" action="/authorize"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
    <label>Code from KingsCode<input type="password" name="code" required autocomplete="off" spellcheck="false"></label>
    <button>Allow selected access</button> <button formnovalidate name="deny" value="yes">Cancel</button></form>
    <p>Only continue if you started this and trust <strong>${escapeHtml(client.redirectHost)}</strong>. It and the KingsCode Connect server can read conversations in the projects you chose and, if you allowed it, start agents. Access ends after 90 days, or when you revoke it in KingsCode. <a href="/privacy" target="_blank" rel="noreferrer">Data and privacy</a></p>
    <p><small>Returns to ${escapeHtml(client.redirectUri)}</small></p></html>`,
      { headers },
    );
  }
  if (request.method !== "POST" || request.headers.get("Origin") !== env.MCP_ORIGIN)
    return failure(403, "invalid_origin");
  const form = new URLSearchParams((await readBody(request)) ?? "");
  const handle = form.get("handle") ?? "";
  if (form.has("deny")) {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 303, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const [, account, secret] =
    /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(form.get("code")?.trim() ?? "") ?? [];
  const digest = await tokenId(secret);
  if (!account || !secret || !digest || !mayServe(account, env))
    return failure(403, "invalid_code");
  const result = await reachAccount(
    env,
    account,
    new Request("https://internal/redeem", { method: "POST", body: digest }),
  );
  if (!result.ok)
    return new Response(
      "That code is wrong, expired or already used. Go back to your assistant, choose Connect again and create a new code in KingsCode.",
      { status: 403 },
    );
  const { machine } = await result.json<{ machine: string }>();
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: digest,
    metadata: { name: "KingsCode" },
    scope: approved.request.scope,
    props: { account, machine, secret } satisfies Grant,
  });
  approved.headers.set("Location", redirectTo);
  approved.headers.set("Cache-Control", "no-store");
  approved.headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 303, headers: approved.headers });
}

async function invoke(request: Request, env: GatewayEnv, grant: Grant) {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp" || url.search) return failure(404, "not_found");
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json")
    return failure(415, "expected_json");
  const { account, machine, secret } = grant;
  if (!mayServe(account, env)) return failure(403, "account_disabled");
  const data = await readBody(request, 256 * 1024);
  if (!data) return failure(400, "invalid_body");
  if (await limited(env.CALL_LIMIT, account)) return failure(429, "busy");
  const response = await reachAccount(
    env,
    account,
    new Request("https://internal/invoke", {
      method: "POST",
      body: JSON.stringify({ machine, secret, data }),
    }),
  );
  return explain(response, data);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v1/")) return relay.fetch(request, env);
    if (!env.OAUTH_KV || env.MCP_ORIGIN !== url.origin || url.protocol !== "https:")
      return failure(404, "not_found");
    if (url.pathname === "/.well-known/ai-catalog.json" || url.pathname === "/mcp/server-card") {
      return discovery(request.method, url);
    }
    if (
      url.pathname === "/register" &&
      (await limited(env.REGISTER_LIMIT, request.headers.get("CF-Connecting-IP") ?? ""))
    ) {
      return failure(429, "busy");
    }
    if (url.pathname === "/privacy" && request.method === "GET") {
      return new Response(privacy, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const provider = new OAuthProvider<OAuthEnv>({
      apiRoute: "/mcp",
      apiHandler: {
        fetch: (req, bindings, context) => invoke(req, bindings, context.props as Grant),
      },
      resourceMetadata: { resource: url.origin + "/mcp", resource_name: "KingsCode" },
      defaultHandler: { fetch: authorize },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      allowTokenExchangeGrant: false,
      scopesSupported: ["offline_access"],
      accessTokenTTL: 3600,
      refreshTokenTTL: 90 * 86400,
      onError: () => undefined,
    });
    try {
      return await provider.fetch(request, env, ctx);
    } catch {
      return failure(400, "connection_failed");
    }
  },
} satisfies ExportedHandler<OAuthEnv>;

const privacy = `KingsCode Connect plugin privacy

This service connects your chosen assistant to your own computer running KingsCode. Nothing is shared until you choose projects in KingsCode and paste a one-time code. It processes project and thread identifiers, names, agent prompts, recent messages and tool results to fulfill requests. The assistant and this server can see that traffic. Connect runs on Cloudflare. The assistant provider and any coding agents you use process data under their own policies.

The gateway forwards tool requests and results without writing their bodies to its database. It stores registration and OAuth records in Workers KV, including encrypted grant properties. The relay stores machine details and one-time code hashes. Unused codes expire after five minutes and are removed on a later invitation. Access tokens last one hour. Machine grants expire after 90 days. Expiration stops access and does not necessarily erase associated records.

Revoke access under Connect an assistant in KingsCode and disconnect the plugin in your assistant. Started threads remain on your machine. Messages already sent to an assistant may remain in its history. For connect.kingscode.dev, email support@kingscode.dev about access logs, retention or deletion of server records. For any other deployment, contact its operator.`;

// Public discovery (SEP-2127). Tool names, machine identity and grants remain private.
function discovery(method: string, url: URL): Response {
  const cardType = "application/mcp-server-card+json";
  const catalog = url.pathname === "/.well-known/ai-catalog.json";
  const headers = {
    "Content-Type": catalog ? "application/ai-catalog+json" : cardType,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Cache-Control": "public, max-age=300",
  };
  if (method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (method !== "GET" && method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } });
  const data = catalog
    ? {
        specVersion: "1.0",
        entries: [
          {
            identifier: "urn:air:" + url.hostname + ":mcp:kingscode",
            type: cardType,
            url: url.origin + "/mcp/server-card",
          },
        ],
      }
    : {
        $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
        name: url.hostname.split(".").reverse().join(".") + "/kingscode",
        title: "KingsCode",
        version: "0.1.0",
        description: "Read shared project threads and delegate coding tasks to KingsCode agents.",
        remotes: [{ type: "streamable-http", url: url.origin + "/mcp" }],
      };
  return new Response(method === "HEAD" ? null : JSON.stringify(data), { headers });
}
