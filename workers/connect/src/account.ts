// One account's device and machine registry, plus its hibernating relay sockets.

import {
  ADMISSION_HEADER,
  type Device,
  ENVIRONMENT_ID,
  readBody,
  empty,
  failure,
  frameFits,
  json,
  type Machine,
  parseDevice,
  parseHostFrame,
  parseJoin,
  parseMachine,
  parseRoute,
  PRINCIPAL_HEADER,
  randomStreamId,
  tokenId,
} from "./contract.ts";

const JOIN_TIMEOUT_MS = 10_000;
/** How long a device that signed in with Cloud may wait for a computer to accept it. */
const JOINER_LIFETIME_MS = 15 * 60_000;
const MAX_JOINERS = 16;
const MAX_DEVICES = 64;
const MAX_MACHINES = 64;
// Clients open one socket per HTTP request, so both limits must sit well above a page-load burst.
const MAX_PENDING = 256;
const MAX_STREAMS = 128; // Per device and machine. The daemon serves 64 at a time.
const OPEN = 1;

/** WebSocket close codes in the application range. The README documents them for clients. */
const CLOSE = {
  done: 1000,
  binary: 1003,
  protocol: 1008,
  tooBig: 1009,
  unauthorized: 4401,
  suspended: 4403,
  offline: 4404,
  timeout: 4408,
  replaced: 4409,
  removed: 4410,
  evicted: 4429,
} as const;

// Attachments survive hibernation, so all per-socket state lives in them.
type HostSocket = { role: "host"; environmentId: string; hostId: string };
type PendingSocket = {
  role: "pending";
  environmentId: string;
  stream: string;
  since: number;
  checking: boolean;
};
type ClientSocket = {
  role: "client";
  environmentId: string;
  stream: string;
  since: number;
  deviceId: string;
  hostId: string;
};
type Roles = { host: HostSocket; pending: PendingSocket; client: ClientSocket };
type Role = keyof Roles;
type Attachment = Roles[Role] | { role: "closed" };
type Live<R extends Role> = { ws: WebSocket; info: Roles[R] };

function attachment(ws: WebSocket): Attachment {
  return (ws.deserializeAttachment() as Attachment | null) ?? { role: "closed" };
}

function attach(ws: WebSocket, info: Attachment): void {
  ws.serializeAttachment(info);
}

/** Close a socket and mark it, so its later close event does no further work. */
function end(ws: WebSocket, code: number, reason: string): void {
  attach(ws, { role: "closed" });
  try {
    ws.close(code, reason);
  } catch {
    // The peer already closed it.
  }
}

function send(ws: WebSocket, frame: string): boolean {
  if (ws.readyState !== OPEN) return false;
  try {
    ws.send(frame);
    return true;
  } catch {
    return false;
  }
}

/** The oldest sockets to drop so that at most `limit` remain. */
function excess<T extends { info: { since: number } }>(sockets: T[], limit: number): T[] {
  return sockets
    .sort((a, b) => a.info.since - b.info.since)
    .slice(0, Math.max(0, sockets.length - limit));
}

/** Private Durable Object named by the account ID. Only the Worker can reach it. */
export class ConnectAccount {
  #state: DurableObjectState;
  #sql: SqlStorage;
  #registered: boolean;
  /** Whether a Cloud user created this account. Listed accounts do not need it. */
  #admitted: boolean;
  /** Whether the Cloud user is suspended. Everything is kept for when that is lifted. */
  #paused: boolean;
  #calls = new Map<string, { hostId: string; finish: (response: Response) => void }>();

  constructor(state: DurableObjectState) {
    this.#state = state;
    this.#sql = state.storage.sql;
    // Unauthenticated requests can name any account, so they must not create tables.
    this.#registered = this.#hasTable("machines");
    // Dropped again when the account is retired.
    this.#admitted = this.#hasTable("joiners");
    this.#paused = this.#hasTable("paused");
  }

