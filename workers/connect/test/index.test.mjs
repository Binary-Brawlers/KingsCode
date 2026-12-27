// Exercise the public wire contract and relay isolation through the Worker entry point.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deployment, environmentId, newPublicKey, newToken, sha256 } from "./fixtures.mjs";

const MiB = 1024 * 1024;
const frames = (ws) => ws.sent.map((frame) => JSON.parse(frame));

describe("registry", () => {
  it("lets only the admin manage devices", async (t) => {
    const relay = deployment(t);
    const { token, deviceId, label } = await relay.addDevice();
    const list = await relay.call("devices");
    assert.deepEqual(await list.json(), { devices: [{ deviceId, label }] });

    for (const bad of [null, token, newToken(), relay.adminToken.toUpperCase()]) {
      assert.equal((await relay.call("devices", { token: bad })).status, 401);
      const revoke = await relay.call(`devices/${deviceId}`, { method: "DELETE", token: bad });
      assert.equal(revoke.status, 401);
      assert.equal((await relay.host({}, { token: bad })).response.status, 401);
    }
    // A caller cannot supply the identity the Worker passes to the object.
    const forged = { "X-KC-Principal": relay.account };
    assert.equal(
      (await relay.call("machines", { token: newToken(), headers: forged })).status,
      401,
    );
  });

  it("rejects malformed devices and the admin token as a device", async (t) => {
    const relay = deployment(t);
    const deviceId = sha256(newToken());
    for (const body of [
      { deviceId: "abc", label: "Phone" },
      { deviceId, label: "" },
      { deviceId, label: "x".repeat(129) },
      { deviceId, label: "Phone", padding: "x".repeat(5000) },
      { deviceId: relay.account, label: "Phone" },
    ]) {
      assert.equal((await relay.call("devices", { method: "POST", body })).status, 400);
    }
  });

  it("lists machines for admins and devices, and pins the public key", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const publicKey = "A".repeat(43);
    const machine = { environmentId, label: "Büro", kind: "desktop", publicKey };
    const { ws } = await relay.host(machine);
    for (const token of [relay.adminToken, device.token]) {
      const response = await relay.call("machines", { token });
      assert.deepEqual(await response.json(), { machines: [{ ...machine, online: true }] });
    }
    assert.equal((await relay.host({ publicKey: "B".repeat(42) + "A" })).response.status, 409);
    assert.equal(ws.closed, null);

    relay.disconnect(ws);
    const { machines } = await (await relay.call("machines")).json();
    assert.equal(machines[0].online, false);

    const path = `machines/${environmentId}`;
    assert.equal((await relay.call(path, { method: "DELETE", token: device.token })).status, 401);
    assert.equal((await relay.call(path, { method: "DELETE" })).status, 204);
    assert.equal((await relay.host({ publicKey: newPublicKey() })).response.status, 101);
  });

  it("rejects malformed machine headers", async (t) => {
    const relay = deployment(t);
    for (const bad of [
      { environmentId: "../x" },
      { publicKey: "A".repeat(42) },
      { publicKey: "A".repeat(42) + "B" },
      { label: "a\nb" },
      { kind: 1 },
    ]) {
      assert.equal((await relay.host(bad)).response.status, 400);
    }
  });

  it("refuses unlisted accounts, queries and plain HTTP without waking an object", async (t) => {
    const relay = deployment(t, { ALLOWED_ACCOUNTS: "f".repeat(64) });
    assert.equal((await relay.call("devices")).status, 404);
    for (const missing of [undefined, "", " , "]) {
      relay.env.ALLOWED_ACCOUNTS = missing;
      assert.equal((await relay.call("devices")).status, 404);
    }
    relay.env.ALLOWED_ACCOUNTS = `${"f".repeat(64)}, ${relay.account}`;
    assert.equal((await relay.call("machines?token=x")).status, 404);
    assert.equal((await relay.call("host")).status, 426);
    assert.equal((await relay.call("devices", { method: "PUT" })).status, 405);
    assert.equal(relay.accounts.size, 0);
    assert.equal((await relay.call("devices")).status, 200);
    relay.env.ALLOWED_ACCOUNTS = "*";
    assert.equal((await relay.call("devices")).status, 200);
  });

  it("creates no tables for an unregistered account", async (t) => {
    const relay = deployment(t);
    assert.equal((await relay.join()).response.status, 404);
    assert.equal((await relay.call("machines", { token: newToken() })).status, 401);
    const tables = relay.entry().db.prepare("SELECT name FROM sqlite_master").all();
    assert.equal(tables.length, 0);
    assert.equal(relay.entry().alarm, null);
  });
});

