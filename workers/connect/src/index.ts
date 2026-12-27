// Public Worker entry point. It authenticates admins before waking an account's Durable Object.

import { CLOUD_JOIN_PATH, joinWithCloud } from "./cloud.ts";
import {
  ADMISSION_HEADER,
  bearerToken,
  empty,
  failure,
  parseRoute,
  PRINCIPAL_HEADER,
  ROUTE_METHODS,
  tokenId,
} from "./contract.ts";

export interface Env {
  /** Comma-separated account IDs. Deny access if missing or empty. */
  ALLOWED_ACCOUNTS?: string;
  MCP_ORIGIN?: string;
  OAUTH_KV?: KVNamespace;
  CONNECT_ACCOUNTS: DurableObjectNamespace;
  /** KingsCode Cloud's address. Without it, people cannot join by signing in. */
  CLOUD_ORIGIN?: string;
  CLOUD_ACCOUNTS?: DurableObjectNamespace;
}

export { ConnectAccount } from "./account.ts";
export { CloudAccount } from "./cloud.ts";

export function isAllowed(account: string, setting = ""): boolean {
  const allowed = setting.split(",").flatMap((entry) => entry.trim() || []);
  return setting.trim() === "*" || allowed.includes(account);
}

/** Whether an account could be served: listed by the operator, or possibly joined through Cloud. */
export function mayServe(account: string, env: Env): boolean {
  return isAllowed(account, env.ALLOWED_ACCOUNTS) || !!env.CLOUD_ORIGIN;
}

/** Forward to an account's object, which turns away unlisted accounts that Cloud never admitted. */
export function reachAccount(env: Env, account: string, request: Request): Promise<Response> {
  const forwarded = new Request(request);
  // Always overwritten, because the caller controls the original headers.
  forwarded.headers.set(
    ADMISSION_HEADER,
    isAllowed(account, env.ALLOWED_ACCOUNTS) ? "listed" : "cloud",
  );
  return env.CONNECT_ACCOUNTS.getByName(account).fetch(forwarded);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // `wrangler dev` serves plain HTTP on loopback.
    const secure =
      url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
    // Refusing queries keeps tokens from being put in URLs.
    if (!secure || /[?#]/.test(request.url)) return failure(404, "not_found");
    if (url.pathname === CLOUD_JOIN_PATH) return joinWithCloud(request, env);
    const route = parseRoute(url.pathname);
    if (!route || !mayServe(route.account, env)) return failure(404, "not_found");

    if (route.action === "mcp" && (!env.OAUTH_KV || env.MCP_ORIGIN !== url.origin))
      return failure(404, "not_found");
    const methods = ROUTE_METHODS[route.action];
    if (request.method === "OPTIONS") {
      return empty(204, {
        "Access-Control-Allow-Methods": methods.join(", "),
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "86400",
      });
    }
    if (!methods.includes(request.method)) return empty(405, { Allow: methods.join(", ") });

    const upgrade = route.action === "host" || route.action === "join";
    if (upgrade && request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return empty(426, { Upgrade: "websocket" });
    }

    let principal = "";
    if (route.action !== "join") {
      principal = (await tokenId(bearerToken(request))) ?? "";
      if (!principal) return failure(401, "unauthorized");
      // Only the machine list is open to devices, which the account object looks up.
      if (principal !== route.account && route.action !== "machines") {
        return failure(401, "unauthorized");
      }
    }

    try {
      const forwarded = new Request(request);
      // Overwrite anything the caller supplied, and keep the raw token out of the object.
      forwarded.headers.set(PRINCIPAL_HEADER, principal);
      forwarded.headers.delete("Authorization");
      return await reachAccount(env, route.account, forwarded);
    } catch {
      console.warn("connect_unavailable");
      return failure(503, "unavailable");
    }
  },
} satisfies ExportedHandler<Env>;
