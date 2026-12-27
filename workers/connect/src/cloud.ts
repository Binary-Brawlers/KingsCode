// Joining a Connect account by signing in to KingsCode Cloud. Cloud only decides who may ask: a
// computer already on the account still has to accept each device, and the keys it hands over are
// encrypted end to end.

import { type Env, reachAccount } from "./index.ts";
import {
  bearerToken,
  type Device,
  empty,
  failure,
  json,
  type Machine,
  parseCloudJoin,
  readBody,
  tokenId,
} from "./contract.ts";

export const CLOUD_JOIN_PATH = "/v1/cloud/join";
const CLOUD_TIMEOUT_MS = 10_000;
const TICKET = /^[A-Za-z0-9_-]{16,256}$/;
const SUBJECT = /^[A-Za-z0-9_-]{1,64}$/;

type Roster = { machines: (Machine & { online: boolean })[] };

/** Exchange a single-use ticket for Cloud's opaque user ID. Cloud refuses a ticket seen before. */
async function redeem(ticket: string, origin: string): Promise<string | Response> {
  let response: Response;
  try {
    response = await fetch(origin + "/v1/connect/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: ticket }),
      redirect: "manual",
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    });
    if (response.ok) {
      const { subject } = await response.json<{ subject?: unknown }>();
      if (typeof subject === "string" && SUBJECT.test(subject)) return subject;
    } else if (response.status === 401) {
      return failure(401, "unauthorized");
    }
  } catch {
    // Falls through. The cause could quote the ticket.
  }
  console.warn("cloud_unavailable");
  return failure(503, "cloud_unavailable");
}

export async function joinWithCloud(request: Request, env: Env): Promise<Response> {
  if (!env.CLOUD_ORIGIN || !env.CLOUD_ACCOUNTS) return failure(404, "not_found");
  if (request.method === "OPTIONS") {
    return empty(204, {
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
    });
  }
  if (request.method !== "POST") return empty(405, { Allow: "POST" });
  const ticket = bearerToken(request);
  if (!ticket || !TICKET.test(ticket)) return failure(401, "unauthorized");
  // Checked first, so a malformed request does not use up the ticket.
  const body = (await readBody(request, 8192)) ?? "";
  if (!parseCloudJoin(body)) return failure(400, "invalid_join");
  const subject = await redeem(ticket, env.CLOUD_ORIGIN);
  if (typeof subject !== "string") return subject;
  try {
    return await env.CLOUD_ACCOUNTS.getByName(subject).fetch(
      new Request("https://internal/join", { method: "POST", body }),
    );
  } catch {
    console.warn("connect_unavailable");
    return failure(503, "unavailable");
  }
}

/** Remembers which Connect account belongs to one Cloud user. Only the Worker can reach it. */
export class CloudAccount {
  #state: DurableObjectState;
  #env: Env;
  #last: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.#state = state;
    this.#env = env;
  }

  /** One at a time, so two computers signing in together cannot both create the account. */
  fetch(request: Request): Promise<Response> {
    const result = this.#last.then(() => this.#join(request));
    this.#last = result.catch(() => undefined);
    return result;
  }

  #call(account: string, path: string, body?: unknown): Promise<Response> {
    return reachAccount(
      this.#env,
      account,
      new Request("https://internal" + path, { method: "POST", body: JSON.stringify(body ?? {}) }),
    );
  }

  async #join(request: Request): Promise<Response> {
    const join = parseCloudJoin(await request.text());
    if (!join) return failure(400, "invalid_join");
    const { device, claim, replace } = join;
    const current = await this.#state.storage.get<string>("account");
    if (current && !replace) {
      const roster = await this.#call(current, "/roster");
      if (!roster.ok && roster.status !== 404) return failure(503, "unavailable");
      const { machines } = roster.ok ? await roster.json<Roster>() : { machines: [] };
      // Only a computer whose first attempt created this account holds its secret without having
      // been accepted. It never got the answer, so let it finish.
      const resumes = claim !== null && (await tokenId(claim.admin)) === current;
      // Nobody is left to accept a device once the last computer has gone, so start afresh.
      if (machines.length > 0 && !resumes) {
        const added = await this.#call(current, "/joiner", device satisfies Device);
        return added.ok ? json({ account: current, claimed: false, machines }) : added;
      }
    }
    if (!claim) return failure(404, "no_account");
    // Proves the caller holds the account's secret, so nobody can claim someone else's account.
    const account = await tokenId(claim.admin);
    if (!account) return failure(400, "invalid_join");
    const admitted = await this.#call(account, "/admit", claim.machine);
    if (!admitted.ok) return admitted;
    if (current && current !== account) {
      // Before the switch, so a failure leaves the old account in place and can be retried.
      const retired = await this.#call(current, "/retire");
      if (!retired.ok && retired.status !== 404) return failure(503, "unavailable");
    }
    await this.#state.storage.put("account", account);
    return json({ account, claimed: true, machines: [] });
  }
}