  #hasTable(name: string): boolean {
    return (
      this.#sql.exec("SELECT name FROM sqlite_master WHERE name = ?", name).toArray().length > 0
    );
  }

  #register(): void {
    if (this.#registered) return;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS machines (
        environment_id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL,
        public_key TEXT NOT NULL
      );
    `);
    this.#registered = true;
  }

  async fetch(request: Request): Promise<Response> {
    // Only the OAuth handler has access to these internal paths. The public
    // relay entry point admits /v1 routes exclusively.
    const path = new URL(request.url).pathname;
    if (path === "/admit") return this.#admit(await request.json());
    if (!this.#admitted && request.headers.get(ADMISSION_HEADER) === "cloud") {
      // Tells a computer that was off at the time to end its devices' direct sessions.
      const route = parseRoute(path);
      return route?.action === "devices" &&
        request.headers.get(PRINCIPAL_HEADER) === route.account &&
        this.#hasTable("replaced")
        ? failure(410, "account_replaced")
        : failure(404, "not_found");
    }
    if (path === "/pause") return this.#pause();
    if (path === "/resume") return this.#resume();
    if (path === "/retire") return this.#retire();
    // An account its operator listed does not depend on Cloud.
    if (this.#paused && request.headers.get(ADMISSION_HEADER) === "cloud") {
      return failure(403, "account_suspended");
    }
    if (path === "/roster") return json({ machines: this.#machines() });
    if (path === "/joiner") return this.#addJoiner(await request.json());
    if (path === "/redeem") return this.#redeem(await request.text());
    if (path === "/invoke") return this.#invoke(await request.json());
    const route = parseRoute(path);
    if (!route) return failure(404, "not_found");
    if (route.action === "join") return this.#join(route.environmentId);

    const principal = request.headers.get(PRINCIPAL_HEADER) ?? "";
    const admin = principal === route.account;
    if (!admin && !(route.action === "machines" && this.#hasDevice(principal))) {
      return failure(401, "unauthorized");
    }
    switch (route.action) {
      case "mcp":
        return this.#invite(request);
      case "devices":
        return request.method === "POST"
          ? this.#addDevice(request, route.account)
          : json({ devices: this.#devices() });
      case "device":
        return this.#revokeDevice(route.deviceId);
      case "machines":
        return json({ machines: this.#machines() });
      case "machine":
        return this.#removeMachine(route.environmentId);
      case "host":
        return this.#host(request);
    }
  }

  /** Create the account for a Cloud user, along with the computer that asked for it. */
  #admit(machine: Machine): Response {
    this.#register();
    const refused = this.#pin(machine);
    if (refused) return refused;
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS joiners (device_id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
    );
    this.#sql.exec("DROP TABLE IF EXISTS replaced");
    this.#admitted = true;
    return empty(204);
  }

  /** Let a device connect for long enough to be accepted. It is not on the account until then. */
  #addJoiner({ deviceId }: Device): Response {
    if (!this.#admitted) return failure(404, "not_found");
    this.#sql.exec("DELETE FROM joiners WHERE expires <= ?", Date.now());
    this.#sql.exec(
      "INSERT INTO joiners VALUES (?, ?) ON CONFLICT (device_id) DO UPDATE SET expires = excluded.expires",
      deviceId,
      Date.now() + JOINER_LIFETIME_MS,
    );
    this.#sql.exec(
      "DELETE FROM joiners WHERE device_id NOT IN (SELECT device_id FROM joiners ORDER BY expires DESC, rowid DESC LIMIT ?)",
      MAX_JOINERS,
    );
    return empty(204);
  }

  /** Disconnect a suspended user's computers and devices, and refuse them until resumed. */
  #pause(): Response {
    this.#sql.exec("CREATE TABLE IF NOT EXISTS paused (at INTEGER)");
    this.#paused = true;
    for (const role of ["pending", "client"] as const) {
      for (const { ws } of this.#live(role)) end(ws, CLOSE.suspended, "account suspended");
    }
    for (const host of this.#live("host")) {
      this.#endHost(host, CLOSE.suspended, "account suspended");
    }
    return empty(204);
  }

  #resume(): Response {
    this.#sql.exec("DROP TABLE IF EXISTS paused");
    this.#paused = false;
    return empty(204);
  }

  /** Forget an account its owner replaced, and disconnect everything still using it. */
  #retire(): Response {
    // Computers must also end direct sessions, which do not pass through here.
    for (const { deviceId } of this.#devices()) {
      for (const { ws } of this.#live("host")) {
        send(ws, JSON.stringify({ stream: "revoke", deviceId, data: null }));
      }
    }
    if (this.#registered) {
      this.#sql.exec("DELETE FROM devices");
      this.#sql.exec("DELETE FROM machines");
    }
    if (this.#hasTable("mcp_codes")) this.#sql.exec("DELETE FROM mcp_codes");
    this.#sql.exec("DROP TABLE IF EXISTS joiners");
    this.#sql.exec("CREATE TABLE IF NOT EXISTS replaced (at INTEGER)");
    this.#admitted = false;
    for (const host of this.#live("host")) this.#endHost(host, CLOSE.removed, "account replaced");
    for (const { ws } of this.#live("pending")) end(ws, CLOSE.unauthorized, "account replaced");
    return empty(204);
  }

  async #invite(request: Request): Promise<Response> {
    const body = await readBody(request);
    if (!body) return failure(400, "invalid_invite");
    let invite: { digest?: unknown; environmentId?: unknown } | null;
    try {
      invite = JSON.parse(body);
    } catch {
      return failure(400, "invalid_invite");
    }
    const { digest, environmentId } = invite ?? {};
    if (
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      typeof environmentId !== "string" ||
      !ENVIRONMENT_ID.test(environmentId)
    )
      return failure(400, "invalid_invite");
    this.#register();
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS mcp_codes (digest TEXT PRIMARY KEY, machine TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
    this.#sql.exec("DELETE FROM mcp_codes WHERE expires <= ?", Date.now());
    this.#sql.exec(
      "INSERT INTO mcp_codes VALUES (?,?,?)",
      digest,
      environmentId,
      Date.now() + 300_000,
    );
    return empty(204);
  }

  #redeem(digest: string): Response {
    if (!this.#registered || !this.#hasTable("mcp_codes")) return failure(403, "invalid_code");
    const [row] = this.#sql
      .exec<{ machine: string }>(
        "DELETE FROM mcp_codes WHERE digest = ? AND expires > ? RETURNING machine",
        digest,
        Date.now(),
      )
      .toArray();
    return row ? json(row) : failure(403, "invalid_code");
  }

  #invoke({
    machine,
    secret,
    data,
  }: {
    machine: string;
    secret: string;
    data: string;
  }): Promise<Response> | Response {
    const host = this.#hostOf(machine);
    if (!host) return failure(503, "machine_offline");
    if (this.#calls.size >= 32) return failure(429, "busy");
    const stream = "mcp:" + randomStreamId();
    const frame = JSON.stringify({ stream, deviceId: secret, data });
    if (!frameFits(frame)) return failure(413, "too_large");
    return new Promise((resolve) => {
      const finish = (response: Response) => {
        clearTimeout(timer);
        this.#calls.delete(stream);
        resolve(response);
      };
      const timer = setTimeout(() => finish(failure(504, "machine_timeout")), 30_000);
      this.#calls.set(stream, { hostId: host.info.hostId, finish });
      if (!send(host.ws, frame)) finish(failure(503, "machine_offline"));
    });
  }

  #hasDevice(deviceId: string): boolean {
    return (
      this.#registered &&
      this.#sql.exec("SELECT 1 FROM devices WHERE device_id = ?", deviceId).toArray().length > 0
    );
  }

  #isJoining(deviceId: string): boolean {
    return (
      this.#admitted &&
      this.#sql
        .exec("SELECT 1 FROM joiners WHERE device_id = ? AND expires > ?", deviceId, Date.now())
        .toArray().length > 0
    );
  }

  #devices(): Device[] {
    if (!this.#registered) return [];
    return this.#sql
      .exec<Device>("SELECT device_id AS deviceId, label FROM devices ORDER BY rowid")
      .toArray();
  }

  async #addDevice(request: Request, account: string): Promise<Response> {
    const device = await parseDevice(request);
    // The admin token must not double as a device token, which clients send through the relay.
    if (!device || device.deviceId === account) return failure(400, "invalid_device");
    this.#register();
    if (!this.#hasDevice(device.deviceId) && this.#devices().length >= MAX_DEVICES) {
      return failure(409, "device_limit");
    }
    this.#sql.exec(
      "INSERT INTO devices (device_id, label) VALUES (?, ?) ON CONFLICT (device_id) DO UPDATE SET label = excluded.label",
      device.deviceId,
      device.label,
    );
    return json(device);
  }

  #revokeDevice(deviceId: string): Response {
    if (this.#registered) this.#sql.exec("DELETE FROM devices WHERE device_id = ?", deviceId);
    if (this.#admitted) this.#sql.exec("DELETE FROM joiners WHERE device_id = ?", deviceId);
    for (const { ws } of this.#live("host")) {
      send(ws, JSON.stringify({ stream: "revoke", deviceId, data: null }));
    }
    for (const client of this.#live("client")) {
      if (client.info.deviceId === deviceId) {
        this.#endClient(client, CLOSE.unauthorized, "device revoked");
      }
    }
    return empty(204);
  }

  #storedMachines(): Machine[] {
    if (!this.#registered) return [];
    return this.#sql
      .exec<Machine>(
        "SELECT environment_id AS environmentId, label, kind, public_key AS publicKey FROM machines ORDER BY rowid",
      )
      .toArray();
  }

  #machines(): (Machine & { online: boolean })[] {
    const online = new Set(this.#live("host").map(({ info }) => info.environmentId));
    return this.#storedMachines().map((machine) => ({
      ...machine,
      online: online.has(machine.environmentId),
    }));
  }

  #removeMachine(environmentId: string): Response {
    if (this.#registered) {
      this.#sql.exec("DELETE FROM machines WHERE environment_id = ?", environmentId);
    }
    for (const host of this.#live("host", `host:${environmentId}`)) {
      this.#endHost(host, CLOSE.removed, "machine removed");
    }
    return empty(204);
  }

  /** Save a machine under its public key, or say why not. */
  #pin({ environmentId, label, kind, publicKey }: Machine): Response | null {
    const stored = this.#storedMachines();
    const pinned = stored.find((entry) => entry.environmentId === environmentId);
    if (pinned && pinned.publicKey !== publicKey) return failure(409, "public_key_mismatch");
    if (!pinned && stored.length >= MAX_MACHINES) return failure(409, "machine_limit");
    if (!pinned || pinned.label !== label || pinned.kind !== kind) {
      this.#sql.exec(
        "INSERT INTO machines (environment_id, label, kind, public_key) VALUES (?, ?, ?, ?) ON CONFLICT (environment_id) DO UPDATE SET label = excluded.label, kind = excluded.kind",
        environmentId,
        label,
        kind,
        publicKey,
      );
    }
    return null;
  }

  /** Accept a machine's daemon. The newest connection wins because the old one may be half-open. */
  #host(request: Request): Response {
    const machine = parseMachine(request.headers.get("X-KC-Machine"));
    if (!machine) return failure(400, "invalid_machine");
    const { environmentId } = machine;
    this.#register();
    const refused = this.#pin(machine);
    if (refused) return refused;
    for (const host of this.#live("host", `host:${environmentId}`)) {
      this.#endHost(host, CLOSE.replaced, "replaced by a newer connection");
    }
    return this.#accept(["host", `host:${environmentId}`], {
      role: "host",
      environmentId,
      hostId: crypto.randomUUID(),
    });
  }

  /** Accept an unauthenticated client. It has a short deadline to present a device token. */
  async #join(environmentId: string): Promise<Response> {
    // An account without tables has no devices that could ever authenticate.
    if (!this.#registered) return failure(404, "not_found");
    // Alarms outlive hibernation. An existing alarm is always due before this new deadline.
    if ((await this.#state.storage.getAlarm()) === null) {
      await this.#state.storage.setAlarm(Date.now() + JOIN_TIMEOUT_MS);
    }
    // Real clients authenticate at once, so under a flood the oldest socket is the best to drop.
    for (const { ws } of excess(this.#live("pending"), MAX_PENDING - 1)) {
      end(ws, CLOSE.evicted, "too many pending connections");
    }
    const stream = randomStreamId();
    return this.#accept(["client", `stream:${stream}`], {
      role: "pending",
      environmentId,
      stream,
      since: Date.now(),
      checking: false,
    });
  }

  #accept(tags: string[], info: Attachment): Response {
    const { 0: peer, 1: ws } = new WebSocketPair();
    this.#state.acceptWebSocket(ws, tags);
    attach(ws, info);
    return new Response(null, { status: 101, webSocket: peer });
  }

  /** Open sockets with a role. Cloudflare can still list sockets that have disconnected. */
  #live<R extends Role>(role: R, tag: string = role === "host" ? "host" : "client"): Live<R>[] {
    return this.#state.getWebSockets(tag).flatMap((ws) => {
      const info = attachment(ws);
      return ws.readyState === OPEN && info.role === role ? [{ ws, info: info as Roles[R] }] : [];
    });
  }

  #hostOf(environmentId: string): Live<"host"> | undefined {
    return this.#live("host", `host:${environmentId}`)[0];
  }

  /** Close a host and every stream it was serving. */
  #endHost({ ws, info }: Live<"host">, code: number, reason: string): void {
    for (const call of this.#calls.values())
      if (call.hostId === info.hostId) call.finish(failure(503, "machine_offline"));
    end(ws, code, reason);
    for (const client of this.#live("client")) {
      if (client.info.hostId === info.hostId) end(client.ws, CLOSE.offline, "machine offline");
    }
  }

  /** Close a client and tell its host that the stream is gone. */
  #endClient({ ws, info }: Live<"client">, code: number, reason: string): void {
    end(ws, code, reason);
    const host = this.#hostOf(info.environmentId);
    if (host?.info.hostId !== info.hostId) return;
    const { stream, deviceId } = info;
    if (!send(host.ws, JSON.stringify({ stream, deviceId, data: null }))) {
      this.#endHost(host, CLOSE.offline, "send failed");
    }
  }

  /** End any socket the way its role requires. */
  #endAny(ws: WebSocket, info: Attachment, code: number, reason: string): void {
    if (info.role === "host") this.#endHost({ ws, info }, code, reason);
    else if (info.role === "client") this.#endClient({ ws, info }, code, reason);
    else if (info.role === "pending") end(ws, code, reason);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const info = attachment(ws);
    if (info.role === "closed") return;
    if (typeof message !== "string") {
      this.#endAny(ws, info, CLOSE.binary, "text frames only");
    } else if (!frameFits(message)) {
      this.#endAny(ws, info, CLOSE.tooBig, "frame too large");
    } else if (info.role === "pending") {
      await this.#authenticate(ws, info, message);
    } else if (info.role === "client") {
      this.#fromClient({ ws, info }, message);
    } else {
      this.#fromHost({ ws, info }, message);
    }
  }

  async #authenticate(ws: WebSocket, info: PendingSocket, message: string): Promise<void> {
    if (info.checking) {
      end(ws, CLOSE.protocol, "wait for ready");
      return;
    }
    // Hashing yields to other events, so a second frame must see that the token is being checked.
    attach(ws, { ...info, checking: true });
    const deviceId = await tokenId(parseJoin(message));
    // The socket may have closed, timed out or been evicted meanwhile.
    if (attachment(ws).role !== "pending") return;
    if (!deviceId || !(this.#hasDevice(deviceId) || this.#isJoining(deviceId))) {
      end(ws, CLOSE.unauthorized, "unauthorized");
      return;
    }
    const { environmentId, stream } = info;
    const host = this.#hostOf(environmentId);
    if (!host) {
      end(ws, CLOSE.offline, "machine offline");
      return;
    }
    attach(ws, {
      role: "client",
      environmentId,
      stream,
      since: Date.now(),
      deviceId,
      hostId: host.info.hostId,
    });
    // Clients that vanished without a close frame linger, so the oldest streams make way.
    const others = this.#live("client").filter(
      ({ ws: other, info: { deviceId: owner, environmentId: target } }) =>
        owner === deviceId && target === environmentId && other !== ws,
    );
    for (const client of excess(others, MAX_STREAMS - 1)) {
      this.#endClient(client, CLOSE.evicted, "too many connections");
    }
    if (!send(ws, "ready")) end(ws, CLOSE.done, "");
  }

  #fromClient(client: Live<"client">, data: string): void {
    const { environmentId, hostId, stream, deviceId } = client.info;
    const frame = JSON.stringify({ stream, deviceId, data });
    // JSON escaping and the envelope can push a frame that arrived within the cap over it.
    if (!frameFits(frame)) {
      this.#endClient(client, CLOSE.tooBig, "frame too large");
      return;
    }
    const host = this.#hostOf(environmentId);
    if (host?.info.hostId !== hostId) end(client.ws, CLOSE.offline, "machine offline");
    else if (!send(host.ws, frame)) this.#endHost(host, CLOSE.offline, "send failed");
  }

  #fromHost(host: Live<"host">, message: string): void {
    const frame = parseHostFrame(message);
    if (!frame) {
      this.#endHost(host, CLOSE.protocol, "invalid frame");
      return;
    }
    if (frame.stream.startsWith("mcp:")) {
      const call = this.#calls.get(frame.stream);
      if (call?.hostId !== host.info.hostId) return;
      try {
        const { status, body } = JSON.parse(frame.data ?? "");
        if (status === 200 && body?.jsonrpc === "2.0") return call.finish(json(body));
        if (status === 202) return call.finish(empty(202));
        if ([400, 403, 413].includes(status)) return call.finish(failure(status, "request_denied"));
      } catch {
        /* Reject malformed replies without reflecting their contents. */
      }
      return call.finish(failure(502, "invalid_reply"));
    }
    const client = this.#live("client", `stream:${frame.stream}`)[0];
    // The stream may have just closed, or it belongs to another host. Neither gets a reply.
    if (client?.info.hostId !== host.info.hostId) return;
    if (frame.data === null) end(client.ws, CLOSE.done, "closed by host");
    else if (!send(client.ws, frame.data)) this.#endClient(client, CLOSE.done, "");
  }

  webSocketClose(ws: WebSocket): void {
    this.#endAny(ws, attachment(ws), CLOSE.done, "");
  }

  webSocketError(ws: WebSocket): void {
    this.#endAny(ws, attachment(ws), CLOSE.done, "");
  }

  /** Close clients that never authenticated. */
  async alarm(): Promise<void> {
    const now = Date.now();
    let next = Infinity;
    for (const { ws, info } of this.#live("pending")) {
      const deadline = info.since + JOIN_TIMEOUT_MS;
      if (deadline <= now) end(ws, CLOSE.timeout, "authentication timeout");
      else next = Math.min(next, deadline);
    }
    if (next !== Infinity) await this.#state.storage.setAlarm(next);
  }
}