describe("relay", () => {
  it("relays opaque frames both ways across hibernation", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const { ws: host } = await relay.host();
    const client = await relay.client(device);
    assert.deepEqual(client.sent, ["ready"]);
    assert.deepEqual(host.sent, []);

    relay.hibernate();
    await relay.message(client, 'opaque "é"');
    const [{ stream, ...rest }] = frames(host);
    assert.match(stream, /^[0-9a-f]{32}$/);
    assert.deepEqual(rest, { deviceId: device.deviceId, data: 'opaque "é"' });

    relay.hibernate();
    await relay.message(host, JSON.stringify({ stream, data: "reply" }));
    assert.deepEqual(client.sent, ["ready", "reply"]);

    await relay.message(host, JSON.stringify({ stream, data: null }));
    assert.equal(client.closed.code, 1000);
    relay.disconnect(client);
    assert.equal(host.sent.length, 1);
  });

  it("tells the host once when a client closes", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const { ws: host } = await relay.host();
    const client = await relay.client(device);
    relay.disconnect(client);
    relay.disconnect(client);
    assert.equal(host.sent.length, 1);
    assert.equal(frames(host)[0].data, null);
  });

  it("isolates streams between hosts and clients", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const { ws: hostA } = await relay.host();
    const { ws: hostB } = await relay.host({ environmentId: "other", publicKey: newPublicKey() });
    const first = await relay.client(device);
    const second = await relay.client(device);
    await relay.message(first, "a");
    await relay.message(second, "b");
    const [a, b] = frames(hostA);
    assert.notEqual(a.stream, b.stream);
    assert.deepEqual(hostB.sent, []);

    await relay.message(hostB, JSON.stringify({ stream: a.stream, data: "stolen" }));
    await relay.message(hostB, JSON.stringify({ stream: a.stream, data: null }));
    assert.deepEqual(first.sent, ["ready"]);
    assert.equal(first.closed, null);
    assert.equal(hostB.closed, null);

    await relay.message(hostA, JSON.stringify({ stream: b.stream, data: "for b" }));
    assert.deepEqual(first.sent, ["ready"]);
    assert.deepEqual(second.sent, ["ready", "for b"]);
  });

  it("replaces a stale host and drops its streams", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const { ws: stale } = await relay.host();
    const client = await relay.client(device);
    const { ws: fresh } = await relay.host();
    assert.equal(stale.closed.code, 4409);
    assert.equal(client.closed.code, 4404);
    // Late events from the old sockets must not disturb the new host.
    relay.disconnect(stale);
    relay.disconnect(client);
    assert.equal(fresh.closed, null);
    assert.deepEqual(fresh.sent, []);
    assert.deepEqual((await relay.client(device)).sent, ["ready"]);
  });

  it("closes a revoked device's sockets and refuses it afterwards", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const other = await relay.addDevice("Tablet");
    const { ws: host } = await relay.host();
    const client = await relay.client(device);
    const kept = await relay.client(other);
    await relay.call(`devices/${device.deviceId}`, { method: "DELETE" });
    assert.equal(client.closed.code, 4401);
    assert.equal(kept.closed, null);
    assert.deepEqual(
      frames(host).map(({ stream, deviceId, data }) => [stream === "revoke", deviceId, data]),
      [
        [true, device.deviceId, null],
        [false, device.deviceId, null],
      ],
    );
    assert.equal((await relay.client(device)).closed.code, 4401);
    assert.equal((await relay.call("machines", { token: device.token })).status, 401);
  });

  it("closes the host and its clients when the machine is removed", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const { ws: host } = await relay.host();
    const client = await relay.client(device);
    await relay.call(`machines/${environmentId}`, { method: "DELETE" });
    assert.equal(host.closed.code, 4410);
    assert.equal(client.closed.code, 4404);
  });
});

