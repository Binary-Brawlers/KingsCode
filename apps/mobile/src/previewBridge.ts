// Serves a preview on device loopback and carries its traffic over JavaScript's Connect transport.
import {
  isPreviewNavigationAllowed,
  type PreviewProxy,
  type PreviewTunnel,
} from "./devServerPreview.ts";

/** Raw loopback TCP. The port identifies a listener and a number identifies a connection. */
export interface PreviewServer {
  readonly listen: () => Promise<number>;
  /** Resolves to null once the listener has stopped. */
  readonly accept: (port: number) => Promise<number | null>;
  /** Resolves to null once the connection has ended. */
  readonly read: (connection: number) => Promise<Uint8Array | null>;
  readonly write: (connection: number, data: Uint8Array) => Promise<unknown>;
  readonly close: (connection: number) => Promise<unknown>;
  readonly stop: (port: number) => Promise<unknown>;
}

export interface PreviewBridgeOptions {
  readonly server: PreviewServer;
  /** The daemon's proxy capability for this preview. */
  readonly target: PreviewProxy;
  readonly fetch: typeof globalThis.fetch;
  readonly openSocket: (url: string, protocols: string[]) => WebSocket;
  readonly sha1Base64: (text: string) => Promise<string>;
  /** Unguessable and URL-safe. Keeps other apps on the device out of the preview. */
  readonly secret: string;
}

