// In-memory stand-ins for the Workers runtime, plus helpers that drive the public Worker.

import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { CloudAccount, ConnectAccount } from "../src/index.ts";

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");
export const newToken = () => randomBytes(32).toString("hex");
export const newPublicKey = () => randomBytes(32).toString("base64url");
export const environmentId = "11111111-1111-4111-8111-111111111111";

class FakeSocket {
  readyState = 1;
  sent = [];
  closed = null;
  attachment = null;

  send(frame) {
    if (this.readyState !== 1) throw new Error("socket is closed");
    this.sent.push(frame);
  }
  close(code, reason) {
    this.readyState = 3;
    this.closed ??= { code, reason };
  }
  serializeAttachment(value) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return structuredClone(this.attachment);
  }
}

globalThis.WebSocketPair = class {
  0 = {};
  1 = new FakeSocket();
};

// Node's Response refuses status 101 and has no webSocket option.
const NodeResponse = globalThis.Response;
globalThis.Response = class extends NodeResponse {
  constructor(body, init) {
    super(body, init?.status === 101 ? {} : init);
    if (init?.status === 101) Object.defineProperty(this, "status", { value: 101 });
  }
};

/** A deployment with one admin token. Account objects are created on demand, as in production. */
export function deployment(t, vars = {}) {
  const adminToken = newToken();
  const account = sha256(adminToken);
  const accounts = new Map();

  function open(name) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const entry = { db, sockets: [], alarm: null };
    entry.state = {
      storage: {
        sql: {
          exec(query, ...bindings) {
            if (/^\s*CREATE/.test(query)) return db.exec(query);
            const rows = db.prepare(query).all(...bindings);
            return { toArray: () => rows.map((row) => ({ ...row })) };
          },
        },
        getAlarm: async () => entry.alarm,
        setAlarm: async (time) => {
          entry.alarm = time;
        },
      },
      acceptWebSocket: (ws, tags) => entry.sockets.push({ ws, tags }),
      // Closed sockets stay listed, which the runtime also permits.
      getWebSockets: (tag) =>
        entry.sockets.filter(({ tags }) => tags.includes(tag)).map(({ ws }) => ws),
    };
    entry.object = new ConnectAccount(entry.state);
    accounts.set(name, entry);
    return entry;
  }

  const entry = (name = account) => accounts.get(name) ?? open(name);
  const env = {
    ALLOWED_ACCOUNTS: account,
    CONNECT_ACCOUNTS: { getByName: (name) => ({ fetch: (r) => entry(name).object.fetch(r) }) },
    ...vars,
  };
  const users = new Map();
  env.CLOUD_ACCOUNTS ??= {
    getByName(name) {
      if (!users.has(name)) {
        const saved = new Map();
        const storage = {
          get: async (key) => saved.get(key),
          put: async (key, value) => void saved.set(key, value),
          getAlarm: async () => saved.get("alarm") ?? null,
          setAlarm: async (time) => void saved.set("alarm", time),
        };
        users.set(name, new CloudAccount({ storage }, env));
      }
      return users.get(name);
    },
  };

  function call(action, { method = "GET", token = adminToken, body, headers, ...rest } = {}) {
    const name = rest.account ?? account;
    return worker.fetch(
      new Request(`https://connect.example.org/v1/${name}/${action}`, {
        method,
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...headers },
        body: body && JSON.stringify(body),
      }),
      env,
    );
  }

  async function upgrade(action, options = {}) {
    const response = await call(action, {
      ...options,
      headers: { Upgrade: "websocket", ...options.headers },
    });
    return { response, ws: response.status === 101 ? entry().sockets.at(-1).ws : null };
  }

  return {
    account,
    adminToken,
    accounts,
    env,
    entry,
    call,
    upgrade,
    /** Rebuild the object from storage and attachments, as waking from hibernation does. */
    hibernate() {
      entry().object = new ConnectAccount(entry().state);
    },
    async addDevice(label = "Phone") {
      const token = newToken();
      const deviceId = sha256(token);
      await call("devices", { method: "POST", body: { deviceId, label } });
      return { token, deviceId, label };
    },
    host(machine = {}, options = {}) {
      const value = {
        environmentId,
        label: "Laptop",
        kind: "desktop",
        publicKey: "A".repeat(43),
        ...machine,
      };
      const header = Buffer.from(JSON.stringify(value)).toString("base64url");
      return upgrade("host", { headers: { "X-KC-Machine": header }, ...options });
    },
    join: (id = environmentId) => upgrade(`join/${id}`, { token: null }),
    message: (ws, frame) => entry().object.webSocketMessage(ws, frame),
    /** Report a disconnect that the peer started. */
    disconnect(ws) {
      ws.readyState = 3;
      entry().object.webSocketClose(ws);
    },
    async client(device, id = environmentId) {
      const { ws } = await this.join(id);
      await this.message(ws, JSON.stringify({ token: device.token }));
      return ws;
    },
  };
}
