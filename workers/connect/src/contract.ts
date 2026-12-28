// Wire validation shared by the public Worker and the account Durable Object.

/** Largest WebSocket frame accepted or sent on either leg, in UTF-8 bytes. */
export const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 4096;
const MAX_MACHINE_HEADER_CHARS = 4096;

/** Set by the Worker on every forwarded request: SHA-256 of the bearer token, or empty. */
export const PRINCIPAL_HEADER = "X-KC-Principal";

/** Set by the Worker to "cloud" when only the account object knows whether the account may be used. */
export const ADMISSION_HEADER = "X-KC-Admission";

const HEX_64 = /^[0-9a-f]{64}$/;
const STREAM_ID = /^(?:mcp:)?[0-9a-f]{32}$/;
export const ENVIRONMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// 32 bytes as unpadded base64url. The last character carries two bits that must be zero.
const PUBLIC_KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ROUTE = /^\/v1\/([0-9a-f]{64})\/(devices|machines|host|join|mcp)(?:\/([^/]+))?$/;

export type Route =
  | { account: string; action: "devices" | "machines" | "host" | "mcp" }
  | { account: string; action: "device"; deviceId: string }
  | { account: string; action: "machine"; environmentId: string }
  | { account: string; action: "join"; environmentId: string };

export type Device = { deviceId: string; label: string };
export type Machine = { environmentId: string; label: string; kind: string; publicKey: string };

/** Methods each action supports. `host` and `join` are WebSocket upgrades. */
export const ROUTE_METHODS: Record<Route["action"], readonly string[]> = {
  devices: ["GET", "POST"],
  device: ["DELETE"],
  machines: ["GET"],
  machine: ["DELETE"],
  host: ["GET"],
  mcp: ["POST"],
  join: ["GET"],
};

export function parseRoute(pathname: string): Route | null {
  const match = ROUTE.exec(pathname);
  const account = match?.[1];
  const action = match?.[2];
  const id = match?.[3];
  if (account === undefined) return null;
  if (id === undefined) {
    return action === "devices" || action === "machines" || action === "host" || action === "mcp"
      ? { account, action }
      : null;
  }
  if (action === "devices") {
    return HEX_64.test(id) ? { account, action: "device", deviceId: id } : null;
  }
  if (!ENVIRONMENT_ID.test(id)) return null;
  if (action === "machines") return { account, action: "machine", environmentId: id };
  if (action === "join") return { account, action, environmentId: id };
  return null;
}

// Browser clients authenticate with a bearer token and never with cookies, so any origin may ask.
const HEADERS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...HEADERS, "Content-Type": "application/json" },
  });
}

export function empty(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...HEADERS, ...headers } });
}

export function failure(status: number, error: string): Response {
  return json({ error }, status);
}

/** SHA-256 of a token's UTF-8 text, or null when it is not 64 lowercase hex characters. */
export async function tokenId(token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !HEX_64.test(token)) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return hex(new Uint8Array(digest));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomStreamId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

export function bearerToken(request: Request): string | null {
  return /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? null;
}

export function frameFits(frame: string): boolean {
  if (frame.length > MAX_FRAME_BYTES) return false;
  // One UTF-16 code unit is at most three UTF-8 bytes, so short frames need no encoding.
  return (
    frame.length * 3 <= MAX_FRAME_BYTES ||
    new TextEncoder().encode(frame).byteLength <= MAX_FRAME_BYTES
  );
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= max &&
    !/\p{Cc}/u.test(value)
  );
}

export async function readBody(request: Request, limit = MAX_BODY_BYTES): Promise<string | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

function readDevice({ deviceId, label }: Record<string, unknown>): Device | null {
  if (typeof deviceId !== "string" || !HEX_64.test(deviceId) || !isText(label, 128)) return null;
  return { deviceId, label };
}

export async function parseDevice(request: Request): Promise<Device | null> {
  const body = parseObject((await readBody(request)) ?? "");
  return body && readDevice(body);
}

export type CloudJoin = {
  device: Device;
  /** Sent by computers: the account to create if this Cloud user has none. */
  claim: { admin: string; machine: Machine } | null;
  /** Leave the current account behind, for a user who lost every computer on it. */
  replace: boolean;
};

export function parseCloudJoin(text: string): CloudJoin | null {
  const body = parseObject(text);
  const device = body && readDevice(body);
  if (!device) return null;
  const { admin, machine: header, replace = false } = body;
  if (typeof replace !== "boolean") return null;
  if (admin === undefined && header === undefined) {
    return replace ? null : { device, claim: null, replace };
  }
  const machine = typeof header === "string" ? parseMachine(header) : null;
  if (typeof admin !== "string" || !HEX_64.test(admin) || !machine) return null;
  return { device, claim: { admin, machine }, replace };
}

export function parseMachine(header: string | null): Machine | null {
  if (!header || header.length > MAX_MACHINE_HEADER_CHARS || !/^[A-Za-z0-9_-]+$/.test(header)) {
    return null;
  }
  let text: string;
  try {
    const binary = atob(header.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  const body = parseObject(text);
  if (!body) return null;
  const { environmentId, label, kind, publicKey } = body;
  if (typeof environmentId !== "string" || !ENVIRONMENT_ID.test(environmentId)) return null;
  if (typeof publicKey !== "string" || !PUBLIC_KEY.test(publicKey)) return null;
  if (!isText(label, 128) || !isText(kind, 64)) return null;
  return { environmentId, label, kind, publicKey };
}

/** The token from a client's first frame. The value itself is validated by `tokenId`. */
export function parseJoin(frame: string): unknown {
  return frame.length <= 256 ? parseObject(frame)?.token : undefined;
}

export function parseHostFrame(frame: string): { stream: string; data: string | null } | null {
  const body = parseObject(frame);
  if (!body) return null;
  const { stream, data } = body;
  if (typeof stream !== "string" || !STREAM_ID.test(stream)) return null;
  if (typeof data !== "string" && data !== null) return null;
  return { stream, data };
}