const MAX_HEAD_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const COOKIE = "kingscode_preview";
// The daemon adds this because its proxy shares an origin with its API. The loopback origin serves
// only this dev server, and an opaque origin would break its module scripts and localStorage.
const DAEMON_SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const REQUEST_HEADERS_DROPPED = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "cookie",
  "host",
  "keep-alive",
  "origin",
  "proxy-connection",
  "referer",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const RESPONSE_HEADERS_DROPPED = new Set([
  "connection",
  "content-length",
  "content-security-policy",
  "keep-alive",
  "location",
  "set-cookie",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

type Bytes = Uint8Array<ArrayBuffer>;

interface RequestHead {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyMap<string, string>;
}

function concat(chunks: readonly Uint8Array[]): Bytes {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function createReader(read: () => Promise<Uint8Array | null>) {
  let chunks: Uint8Array[] = [];
  let buffered = 0;

  async function fill(): Promise<boolean> {
    const chunk = await read();
    if (!chunk) return false;
    chunks.push(chunk);
    buffered += chunk.length;
    return true;
  }

  function split(length: number): Bytes {
    const all = concat(chunks);
    chunks = [all.subarray(length)];
    buffered = all.length - length;
    return all.slice(0, length);
  }

  return {
    /** Reads exactly this many bytes, or returns null if the connection ends first. */
    async take(length: number): Promise<Bytes | null> {
      while (buffered < length) if (!(await fill())) return null;
      return split(length);
    },
    /** Reads through the blank line that ends an HTTP head. */
    async takeHead(): Promise<Bytes | null> {
      for (;;) {
        const all = concat(chunks);
        chunks = [all];
        for (let index = 3; index < all.length; index += 1) {
          if (
            all[index] === 10 &&
            all[index - 1] === 13 &&
            all[index - 2] === 10 &&
            all[index - 3] === 13
          )
            return split(index + 1);
        }
        if (buffered > MAX_HEAD_BYTES || !(await fill())) return null;
      }
    },
  };
}

function parseHead(bytes: Bytes): RequestHead | null {
  const [requestLine = "", ...lines] = new TextDecoder().decode(bytes).trimEnd().split("\r\n");
  const match = /^([A-Z]+) (\/\S*) HTTP\/1\.[01]$/.exec(requestLine);
  if (!match?.[1] || !match[2]) return null;
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 1) return null;
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    const previous = headers.get(name);
    headers.set(
      name,
      previous === undefined ? value : previous + (name === "cookie" ? "; " : ", ") + value,
    );
  }
  return { method: match[1], path: match[2], headers };
}

function encodeHead(status: number, headers: readonly (readonly [string, string])[]): Bytes {
  const lines = headers.map(([name, value]) => `${name}: ${value}\r\n`);
  return new TextEncoder().encode(`HTTP/1.1 ${status} \r\n${lines.join("")}\r\n`);
}

function emptyResponse(status: number, headers: readonly (readonly [string, string])[] = []) {
  return encodeHead(status, [...headers, ["Content-Length", "0"], ["Connection", "close"]]);
}

function encodeFrame(opcode: number, payload: Uint8Array): Bytes {
  const { length } = payload;
  const header = new Uint8Array(length < 126 ? 2 : length < 65_536 ? 4 : 10);
  const view = new DataView(header.buffer);
  view.setUint8(0, 0x80 | opcode);
  if (length < 126) view.setUint8(1, length);
  else if (length < 65_536) {
    view.setUint8(1, 126);
    view.setUint16(2, length);
  } else {
    view.setUint8(1, 127);
    view.setUint32(6, length);
  }
  return concat([header, payload]);
}

/** Reads one client frame. Returns null when the connection ends or breaks the protocol. */
async function readFrame(reader: ReturnType<typeof createReader>) {
  const start = await reader.take(2);
  if (!start) return null;
  const [first = 0, second = 0] = start;
  // Clients must mask, and no extension was negotiated that could use the reserved bits.
  if ((first & 0x70) !== 0 || (second & 0x80) === 0) return null;
  let length = second & 0x7f;
  if (length >= 126) {
    const extended = await reader.take(length === 126 ? 2 : 8);
    if (!extended) return null;
    const view = new DataView(extended.buffer, extended.byteOffset);
    length =
      extended.length === 2 ? view.getUint16(0) : view.getUint32(0) * 2 ** 32 + view.getUint32(4);
  }
  if (length > MAX_BODY_BYTES) return null;
  const mask = await reader.take(4);
  const payload = await reader.take(length);
  if (!mask || !payload) return null;
  for (let index = 0; index < length; index += 1) {
    payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
  }
  return { final: (first & 0x80) !== 0, opcode: first & 0x0f, payload };
}

/** Opens the loopback origin for one preview. Closing it ends every request and socket. */
export async function openPreviewBridge(options: PreviewBridgeOptions): Promise<PreviewTunnel> {
  const { server, target, secret } = options;
  const port = await server.listen();
  const origin = `http://127.0.0.1:${port}`;
  const closing = new AbortController();

  async function serveSocket(
    connection: number,
    reader: ReturnType<typeof createReader>,
    head: RequestHead,
    url: string,
  ) {
    const key = head.headers.get("sec-websocket-key");
    if (!key || head.headers.get("sec-websocket-version") !== "13") {
      await server.write(connection, emptyResponse(400));
      return;
    }
    const accept = await options.sha1Base64(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`);
    const protocols = (head.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((protocol) => protocol.trim())
      .filter(Boolean);
    // A failed write also ends the read loop below, so its error needs no separate handling.
    let writes: Promise<unknown> = Promise.resolve();
    const write = (data: Bytes) => {
      writes = writes.then(() => server.write(connection, data)).catch(() => {});
    };
    const socket = options.openSocket(url.replace(/^http/, "ws"), protocols);
    const closeSocket = () => socket.close();
    closing.signal.addEventListener("abort", closeSocket);
    try {
      socket.binaryType = "arraybuffer";
      socket.onmessage = ({ data }: { data: unknown }) => {
        if (typeof data === "string") write(encodeFrame(1, new TextEncoder().encode(data)));
        else if (data instanceof ArrayBuffer) write(encodeFrame(2, new Uint8Array(data)));
      };
      // The page must not see an open socket that the dev server never accepted.
      const opened = await new Promise<boolean>((resolve) => {
        socket.onopen = () => {
          write(
            encodeHead(101, [
              ["Upgrade", "websocket"],
              ["Connection", "Upgrade"],
              ["Sec-WebSocket-Accept", accept],
              ...(socket.protocol ? [["Sec-WebSocket-Protocol", socket.protocol] as const] : []),
            ]),
          );
          resolve(true);
        };
        socket.onerror = () => resolve(false);
        socket.onclose = () => resolve(false);
      });
      if (!opened) {
        await server.write(connection, emptyResponse(502));
        return;
      }
      socket.onclose = () => {
        write(encodeFrame(8, new Uint8Array()));
        void writes.then(() => server.close(connection)).catch(() => {});
      };
      let message: { readonly opcode: number; readonly chunks: Bytes[] } | undefined;
      let size = 0;
      for (;;) {
        const frame = await readFrame(reader);
        if (!frame) break;
        if (frame.opcode === 8) {
          write(encodeFrame(8, frame.payload.subarray(0, 2)));
          break;
        }
        if (frame.opcode === 9) write(encodeFrame(10, frame.payload));
        if (frame.opcode > 2) continue;
        if ((frame.opcode === 0) !== (message !== undefined)) break;
        message ??= { opcode: frame.opcode, chunks: [] };
        message.chunks.push(frame.payload);
        size += frame.payload.length;
        if (size > MAX_BODY_BYTES) break;
        if (!frame.final) continue;
        const data = concat(message.chunks);
        socket.send(message.opcode === 1 ? new TextDecoder().decode(data) : data);
        message = undefined;
        size = 0;
      }
      await writes;
    } finally {
      closing.signal.removeEventListener("abort", closeSocket);
      socket.onclose = null;
      socket.close();
    }
  }

  async function serveRequest(
    connection: number,
    reader: ReturnType<typeof createReader>,
    head: RequestHead,
    url: string,
  ): Promise<Bytes> {
    if (head.headers.has("transfer-encoding")) return emptyResponse(411);
    const declaredLength = head.headers.get("content-length") ?? "0";
    if (!/^\d+$/.test(declaredLength)) return emptyResponse(400);
    if (Number(declaredLength) > MAX_BODY_BYTES) return emptyResponse(413);
    const body = await reader.take(Number(declaredLength));
    if (!body) return emptyResponse(400);

    const headers: Record<string, string> = { "accept-encoding": "identity" };
    for (const [name, value] of head.headers) {
      if (!REQUEST_HEADERS_DROPPED.has(name) && !name.startsWith("sec-")) headers[name] = value;
    }
    const request = new AbortController();
    const abort = () => request.abort();
    closing.signal.addEventListener("abort", abort);
    // Nothing follows the request, so this read ends when the page abandons it.
    void reader.take(1).then((extra) => {
      if (!extra) abort();
    }, abort);
    try {
      const response = await options.fetch(url, {
        method: head.method,
        headers,
        ...(body.length > 0 && head.method !== "GET" && head.method !== "HEAD" ? { body } : {}),
        redirect: "manual",
        credentials: "omit",
        signal: request.signal,
      });

      const responseHeaders: [string, string][] = [];
      response.headers.forEach((value, name) => {
        if (!RESPONSE_HEADERS_DROPPED.has(name.toLowerCase())) responseHeaders.push([name, value]);
      });
      const policy = (response.headers.get("content-security-policy") ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry && entry !== DAEMON_SANDBOX)
        .join(", ");
      if (policy) responseHeaders.push(["Content-Security-Policy", policy]);
      const location = response.headers.get("location");
      // The daemon keeps only redirects inside its proxy path, which is the root here.
      if (location?.startsWith(target.pathPrefix))
        responseHeaders.push(["Location", "/" + location.slice(target.pathPrefix.length)]);
      if (
        response.body?.getReader &&
        head.method !== "HEAD" &&
        ![204, 304].includes(response.status)
      ) {
        // One request per connection. EOF delimits the response, including event streams.
        responseHeaders.push(["Connection", "close"]);
        await server.write(connection, encodeHead(response.status, responseHeaders));
        const stream = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await stream.read();
            if (done) break;
            await server.write(connection, value);
          }
        } catch {
          abort();
        } finally {
          stream.releaseLock();
        }
        return new Uint8Array();
      }
      const content = new Uint8Array(await response.arrayBuffer());
      const length =
        head.method === "HEAD" ? response.headers.get("content-length") : String(content.length);
      if (length !== null && response.status !== 204 && response.status !== 304)
        responseHeaders.push(["Content-Length", length]);
      responseHeaders.push(["Connection", "close"]);
      return concat([encodeHead(response.status, responseHeaders), content]);
    } catch {
      return emptyResponse(502);
    } finally {
      closing.signal.removeEventListener("abort", abort);
    }
  }

  async function serve(connection: number) {
    const reader = createReader(() => server.read(connection));
    const bytes = await reader.takeHead();
    if (!bytes) return;
    const head = parseHead(bytes);
    if (!head) {
      await server.write(connection, emptyResponse(400));
      return;
    }
    if (head.path === `/${secret}`) {
      await server.write(
        connection,
        emptyResponse(302, [
          ["Location", "/"],
          ["Set-Cookie", `${COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax`],
          ["Cache-Control", "no-store"],
        ]),
      );
      return;
    }
    const cookies = (head.headers.get("cookie") ?? "").split(";").map((cookie) => cookie.trim());
    if (!cookies.includes(`${COOKIE}=${secret}`)) {
      await server.write(connection, emptyResponse(403));
      return;
    }
    const url = target.url + head.path.slice(1);
    // Dot segments must not leave the capability's path on the daemon.
    if (!isPreviewNavigationAllowed(target, url)) {
      await server.write(connection, emptyResponse(400));
      return;
    }
    if (head.headers.get("upgrade")?.toLowerCase() === "websocket")
      await serveSocket(connection, reader, head, url);
    else {
      const bytes = await serveRequest(connection, reader, head, url);
      if (bytes.length) await server.write(connection, bytes);
    }
  }

  async function acceptConnections() {
    for (;;) {
      const connection = await server.accept(port);
      if (connection === null) return;
      void serve(connection)
        .catch(() => {})
        .then(() => server.close(connection))
        .catch(() => {});
    }
  }
  void acceptConnections().catch(() => {});

  return {
    proxy: { url: `${origin}/`, origin, pathPrefix: "/", entryUrl: `${origin}/${secret}` },
    async close() {
      closing.abort();
      await server.stop(port);
    },
  };
}
