// Joining an account by signing in to KingsCode Cloud.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import worker, { ConnectAccount } from "../src/index.ts";
import { deployment, environmentId, newPublicKey, newToken, sha256 } from "./fixtures.mjs";

const CLOUD = "https://cloud.example.org";

function machineHeader(machine = {}) {
  const value = { environmentId, label: "Laptop", kind: "desktop", publicKey: newPublicKey() };
  return Buffer.from(JSON.stringify({ ...value, ...machine })).toString("base64url");
}

/** A relay that accepts Cloud users, with a Cloud whose tickets work once. */
function cloudRelay(t, vars = {}) {
  const relay = deployment(t, { ALLOWED_ACCOUNTS: "", CLOUD_ORIGIN: CLOUD, ...vars });
  const tickets = new Map();
  /** What Cloud answers about a user: active unless set, or a Response for a failure. */
  const status = new Map();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(String(url));
    if (String(url) === CLOUD + "/v1/connect/status") {
      const active = status.get(JSON.parse(init.body).subject) ?? true;
      return active instanceof Response ? active : Response.json({ active });
    }
    assert.equal(String(url), CLOUD + "/v1/connect/redeem");
    const { token } = JSON.parse(init.body);
    const subject = tickets.get(token);
    tickets.delete(token);
    return subject
      ? Response.json({ subject })
      : Response.json({ error: { code: "unauthorized" } }, { status: 401 });
  });
  const ticket = (subject) => {
    const token = "kcct_" + newToken();
    tickets.set(token, subject);
    return token;
  };
  const post = (token, body, init = {}) =>
    worker.fetch(
      new Request("https://connect.example.org/v1/cloud/join", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      }),
      relay.env,
    );
  async function join(subject, { admin, machine, ...rest } = {}) {
    const token = newToken();
    const response = await post(ticket(subject), {
      deviceId: sha256(token),
      label: "Phone",
      ...(admin && { admin, machine: machine ?? machineHeader() }),
      ...rest,
    });
    return { token, status: response.status, body: await response.json() };
  }
  const machines = (account, token) => relay.call("machines", { account, token });
  const check = (subject) => relay.env.CLOUD_ACCOUNTS.getByName(subject).alarm();
  return { relay, requests, status, check, ticket, post, join, machines };
}

