// Opt-in loopback test. Uses the actual Worker handlers and SQL with socket
// adapters, two isolated daemon processes, and the production JS transport.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as tls from "node:tls";
import { WebSocketServer } from "ws";
import { clearConnect, syncConnect } from "../../packages/kingscode-client/src/connect.ts";
import { createConnectCloud } from "../../packages/kingscode-client/src/connectCloud.ts";
import { requestConnectKey } from "../../packages/kingscode-client/src/connectPairing.ts";
import { deployment, sha256 } from "./test/fixtures.mjs";
import worker from "./src/index.ts";

async function until(check) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const value = await check();
    if (value) return value;
    await sleep(250);
  }
  throw Error("Timed out waiting for Connect");
}

test("link once, add a future host, access both, then revoke", { timeout: 90000 }, async (t) => {
  const binary = resolve(process.env.KINGSCODE_TEST_BIN ?? "../../target/debug/kingscode");
  assert.ok(existsSync(binary), "Build the kingscode CLI first");
  const root = mkdtempSync(join(tmpdir(), "kc-connect-"));
  const children = [];
  const key = join(root, "key.pem");
  const cert = join(root, "cert.pem");
  const run = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
  run(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-subj",
    "/CN=Test",
  );
  run(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    key,
    "-out",
    "server.csr",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  );
  run(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-out",
    cert,
    "-copy_extensions",
    "copy",
  );
  const ca = join(root, "ca.pem");
  tls.setDefaultCACertificates([readFileSync(ca, "utf8")]);
  const env = { ...process.env, SSL_CERT_FILE: ca, HOME: root };
  const relay = deployment(t);
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
  const sockets = new WebSocketServer({ noServer: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "https://127.0.0.1:" + server.address().port;
  t.after(async () => {
    clearConnect();
    for (const ws of sockets.clients) ws.terminate();
    server.closeAllConnections();
    server.close();
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode) return;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }),
    );
    rmSync(root, { recursive: true, force: true });
  });
  server.on("request", async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await worker.fetch(
      new Request(origin + req.url, {
        headers: req.headers,
        method: req.method,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      }),
      relay.env,
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.on("upgrade", async (req, socket, head) => {
    const response = await worker.fetch(
      new Request(origin + req.url, { headers: req.headers }),
      relay.env,
    );
    assert.equal(response.status, 101);
    const entry = relay.entry(req.url.split("/")[2]);
    const { ws } = entry.sockets.at(-1);
    sockets.handleUpgrade(req, socket, head, (client) => {
      ws.send = (frame) => client.send(frame);
      const close = ws.close.bind(ws);
      ws.close = (code, reason) => {
        close(code, reason);
        client.close(code, reason);
      };
      client.on("message", (data) => void entry.object.webSocketMessage(ws, data.toString()));
      client.on("close", () => entry.object.webSocketClose(ws));
    });
  });
  const secret = randomBytes(32).toString("hex");
  relay.env.ALLOWED_ACCOUNTS = sha256(
    createHmac("sha256", secret).update("kc-admin-v1").digest("hex"),
  );
  async function enroll(label) {
    const dir = join(root, label);
    const child = spawn(binary, ["serve", "--port", "0", "--data-dir", dir, "--no-web"], {
      env,
      stdio: "ignore",
    });
    children.push(child);
    await until(() => existsSync(join(dir, "runtime.json")));
    const command = (...args) =>
      new Promise((accept, reject) => {
        const cli = execFile(binary, ["connect", ...args, "--data-dir", dir], { env }, (err, out) =>
          err ? reject(err) : accept(JSON.parse(out)),
        );
        cli.stdin.end(JSON.stringify({ origin, label, secret }));
      });
    await command("enable");
    return command;
  }
  const mac = await enroll("Mac");
  const { link } = await mac("invite", "Phone");
  const sync = () => syncConnect(link, randomBytes);
  const { deviceId } = (await mac("status")).devices[0];
  await until(async () => (await sync())[0]?.route === "pending");
  await mac("approve", deviceId);
  await until(async () => (await sync())[0]?.route === "relay");
  const linux = await enroll("Linux");
  await linux("approve", deviceId);
  const machines = await until(async () => {
    const result = await sync();
    return result.length === 2 && result.every((m) => m.route === "relay") && result;
  });
  const sessions = new Map();
  await Promise.all(
    machines.map(async (m) => {
      const health = await fetch(m.httpBaseUrl + "/api/health", {
        headers: { Authorization: "Bearer " + m.bearer },
      });
      assert.equal(health.status, 200);
      const forbidden = await fetch(m.httpBaseUrl + "/api/connect", {
        method: "POST",
        headers: { Authorization: "Bearer " + m.bearer, "Content-Type": "application/json" },
        body: '{"action":"status"}',
      });
      assert.equal(forbidden.status, 403);
      const rpc = new WebSocket(m.httpBaseUrl.replace("https:", "wss:") + "/ws");
      await new Promise((accept, reject) => {
        rpc.onopen = () => rpc.send(JSON.stringify({ type: "auth", token: m.bearer }));
        rpc.onclose = () => reject(Error("RPC closed before authentication"));
        rpc.onmessage = (e) => {
          rpc.onmessage = null;
          assert.equal(JSON.parse(e.data).type, "auth_ok");
          accept();
        };
      });
      sessions.set(m.label, rpc);
    }),
  );
  async function assertDirectRevocation(label) {
    const { httpUrl } = JSON.parse(readFileSync(join(root, label, "runtime.json"), "utf8"));
    const { bearer } = machines.find((m) => m.label === label);
    const response = await fetch(httpUrl + "/api/connect", {
      method: "POST",
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: '{"action":"status"}',
    });
    assert.equal(response.status, 401);
  }
  await linux("revoke", deviceId);
  await until(() => sessions.get("Linux").readyState === WebSocket.CLOSED);
  assert.equal(sessions.get("Mac").readyState, WebSocket.OPEN);
  await assertDirectRevocation("Linux");
  await until(async () => (await sync()).find((m) => m.label === "Linux")?.route === "pending");
  await mac("remove", deviceId);
  await until(() => sessions.get("Mac").readyState === WebSocket.CLOSED);
  await assertDirectRevocation("Mac");
  await assert.rejects(sync, /401/);
});

