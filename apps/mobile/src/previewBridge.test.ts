// Drives the bridge with real loopback sockets, as the native web view does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test, type TestContext } from "node:test";

import {
  createPreviewProxy,
  getDisplayedPreviewPath,
  isPreviewNavigationAllowed,
} from "./devServerPreview.ts";
import { openPreviewBridge, type PreviewServer } from "./previewBridge.ts";

const target = createPreviewProxy("https://abc.kc.invalid", "/api/preview-proxy/test-token/");
assert.ok(target);
const secret = "test-secret";
const cookie = `other=1; kingscode_preview=${secret}`;

/** The native module's contract, implemented with Node sockets. */
function createNodeServer(): PreviewServer {
  const listeners = new Map<number, { server: Server; accepted: AsyncIterator<[Socket]> }>();
  const sockets = new Map<number, { socket: Socket; data: AsyncIterator<Uint8Array> }>();
  let nextId = 1;
  return {
    async listen() {
      const server = createServer({ allowHalfOpen: true });
      const accepted = on(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      listeners.set(port, { server, accepted });
      return port;
    },
    async accept(port) {
      const next = await listeners.get(port)?.accepted.next();
      if (!next || next.done) return null;
      const id = nextId;
      nextId += 1;
      const [socket] = next.value;
      socket.on("error", () => {});
      sockets.set(id, { socket, data: socket[Symbol.asyncIterator]() });
      return id;
    },
    async read(id) {
      const next = await sockets
        .get(id)
        ?.data.next()
        .catch(() => undefined);
      return next && !next.done ? new Uint8Array(next.value) : null;
    },
    async write(id, data) {
      const socket = sockets.get(id)?.socket;
      if (!socket) throw new Error("Closed");
      await new Promise<void>((resolve, reject) => {
        socket.write(data, (error) => (error ? reject(error) : resolve()));
      });
    },
    async close(id) {
      sockets.get(id)?.socket.end();
      sockets.delete(id);
    },
    async stop(port) {
      listeners.get(port)?.server.close();
      listeners.delete(port);
      for (const { socket } of sockets.values()) socket.destroy();
      sockets.clear();
    },
  };
}

/** Queues accepted sockets until the bridge asks for them, and ends when the server closes. */
async function* on(server: Server): AsyncGenerator<[Socket], undefined> {
  const queue: Socket[] = [];
  let closed = false;
  let wake = () => {};
  server.on("connection", (socket) => {
    queue.push(socket);
    wake();
  });
  server.on("close", () => {
    closed = true;
    wake();
  });
  for (;;) {
    const socket = queue.shift();
    if (socket) yield [socket];
    else if (closed) return undefined;
    else await new Promise<void>((resolve) => (wake = resolve));
  }
}

class FakeSocket {
  binaryType = "blob";
  protocol = "";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly sent: unknown[] = [];
  closed = false;
  send(data: unknown) {
    this.sent.push(data);
    this.onmessage?.({
      data: typeof data === "string" ? data : new Uint8Array(data as Uint8Array).buffer,
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

async function open(
  context: TestContext,
  overrides: {
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
    openSocket?: (url: string, protocols: string[]) => FakeSocket;
  } = {},
) {
  assert.ok(target);
  const bridge = await openPreviewBridge({
    server: createNodeServer(),
    target,
    secret,
    sha1Base64: async (text) => createHash("sha1").update(text).digest("base64"),
    fetch: (overrides.fetch ??
      (() => assert.fail("Unexpected request."))) as unknown as typeof globalThis.fetch,
    openSocket: (overrides.openSocket ?? (() => assert.fail("Unexpected socket."))) as unknown as (
      url: string,
    ) => WebSocket,
  });
  context.after(() => bridge.close());
  return bridge;
}

test("only the entry URL authorizes a client, and the preview then lives at the root", async (t) => {
  const { proxy } = await open(t);
  assert.ok(proxy.entryUrl);
  const entry = await fetch(proxy.entryUrl, { redirect: "manual" });
  assert.equal(entry.status, 302);
  assert.equal(entry.headers.get("location"), "/");
  assert.match(entry.headers.get("set-cookie") ?? "", /^kingscode_preview=test-secret;.*HttpOnly/);

  assert.equal((await fetch(proxy.url)).status, 403);
  const wrong = { cookie: "kingscode_preview=guess" };
  assert.equal((await fetch(proxy.url, { headers: wrong })).status, 403);

  assert.equal(isPreviewNavigationAllowed(proxy, proxy.entryUrl), true);
  assert.equal(isPreviewNavigationAllowed(proxy, "https://elsewhere.example/"), false);
  assert.equal(getDisplayedPreviewPath(proxy, proxy.entryUrl), "/");
  assert.equal(getDisplayedPreviewPath(proxy, proxy.url + "docs/a?b=1"), "/docs/a");
});

test("carries requests to the daemon proxy without exposing loopback details", async (t) => {
  let seen: { url: string; init: RequestInit } | undefined;
  const { proxy } = await open(t, {
    fetch: async (url, init) => {
      seen = { url, init };
      return new Response(new Uint8Array([0, 255, 10]), {
        status: 201,
        headers: {
          "content-type": "application/wasm",
          "content-security-policy":
            "default-src 'self', sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
        },
      });
    },
  });
  const body = new Uint8Array(200_000).fill(7);
  const response = await fetch(proxy.url + "@vite/client?v=1", {
    method: "POST",
    headers: { cookie, origin: proxy.origin, "content-type": "text/x-test", range: "bytes=0-2" },
    body,
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("content-type"), "application/wasm");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'self'");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([0, 255, 10]));

  assert.ok(seen);
  assert.equal(seen.url, "https://abc.kc.invalid/api/preview-proxy/test-token/@vite/client?v=1");
  assert.deepEqual(seen.init.body, body);
  const headers = seen.init.headers as Record<string, string>;
  assert.equal(headers["content-type"], "text/x-test");
  assert.equal(headers.range, "bytes=0-2");
  for (const name of ["cookie", "origin", "host"]) assert.equal(name in headers, false);
});

test("maps redirects to the root and reports failures", async (t) => {
  const { proxy } = await open(t, {
    fetch: async (url) => {
      if (url.endsWith("/fail")) throw new Error("Connect request interrupted");
      const headers = { location: "/api/preview-proxy/test-token/login?next=1" };
      return new Response(null, { status: 307, headers });
    },
  });
  const redirect = await fetch(proxy.url, { headers: { cookie }, redirect: "manual" });
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.get("location"), "/login?next=1");
  assert.equal((await fetch(proxy.url + "fail", { headers: { cookie } })).status, 502);
});

test("cancels the relayed request when the page abandons it", async (t) => {
  const started = Promise.withResolvers<AbortSignal>();
  const { proxy } = await open(t, {
    fetch: (_url, { signal }) => {
      assert.ok(signal);
      started.resolve(signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("Aborted")));
      });
    },
  });
  const page = new AbortController();
  const request = fetch(proxy.url, { headers: { cookie }, signal: page.signal });
  const signal = await started.promise;
  page.abort();
  await assert.rejects(request);
  if (!signal.aborted) await once(signal, "abort");
});

function connect(url: string) {
  // Node's client accepts headers here, which the DOM type does not describe.
  const options = { protocols: ["dev-hmr"], headers: { cookie } } as unknown as string[];
  const socket = new WebSocket(url.replace("http:", "ws:") + "hmr?token=1", options);
  socket.binaryType = "arraybuffer";
  return socket;
}

test("relays text and binary WebSocket messages of every frame size", async (t) => {
  const upstream = new FakeSocket();
  let opened: { url: string; protocols: string[] } | undefined;
  const { proxy } = await open(t, {
    openSocket: (url, protocols) => {
      opened = { url, protocols };
      upstream.protocol = "dev-hmr";
      setTimeout(() => {
        upstream.onopen?.();
        // Sent before the handshake is written.
        upstream.onmessage?.({ data: "hello" });
      });
      return upstream;
    },
  });
  const socket = connect(proxy.url);
  const messages: unknown[] = [];
  const received = Promise.withResolvers<void>();
  const outgoing = ["é", new Uint8Array(300).fill(1), new Uint8Array(70_000).fill(2)];
  socket.addEventListener("message", ({ data }) => {
    messages.push(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
    if (messages.length === outgoing.length + 1) received.resolve();
  });
  await once(socket, "open");
  assert.equal(socket.protocol, "dev-hmr");
  for (const message of outgoing) socket.send(message);
  await received.promise;
  assert.deepEqual(messages, ["hello", ...outgoing]);
  assert.deepEqual(opened, {
    url: "wss://abc.kc.invalid/api/preview-proxy/test-token/hmr?token=1",
    protocols: ["dev-hmr"],
  });

  const closed = once(socket, "close");
  upstream.close();
  await closed;
});

test("never opens a page socket that the dev server refused", async (t) => {
  const upstream = new FakeSocket();
  const { proxy } = await open(t, {
    openSocket: () => {
      setTimeout(() => upstream.close());
      return upstream;
    },
  });
  const socket = connect(proxy.url);
  let didOpen = false;
  socket.addEventListener("open", () => (didOpen = true));
  await once(socket, "error");
  assert.equal(didOpen, false);
});

test("closing the preview stops its listener and its relayed sockets", async (t) => {
  const upstream = new FakeSocket();
  upstream.protocol = "dev-hmr";
  const { proxy, close } = await open(t, {
    openSocket: () => {
      setTimeout(() => upstream.onopen?.());
      return upstream;
    },
  });
  const socket = connect(proxy.url);
  await once(socket, "open");
  const closed = once(socket, "close");
  await close();
  await closed;
  assert.equal(upstream.closed, true);
  assert.ok(proxy.entryUrl);
  await assert.rejects(fetch(proxy.entryUrl));
});