describe("Cloud sign-in", () => {
  test("the first computer creates the account and later devices only ask to join it", async (t) => {
    const { relay, join, machines } = cloudRelay(t);
    const admin = newToken();
    const account = sha256(admin);
    assert.deepEqual(await join("ada").then(({ status, body }) => [status, body]), [
      404,
      { error: "no_account" },
    ]);

    const first = await join("ada", { admin });
    assert.deepEqual(first.body, { account, claimed: true, machines: [] });
    assert.equal((await machines(account, admin)).status, 200);

    const phone = await join("ada");
    assert.equal(phone.body.account, account);
    assert.equal(phone.body.claimed, false);
    assert.deepEqual(
      phone.body.machines.map(({ label, online }) => [label, online]),
      [["Laptop", false]],
    );
    // A second computer's own account is ignored, so it has to ask too.
    const second = await join("ada", { admin: newToken() });
    assert.equal(second.body.account, account);
    // Waiting devices are not on the account and cannot read it.
    const devices = await relay.call("devices", { account, token: admin });
    assert.deepEqual(await devices.json(), { devices: [] });
    assert.equal((await machines(account, phone.token)).status, 401);

    const other = await join("grace", { admin: newToken() });
    assert.notEqual(other.body.account, account);
    assert.equal((await machines(account, other.token)).status, 401);
  });

  test("a waiting device can reach a computer until it is accepted or time runs out", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const { relay, join } = cloudRelay(t);
    const admin = newToken();
    const account = sha256(admin);
    const publicKey = newPublicKey();
    await join("ada", { admin, machine: machineHeader({ publicKey }) });
    const header = machineHeader({ publicKey });
    const hosted = await relay.call("host", {
      account,
      token: admin,
      headers: { Upgrade: "websocket", "X-KC-Machine": header },
    });
    assert.equal(hosted.status, 101);
    const object = relay.entry(account);
    const sockets = () => object.sockets.at(-1).ws;
    const connect = async (token) => {
      await relay.call(`join/${environmentId}`, {
        account,
        token: null,
        headers: { Upgrade: "websocket" },
      });
      const ws = sockets();
      await object.object.webSocketMessage(ws, JSON.stringify({ token }));
      return ws;
    };
    const { token } = await join("ada");
    assert.deepEqual((await connect(token)).sent, ["ready"]);
    t.mock.timers.tick(15 * 60_000);
    assert.equal((await connect(token)).closed.code, 4401);

    // The accepting computer adds it for good through the ordinary device list.
    const body = { deviceId: sha256(token), label: "Phone" };
    assert.equal(
      (await relay.call("devices", { account, token: admin, method: "POST", body })).status,
      200,
    );
    assert.deepEqual((await connect(token)).sent, ["ready"]);
  });

  test("an account without computers, or one given up on purpose, starts afresh", async (t) => {
    const { relay, join, machines } = cloudRelay(t);
    const [lost, next, last] = [newToken(), newToken(), newToken()];
    await join("ada", { admin: lost });
    const phone = await join("ada");
    assert.equal((await join("ada", { admin: next })).body.claimed, false);

    const replaced = await join("ada", { admin: next, replace: true });
    assert.deepEqual(replaced.body, { account: sha256(next), claimed: true, machines: [] });
    // Everything that used the old account is locked out, including its administrator.
    assert.equal((await machines(sha256(lost), lost)).status, 404);
    assert.equal((await machines(sha256(lost), phone.token)).status, 404);
    // Only its own computers learn why, so that they can end their devices' direct sessions.
    const directory = (token) => relay.call("devices", { account: sha256(lost), token });
    assert.equal((await directory(lost)).status, 410);
    assert.equal((await directory(phone.token)).status, 401);

    const path = `machines/${environmentId}`;
    await relay.call(path, { account: sha256(next), token: next, method: "DELETE" });
    assert.equal((await join("ada", { admin: last })).body.account, sha256(last));
  });

  test("a failed replacement keeps the old account until it can be retired", async (t) => {
    t.mock.method(console, "warn", () => {});
    const { relay, join, machines } = cloudRelay(t);
    const [old, next] = [newToken(), newToken()];
    await join("ada", { admin: old });
    const { object } = relay.entry(sha256(old));
    const serve = object.fetch.bind(object);
    const outage = t.mock.method(object, "fetch", (request) =>
      new URL(request.url).pathname === "/retire"
        ? new Response(null, { status: 500 })
        : serve(request),
    );
    assert.equal((await join("ada", { admin: newToken(), replace: true })).status, 503);
    assert.equal((await join("ada")).body.account, sha256(old));

    outage.mock.restore();
    assert.equal((await join("ada", { admin: next, replace: true })).body.claimed, true);
    assert.equal((await machines(sha256(old), old)).status, 404);
    assert.equal((await join("ada")).body.account, sha256(next));
  });

  test("replacing an account ends its devices' sessions on connected computers", async (t) => {
    const { relay, join } = cloudRelay(t);
    const admin = newToken();
    const account = sha256(admin);
    const machine = machineHeader();
    await join("ada", { admin, machine });
    await relay.call("host", {
      account,
      token: admin,
      headers: { Upgrade: "websocket", "X-KC-Machine": machine },
    });
    const { ws } = relay.entry(account).sockets.at(-1);
    const deviceId = sha256(newToken());
    const body = { deviceId, label: "Phone" };
    await relay.call("devices", { account, token: admin, method: "POST", body });

    await join("ada", { admin: newToken(), replace: true });
    assert.deepEqual(ws.sent.map(JSON.parse), [{ stream: "revoke", deviceId, data: null }]);
    assert.equal(ws.closed.code, 4410);
  });

  test("a suspended user is cut off until the suspension is lifted", async (t) => {
    const { relay, status, check, join, machines } = cloudRelay(t);
    const admin = newToken();
    const account = sha256(admin);
    const machine = machineHeader();
    await join("ada", { admin, machine });
    const phone = newToken();
    const body = { deviceId: sha256(phone), label: "Phone" };
    await relay.call("devices", { account, token: admin, method: "POST", body });
    const open = (action, token, headers) =>
      relay.call(action, { account, token, headers: { Upgrade: "websocket", ...headers } });
    const connect = async () => {
      assert.equal((await open("host", admin, { "X-KC-Machine": machine })).status, 101);
      const host = relay.entry(account).sockets.at(-1).ws;
      assert.equal((await open(`join/${environmentId}`, null)).status, 101);
      const client = relay.entry(account).sockets.at(-1).ws;
      await relay.entry(account).object.webSocketMessage(client, JSON.stringify({ token: phone }));
      assert.deepEqual(client.sent, ["ready"]);
      return [host, client];
    };
    const other = newToken();
    await join("grace", { admin: other });

    // Neither an active user nor an unclear answer changes anything.
    const sockets = await connect();
    for (const answer of [true, new Response("down", { status: 502 }), Response.json({})]) {
      status.set("ada", answer);
      await check("ada");
      assert.deepEqual(
        sockets.map(({ closed }) => closed),
        [null, null],
      );
    }

    status.set("ada", false);
    await check("ada");
    assert.deepEqual(
      sockets.map(({ closed }) => closed.code),
      [4403, 4403],
    );
    const refused = async () => {
      assert.equal((await open("host", admin, { "X-KC-Machine": machine })).status, 403);
      assert.equal((await open(`join/${environmentId}`, null)).status, 403);
      const listed = await machines(account, phone);
      assert.deepEqual([listed.status, await listed.json()], [403, { error: "account_suspended" }]);
    };
    await refused();
    // The block survives the object being unloaded.
    const entry = relay.entry(account);
    entry.object = new ConnectAccount(entry.state);
    await refused();
    status.set("ada", new Response("down", { status: 502 }));
    await check("ada");
    await refused();
    assert.equal((await machines(sha256(other), other)).status, 200);

    // Computers and devices come back without joining again.
    status.set("ada", true);
    await check("ada");
    await connect();

    // A ticket proves the suspension is over before the next check notices.
    status.set("ada", false);
    await check("ada");
    await refused();
    assert.equal((await join("ada")).body.account, account);
    await connect();
  });

  test("two computers signing in together share one account", async (t) => {
    const { join } = cloudRelay(t);
    const results = await Promise.all([
      join("ada", { admin: newToken() }),
      join("ada", { admin: newToken() }),
    ]);
    assert.deepEqual(results.map(({ body }) => body.claimed).sort(), [false, true]);
    assert.equal(results[0].body.account, results[1].body.account);
  });

  test("a computer that never heard its account was created can finish", async (t) => {
    const { relay, join, machines } = cloudRelay(t);
    const claim = { admin: newToken(), machine: machineHeader() };
    const account = sha256(claim.admin);
    await join("ada", claim);
    // As if that answer was lost. The same request again gets the same account.
    const again = await join("ada", claim);
    assert.deepEqual(again.body, { account, claimed: true, machines: [] });
    const listed = await machines(account, claim.admin);
    assert.equal((await listed.json()).machines.length, 1);
    // Anyone without that secret still has to ask, as does another computer's key.
    assert.equal((await join("ada", { admin: newToken() })).body.claimed, false);
    assert.equal((await join("ada", { admin: claim.admin })).status, 409);

    // The same holds when the lost answer was to replacing the account.
    const next = { admin: newToken(), machine: claim.machine };
    await join("ada", { ...next, replace: true });
    for (const replace of [false, true]) {
      const { body } = await join("ada", { ...next, replace });
      assert.deepEqual(body, { account: sha256(next.admin), claimed: true, machines: [] });
    }
    assert.equal((await relay.call("devices", { account, token: claim.admin })).status, 410);
  });

  test("tickets work once and bad requests do not use them up", async (t) => {
    const { requests, ticket, post } = cloudRelay(t);
    const deviceId = sha256(newToken());
    const valid = { deviceId, label: "Laptop", admin: newToken(), machine: machineHeader() };
    const token = ticket("ada");
    for (const body of [
      "",
      "[]",
      { ...valid, deviceId: "short" },
      { ...valid, label: "" },
      { ...valid, admin: "short" },
      { ...valid, machine: undefined },
      { ...valid, machine: "bad" },
      { deviceId, label: "Phone", replace: true },
      { ...valid, replace: "yes" },
    ]) {
      assert.equal((await post(token, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await post(null, valid)).status, 401);
    assert.equal((await post("a b", valid)).status, 401);
    assert.equal((await post(null, undefined, { method: "OPTIONS", body: undefined })).status, 204);
    assert.equal((await post(token, undefined, { method: "GET", body: undefined })).status, 405);
    assert.equal(requests.length, 0);
    assert.equal((await post(token, valid)).status, 200);
    assert.equal((await post(token, valid)).status, 401);
  });

  test("is off without a Cloud address and never opens unlisted accounts", async (t) => {
    const off = cloudRelay(t, { CLOUD_ORIGIN: "" });
    const claim = { deviceId: sha256(newToken()), label: "Laptop" };
    assert.equal((await off.post(off.ticket("ada"), claim)).status, 404);

    const { relay, machines } = cloudRelay(t);
    const stranger = newToken();
    assert.equal((await machines(sha256(stranger), stranger)).status, 404);
    const upgrade = await relay.call(`join/${environmentId}`, {
      account: sha256(stranger),
      token: null,
      headers: { Upgrade: "websocket", "X-KC-Admission": "listed" },
    });
    assert.equal(upgrade.status, 404);
  });

  test("reports a Cloud outage without blaming the sign-in", async (t) => {
    const { relay } = cloudRelay(t);
    t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 502 }));
    const response = await worker.fetch(
      new Request("https://connect.example.org/v1/cloud/join", {
        method: "POST",
        headers: { Authorization: "Bearer kcct_" + newToken() },
        body: JSON.stringify({ deviceId: sha256(newToken()), label: "Phone" }),
      }),
      relay.env,
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "cloud_unavailable" });
  });
});