describe("abuse bounds", () => {
  it("rejects bad tokens, offline machines and frames sent before ready", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    assert.equal((await relay.client(device)).closed.code, 4404);
    const { ws: host } = await relay.host();
    for (const frame of ["{}", "nope", "null", JSON.stringify({ token: newToken() })]) {
      const { ws } = await relay.join();
      await relay.message(ws, frame);
      assert.equal(ws.closed.code, 4401);
    }
    const { ws } = await relay.join();
    await Promise.all([
      relay.message(ws, JSON.stringify({ token: device.token })),
      relay.message(ws, "early"),
    ]);
    assert.equal(ws.closed.code, 1008);
    assert.deepEqual(ws.sent, []);
    assert.deepEqual(host.sent, []);
  });

  it("times out only clients that have not authenticated", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const relay = deployment(t);
    const device = await relay.addDevice();
    await relay.host();
    const ready = await relay.client(device);
    const { ws: early } = await relay.join();
    t.mock.timers.setTime(1_005_000);
    const { ws: late } = await relay.join();
    const entry = relay.entry();
    assert.equal(entry.alarm, 1_010_000);

    t.mock.timers.setTime(1_010_000);
    relay.hibernate();
    entry.alarm = null;
    await entry.object.alarm();
    assert.equal(early.closed.code, 4408);
    assert.equal(late.closed, null);
    assert.equal(ready.closed, null);
    assert.equal(entry.alarm, 1_015_000);
  });

  it("evicts the oldest pending sockets and the oldest streams of one device", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const relay = deployment(t);
    const device = await relay.addDevice();
    const other = await relay.addDevice("Tablet");
    const { ws: host } = await relay.host();

    const pending = [];
    for (let i = 0; i < 257; i++) {
      t.mock.timers.tick(1);
      pending.push((await relay.join()).ws);
    }
    assert.equal(pending[0].closed.code, 4429);
    assert.equal(pending.filter((ws) => ws.closed).length, 1);

    const kept = await relay.client(other);
    const streams = [];
    for (let i = 0; i < 129; i++) {
      t.mock.timers.tick(1);
      streams.push(await relay.client(device));
    }
    assert.equal(streams[0].closed.code, 4429);
    assert.equal(streams.filter((ws) => ws.closed).length, 1);
    assert.equal(kept.closed, null);
    assert.equal(frames(host).at(-1).data, null);
  });

  it("caps frames by UTF-8 size in both directions", async (t) => {
    const relay = deployment(t);
    const device = await relay.addDevice();
    const { ws: host } = await relay.host();
    const fits = await relay.client(device);
    await relay.message(fits, "x".repeat(MiB - 200));
    assert.equal(host.sent.length, 1);

    // Too large as sent, too large in UTF-8, and too large once wrapped for the host.
    for (const frame of ["x".repeat(MiB + 1), "é".repeat(MiB / 2 + 1), "x".repeat(MiB)]) {
      const client = await relay.client(device);
      await relay.message(client, frame);
      assert.equal(client.closed.code, 1009);
      assert.equal(frames(host).at(-1).data, null);
    }
    const binary = await relay.client(device);
    await relay.message(binary, new ArrayBuffer(1));
    assert.equal(binary.closed.code, 1003);

    await relay.message(host, "x".repeat(MiB + 1));
    assert.equal(host.closed.code, 1009);
    assert.equal(fits.closed.code, 4404);
  });

  it("closes a host that breaks the protocol", async (t) => {
    const relay = deployment(t);
    for (const frame of [
      "ping",
      "[]",
      '{"stream":"x","data":"y"}',
      `{"stream":"${"a".repeat(32)}"}`,
    ]) {
      const { ws } = await relay.host();
      await relay.message(ws, frame);
      assert.equal(ws.closed.code, 1008);
    }
  });
});