test(
  "sign in with Cloud, pair a second computer and phone with matching codes, and auto-grant across machines",
  { timeout: 120000 },
  async (t) => {
    const binary = resolve(process.env.KINGSCODE_TEST_BIN ?? "../../target/debug/kingscode");
    assert.ok(existsSync(binary), "Build the kingscode CLI first");
    const root = mkdtempSync(join(tmpdir(), "kc-connect-cloud-"));
    const children = [];
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const run = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
    run(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
      "-subj",
      "/CN=Test",
    );
    run(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      "server.csr",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    );
    run(
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-out",
      cert,
      "-copy_extensions",
      "copy",
    );
    const ca = join(root, "ca.pem");
    tls.setDefaultCACertificates([readFileSync(ca, "utf8")]);

    // Minimal fake KingsCode Cloud server supporting GitHub device flow, tickets, and logout.
    const sessions = new Map();
    const tickets = new Map();
    let logoutCount = 0;
    const cloudServer = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
    cloudServer.on("request", async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const auth = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
      if (req.url === "/v1/auth/github/device") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            request_id: "req-" + randomBytes(6).toString("hex"),
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 1,
            expires_in: 600,
          }),
        );
        return;
      }
      if (req.url === "/v1/auth/github/poll") {
        const token = "kcs_" + randomBytes(24).toString("hex");
        sessions.set(token, "user_ada");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token, user: { id: "user_ada", email: "ada@example.com" } }));
        return;
      }
      if (req.url === "/v1/connect/token") {
        const subject = sessions.get(auth);
        if (!subject) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "unauthorized" } }));
          return;
        }
        const ticket = "kcct_" + randomBytes(24).toString("hex");
        tickets.set(ticket, subject);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token: ticket }));
        return;
      }
      if (req.url === "/v1/connect/redeem") {
        const subject = tickets.get(body.token);
        tickets.delete(body.token);
        if (!subject) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "unauthorized" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ subject }));
        return;
      }
      if (req.url === "/v1/auth/logout") {
        sessions.delete(auth);
        logoutCount += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cloudServer.listen(0, "127.0.0.1");
    await once(cloudServer, "listening");
    const cloudOrigin = "https://127.0.0.1:" + cloudServer.address().port;

    let loseNextJoinAnswer = false;
    const relay = deployment(t, { ALLOWED_ACCOUNTS: "", CLOUD_ORIGIN: cloudOrigin });
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
    const sockets = new WebSocketServer({ noServer: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connectOrigin = "https://127.0.0.1:" + server.address().port;

    t.after(async () => {
      clearConnect();
      for (const ws of sockets.clients) ws.terminate();
      server.closeAllConnections();
      server.close();
      cloudServer.closeAllConnections();
      cloudServer.close();
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode !== null || child.signalCode) return;
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }),
      );
      rmSync(root, { recursive: true, force: true });
    });

    server.on("request", async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await worker.fetch(
        new Request(connectOrigin + req.url, {
          headers: req.headers,
          method: req.method,
          body: chunks.length ? Buffer.concat(chunks) : undefined,
        }),
        relay.env,
      );
      if (loseNextJoinAnswer && req.url === "/v1/cloud/join") {
        assert.equal(response.status, 200);
        loseNextJoinAnswer = false;
        res.destroy();
        return;
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    server.on("upgrade", async (req, socket, head) => {
      const response = await worker.fetch(
        new Request(connectOrigin + req.url, { headers: req.headers }),
        relay.env,
      );
      // A replaced account turns its computers away.
      if (response.status !== 101) {
        socket.end(`HTTP/1.1 ${response.status} Refused\r\nConnection: close\r\n\r\n`);
        return;
      }
      const entry = relay.entry(req.url.split("/")[2]);
      const { ws } = entry.sockets.at(-1);
      sockets.handleUpgrade(req, socket, head, (client) => {
        ws.send = (frame) => client.send(frame);
        const close = ws.close.bind(ws);
        ws.close = (code, reason) => {
          close(code, reason);
          client.close(code, reason);
        };
        client.on("message", (data) => void entry.object.webSocketMessage(ws, data.toString()));
        client.on("close", () => entry.object.webSocketClose(ws));
      });
    });

    const env = {
      ...process.env,
      SSL_CERT_FILE: ca,
      HOME: root,
      KINGSCODE_TEST_CLOUD_ORIGIN: cloudOrigin,
      KINGSCODE_TEST_CONNECT_ORIGIN: connectOrigin,
    };

    async function startDaemon(label) {
      const dir = join(root, label);
      // A restart must not read the address of the daemon it replaces.
      rmSync(join(dir, "runtime.json"), { force: true });
      const child = spawn(
        binary,
        ["serve", "--port", "0", "--data-dir", dir, "--label", label, "--no-web"],
        { env, stdio: "ignore" },
      );
      children.push(child);
      await until(() => existsSync(join(dir, "runtime.json")));
      const runtime = JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8"));
      const api = async (body) => {
        const res = await fetch(runtime.httpUrl + "/api/connect", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + runtime.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, `Expected 200 for ${body.action}, got ${res.status}`);
        return res.json();
      };
      const cli = (...args) =>
        new Promise((accept, reject) => {
          execFile(binary, ["connect", ...args, "--data-dir", dir], { env }, (err, out) =>
            err ? reject(err) : accept(JSON.parse(out)),
          );
        });
      // Sign this daemon in to Cloud via GitHub device flow.
      const started = await api({ action: "cloud-sign-in" });
      const polled = await api({ action: "cloud-poll", attemptId: started.started.attemptId });
      assert.equal(polled.result.status, "signed_in");
      return { api, cli, child, environmentId: runtime.environmentId };
    }

    // 1. First computer creates the Connect account automatically, even if it has to retry
    // because the connection dropped after the relay created it.
    const mac = await startDaemon("Mac");
    loseNextJoinAnswer = true;
    const lost = await mac.api({ action: "cloud-enable", label: "Mac" });
    assert.equal(lost.enabled, false);
    assert.ok(lost.error);
    assert.equal(loseNextJoinAnswer, false);
    const macEnabled = await mac.api({ action: "cloud-enable", label: "Mac" });
    assert.equal(macEnabled.enabled, true);
    assert.equal(macEnabled.cloud, true);

    // 2. Second computer signs in, asks to join, and gets a matching 8-digit code.
    const linux = await startDaemon("Linux");
    // Wait until Mac is online so Linux sees Mac as online when joining.
    await until(async () => {
      const joined = await linux.api({ action: "cloud-enable", label: "Linux" });
      if (joined.joining?.some((m) => m.progress !== "offline")) return true;
      await linux.api({ action: "cloud-cancel" });
      return false;
    });

    const linuxCode = await until(async () => {
      const st = await linux.api({ action: "status" });
      const row = st.joining?.find((m) => m.environmentId === mac.environmentId);
      return row?.progress === "waiting" && row.code ? row.code : null;
    });
    const macRequest = await until(async () => {
      const st = await mac.api({ action: "status" });
      return st.requests?.find((r) => r.kind === "computer" && r.code === linuxCode) ?? null;
    });
    assert.equal(macRequest.code, linuxCode);

    // Approve Linux from Mac via the CLI (`accept <deviceId> <part1> <part2>`).
    const [part1, part2] = macRequest.code.split(" ");
    await mac.cli("accept", macRequest.deviceId, part1, part2);

    await until(async () => {
      const st = await linux.api({ action: "status" });
      return st.joining?.find((m) => m.environmentId === mac.environmentId)?.progress === "accepted";
    });
    const linuxEnabled = await linux.api({
      action: "cloud-confirm",
      deviceId: mac.environmentId,
      code: linuxCode,
    });
    assert.equal(linuxEnabled.enabled, true);
    assert.equal(linuxEnabled.cloud, true);

    // 3. Phone signs in with Cloud, pairs ONCE with Mac, and auto-grants on Linux.
    const cloudClient = createConnectCloud({
      cloudOrigin,
      connectOrigin,
      deviceLabel: "My Phone",
    });
    const gh = await cloudClient.startGithub();
    const ghRes = await cloudClient.pollGithub(gh);
    assert.equal(ghRes.status, "signedIn");
    const phoneJoin = await cloudClient.join(ghRes.session, randomBytes);
    assert.equal(logoutCount, 1);

    let phoneRequests = [];
    const pairing = requestConnectKey(phoneJoin, randomBytes, (rows) => {
      phoneRequests = rows;
    });
    const phoneMacCode = await until(() => {
      const row = phoneRequests.find((r) => r.environmentId === mac.environmentId);
      return row?.progress === "waiting" && row.code ? row.code : null;
    });
    const macPhoneReq = await until(async () => {
      const st = await mac.api({ action: "status" });
      return st.requests?.find((r) => r.kind === "device" && r.code === phoneMacCode) ?? null;
    });
    const [p1, p2] = macPhoneReq.code.split(" ");
    await mac.cli("accept", macPhoneReq.deviceId, p1, p2);

    await until(
      () =>
        phoneRequests.find((r) => r.environmentId === mac.environmentId)?.progress === "accepted",
    );
    const phoneLink = pairing.confirm(mac.environmentId);

    // Sync from phone: Mac is already granted, and Linux auto-grants on first contact!
    const machines = await until(async () => {
      const result = await syncConnect(phoneLink, randomBytes);
      return result.length === 2 && result.every((m) => m.route === "relay") ? result : null;
    });
    for (const m of machines) {
      const health = await fetch(m.httpBaseUrl + "/api/health", {
        headers: { Authorization: "Bearer " + m.bearer },
      });
      assert.equal(health.status, 200);
    }

    // 4. Revoking the phone locally on Linux keeps it denied on Linux without affecting Mac.
    await linux.cli("revoke", macPhoneReq.deviceId);
    await until(async () => {
      const result = await syncConnect(phoneLink, randomBytes);
      return (
        result.find((m) => m.label === "Linux")?.route === "pending" &&
        result.find((m) => m.label === "Mac")?.route === "relay"
      );
    });

    // 5. A computer that was off while its account was replaced ends the phone's access on return.
    const phoneOnMac = async (computer) =>
      (await computer.api({ action: "status" })).devices.some((d) => d.approved);
    assert.equal(await phoneOnMac(mac), true);
    const exited = once(mac.child, "exit");
    mac.child.kill("SIGKILL");
    await exited;
    const next = await startDaemon("Next");
    const replaced = await next.api({ action: "cloud-enable", label: "Next", replace: true });
    assert.equal(replaced.enabled, true);
    const returned = await startDaemon("Mac");
    await until(async () => !(await phoneOnMac(returned)));
  },
);
