/** Signs a phone in to KingsCode Cloud for long enough to ask to join its Connect account. The
 * session is ended straight after, so the phone never keeps access to deployments or billing. */
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { ConnectJoin, ConnectJoinMachine } from "./connectPairing.ts";

export const CLOUD_ORIGIN = "https://cloud.kingscode.dev";
export const CONNECT_ORIGIN = "https://connect.kingscode.dev";
const TIMEOUT_MS = 20_000;

export interface CloudGithubStart {
  readonly requestId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSeconds: number;
}

export type CloudSignIn =
  | { readonly status: "signedIn"; readonly session: string }
  | { readonly status: "twoFactor"; readonly challengeId: string }
  | { readonly status: "pending"; readonly intervalSeconds: number };

type Json = Record<string, unknown>;

/** Messages from Cloud are written to be shown. Anything else could quote a credential. */
export class ConnectCloudError extends Error {}

export function createConnectCloud({
  cloudOrigin = CLOUD_ORIGIN,
  connectOrigin = CONNECT_ORIGIN,
  deviceLabel,
}: {
  readonly cloudOrigin?: string;
  readonly connectOrigin?: string;
  readonly deviceLabel: string;
}) {
  async function post(url: string, body: Json, token?: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      const answer: unknown = await response.json().catch(() => null);
      return {
        status: response.status,
        ok: response.ok,
        body: (typeof answer === "object" && answer !== null ? answer : {}) as Json,
      };
    } catch {
      throw new ConnectCloudError("Could not reach KingsCode. Check your connection.");
    } finally {
      clearTimeout(timer);
    }
  }

  async function cloud(path: string, body: Json, token?: string): Promise<Json> {
    const answer = await post(cloudOrigin + path, body, token);
    if (answer.ok) return answer.body;
    const message = (answer.body.error as Json | undefined)?.message;
    throw new ConnectCloudError(
      typeof message === "string" && message ? message : "KingsCode Cloud refused the request.",
    );
  }

  function text(body: Json, key: string): string {
    const value = body[key];
    if (typeof value === "string" && value) return value;
    throw new ConnectCloudError("KingsCode Cloud sent an unexpected answer.");
  }
  const seconds = (body: Json, fallback: number) =>
    typeof body.interval === "number" && body.interval > 0 ? body.interval : fallback;

  function signIn(body: Json, interval = 5): CloudSignIn {
    if (typeof body.token === "string" && body.token) {
      return { status: "signedIn", session: body.token };
    }
    if (typeof body.challenge_id === "string") {
      return { status: "twoFactor", challengeId: body.challenge_id };
    }
    if (body.status === "pending") return { status: "pending", intervalSeconds: interval };
    if (body.status === "slow_down") {
      return { status: "pending", intervalSeconds: seconds(body, interval + 5) };
    }
    throw new ConnectCloudError("KingsCode Cloud sent an unexpected answer.");
  }

  return {
    startEmail: async (email: string) =>
      text(await cloud("/v1/auth/email/start", { email: email.trim() }), "request_id"),
    verifyEmail: async (requestId: string, code: string) =>
      signIn(
        await cloud("/v1/auth/email/verify", {
          request_id: requestId,
          code: code.trim(),
          device_label: deviceLabel,
        }),
      ),
    startGithub: async (): Promise<CloudGithubStart> => {
      const body = await cloud("/v1/auth/github/device", {});
      return {
        requestId: text(body, "request_id"),
        userCode: text(body, "user_code"),
        verificationUri: text(body, "verification_uri"),
        intervalSeconds: seconds(body, 5),
      };
    },
    pollGithub: async (start: CloudGithubStart) =>
      signIn(
        await cloud("/v1/auth/github/poll", {
          request_id: start.requestId,
          device_label: deviceLabel,
        }),
        start.intervalSeconds,
      ),
    verifyTwoFactor: async (challengeId: string, code: string) =>
      signIn(await cloud("/v1/auth/2fa/verify", { challenge_id: challengeId, code: code.trim() })),

    /** Uses up the session, whether or not joining works. */
    async join(session: string, random: (size: number) => Uint8Array): Promise<ConnectJoin> {
      try {
        const ticket = text(await cloud("/v1/connect/token", {}, session), "token");
        const token = bytesToHex(random(32));
        const answer = await post(
          connectOrigin + "/v1/cloud/join",
          { deviceId: bytesToHex(sha256(utf8ToBytes(token))), label: deviceLabel },
          ticket,
        );
        if (answer.body.error === "no_account") {
          throw new ConnectCloudError(
            "No computer is on this account yet. On your computer, open KingsCode → Settings → Environments and turn on KingsCode Connect.",
          );
        }
        const { account, machines } = answer.body;
        if (!answer.ok || typeof account !== "string" || !Array.isArray(machines)) {
          throw new ConnectCloudError("KingsCode Connect could not add this device. Try again.");
        }
        return {
          origin: connectOrigin,
          account,
          token,
          label: deviceLabel,
          machines: machines as ConnectJoinMachine[],
        };
      } finally {
        await cloud("/v1/auth/logout", {}, session).catch(() => undefined);
      }
    },
  };
}

export type ConnectCloud = ReturnType<typeof createConnectCloud>;