describe("remote MCP", () => {
  it("pairs once, requires PKCE and sends authenticated calls only to the selected host", async (t) => {
    // The OAuth library uses this base class only for WorkerEntrypoint handlers.
    // Run its actual exported-handler implementation against a local KV.
    const { registerHooks } = await import("node:module");
    const hooks = registerHooks({
      resolve(name, context, next) {
        return name === "cloudflare:workers"
          ? { url: "data:text/javascript,export class WorkerEntrypoint {}", shortCircuit: true }
          : next(name, context);
      },
    });
    const { default: gateway } = await import("../src/gateway.ts");
    hooks.deregister();
    const { createHash } = await import("node:crypto");
    const records = new Map();
    const origin = "https://connect.example.org";
    const relay = deployment(t, {
      MCP_ORIGIN: origin,
      OAUTH_KV: {
        async get(key, options) {
          const value = records.get(key) ?? null;
          return options === "json" || options?.type === "json" ? JSON.parse(value) : value;
        },
        async put(key, value) {
          records.set(key, value);
        },
        async delete(key) {
          records.delete(key);
        },
        async list({ prefix }) {
          return {
            keys: Array.from(records.keys())
              .filter((k) => k.startsWith(prefix))
              .map((name) => ({ name })),
            list_complete: true,
          };
        },
      },
    });
    const { ws } = await relay.host();
    const other = await relay.host({ environmentId: "another" });
    const secret = newToken();
    const invite = { method: "POST", body: { environmentId, digest: sha256(secret) } };
    assert.equal((await relay.call("mcp", { ...invite, token: newToken() })).status, 401);
    for (const body of ["{", "null", { environmentId, digest: "short" }])
      assert.equal((await relay.call("mcp", { method: "POST", body })).status, 400);
    assert.equal((await relay.call("mcp", invite)).status, 204);
    const call = (path, options = {}) =>
      gateway.fetch(new Request(origin + path, options), relay.env, { waitUntil() {} });
    const catalog = await (await call("/.well-known/ai-catalog.json")).json();
    const card = await (await call(new URL(catalog.entries[0].url).pathname)).json();
    assert.deepEqual(card.remotes, [{ type: "streamable-http", url: origin + "/mcp" }]);
    assert.ok(!JSON.stringify(card).includes(relay.account));
    assert.equal((await call("/.well-known/oauth-protected-resource/mcp")).status, 200);
    assert.equal((await call("/invoke")).status, 404);
    assert.equal((await call("/mcp", { method: "POST" })).status, 401);
    const redirect_uri = "https://client.example.org/callback";
    const registration = await call("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Example",
        redirect_uris: [redirect_uri],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(registration.status, 201);
    const { client_id } = await registration.json();
    const code_verifier = newToken();
    const query = new URLSearchParams({
      client_id,
      redirect_uri,
      state: "opaque",
      response_type: "code",
      resource: origin + "/mcp",
    });
    assert.equal((await call("/authorize?" + query)).status, 400);
    query.set("code_challenge_method", "S256");
    query.set("code_challenge", createHash("sha256").update(code_verifier).digest("base64url"));
    async function approve() {
      const form = await call("/authorize?" + query);
      const html = await form.text();
      assert.match(html, /client.example.org/);
      const handle = /name="handle" value="([^"]+)"/.exec(html)[1];
      const cookie = form.headers.get("set-cookie").split(";")[0];
      const payload = {
        method: "POST",
        headers: { Cookie: cookie, Origin: origin },
        body: new URLSearchParams({ handle, code: relay.account + "." + secret }),
      };
      return call("/authorize", payload);
    }
    const redirect = await approve();
    assert.equal(redirect.status, 303);
    assert.equal((await approve()).status, 403);
    const code = new URL(redirect.headers.get("location")).searchParams.get("code");
    const token = await call("/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id,
        code,
        redirect_uri,
        code_verifier,
        grant_type: "authorization_code",
      }),
    });
    assert.equal(token.status, 200);
    const { access_token } = await token.json();
    const message = { jsonrpc: "2.0", method: "tools/list", id: 1 };
    const invoke = () =>
      call("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + access_token },
        body: JSON.stringify(message),
      });
    const pending = invoke();
    for (let i = 0; i < 100 && !ws.sent.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(ws.sent.length, 1);
    assert.equal(other.ws.sent.length, 0);
    const frame = JSON.parse(ws.sent[0]);
    assert.equal(frame.deviceId, secret);
    assert.deepEqual(JSON.parse(frame.data), message);
    const body = { jsonrpc: "2.0", id: 1, result: { tools: [] } };
    const reply = JSON.stringify({
      stream: frame.stream,
      data: JSON.stringify({ status: 200, body }),
    });
    await relay.message(other.ws, JSON.stringify({ stream: frame.stream, data: "wrong host" }));
    await relay.message(ws, reply);
    assert.deepEqual(await (await pending).json(), body);
    relay.disconnect(ws);
    assert.equal((await invoke()).status, 503);
    // The model gets a tool result it can explain instead of an HTTP error.
    message.method = "tools/call";
    const offline = await invoke();
    assert.equal(offline.status, 200);
    const { id, result } = await offline.json();
    assert.equal(id, 1);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /offline/);
    const keys = [];
    const refuse = { limit: async ({ key }) => (keys.push(key), { success: false }) };
    relay.env.CALL_LIMIT = refuse;
    relay.env.REGISTER_LIMIT = refuse;
    assert.equal((await invoke()).status, 429);
    assert.equal((await call("/register", { method: "POST" })).status, 429);
    assert.deepEqual(keys, [relay.account, ""]);
  });
});
