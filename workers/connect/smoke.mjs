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
