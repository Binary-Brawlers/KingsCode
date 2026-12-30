import type { ConnectLink, ConnectMachine } from "@kingscode/contracts/connect";
import { orderedConnectRoutes } from "@kingscode/client-runtime/connectRoutes";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad as b64 } from "@scure/base";
import { connectCipher } from "./connectCipher.ts";

export type { ConnectLink, ConnectMachine };
const hex = /^[0-9a-f]{64}$/;

/** The non-secret public device ID derived from a Connect link's token. */
export function connectLinkDeviceId(link: Pick<ConnectLink, "token">): string {
  return bytesToHex(sha256(utf8ToBytes(link.token)));
}
export function parseConnectLink(text: string): ConnectLink {
  try {
    const { origin, account, token, key } = JSON.parse(text);
    if (
      typeof origin === "string" &&
      new URL(origin).origin === origin &&
      origin.startsWith("https://") &&
      [account, token, key].every((v) => typeof v === "string" && hex.test(v))
    ) {
      return { origin, account, token, key };
    }
  } catch {
    /* Never include link text in error messages. */
  }
  throw Error("Invalid KingsCode Connect link");
}

interface Endpoint {
  link: ConnectLink;
  environmentId: string;
  publicKey: string;
  random: (size: number) => Uint8Array;
  direct?: string;
  lan?: string;
}
const endpoints = new Map<string, Endpoint>();
const active = new Set<WebSocket>();
type Packet = Record<string, unknown>;
let nativeSocket: typeof WebSocket | undefined;

function channel(
  endpoint: Endpoint,
  request: Packet,
  receive: (p: Packet) => void,
  closed: () => void,
) {
  const { link, environmentId, publicKey, random } = endpoint;
  const client = bytesToHex(random(32));
  const Socket = nativeSocket ?? globalThis.WebSocket;
  const socket = new Socket(
    endpoint.lan
      ? endpoint.lan.replace(/^http:/, "ws:") +
          "/api/connect/lan/" +
          bytesToHex(sha256(utf8ToBytes(link.token)))
      : link.origin.replace(/^https:/, "wss:") + "/v1/" + link.account + "/join/" + environmentId,
  );
  active.add(socket);
  let reader: ReturnType<typeof connectCipher> | undefined;
  let writer: typeof reader | undefined;
  let ready = !!endpoint.lan;
  const close = () => {
    if (!active.delete(socket)) return;
    clearTimeout(timer);
    try {
      socket.close();
    } finally {
      closed();
    }
  };
  let timer = setTimeout(close, endpoint.lan && request.kind === "info" ? 1600 : 12000);
  const progress = () => {
    if (request.kind !== "http") return;
    clearTimeout(timer);
    timer = setTimeout(close, 120000);
  };
  // Encrypt only as capacity opens. ACKs are flow control hints only and
  // cannot advance a cipher counter or authenticate application data.
  let inFlight = 0;
  const queued: Generator<string>[] = [];
  const drain = () => {
    while (inFlight < 4 && queued.length) {
      const part = queued[0]?.next();
      if (!part || part.done) {
        queued.shift();
        continue;
      }
      socket.send(part.value);
      inFlight++;
    }
  };
  const send = (value: Packet) => {
    if (!writer) throw Error("Connect channel is closed");
    queued.push(writer.frames(value));
    drain();
  };
  socket.onopen = () =>
    socket.send(endpoint.lan ? "window:" + client : JSON.stringify({ token: link.token }));
  socket.onerror = socket.onclose = close;
  socket.onmessage = ({ data }) => {
    if (!active.has(socket)) return;
    try {
      if (!ready) {
        if (data !== "ready") return close();
        ready = true;
        socket.send("window:" + client);
      } else if (!reader) {
        if (!hex.test(data)) return close();
        const ctx = "kc-connect-v1:" + environmentId + ":" + publicKey + ":" + client + ":" + data;
        writer = connectCipher(link.key, ctx + ":in");
        reader = connectCipher(link.key, ctx + ":out");
        progress();
        send(request);
      } else if (data === "ack") {
        if (inFlight <= 0) return close();
        inFlight--;
        progress();
        drain();
      } else {
        const packet = reader.read(data);
        socket.send("ack");
        progress();
        if (packet) {
          if (request.kind !== "http") clearTimeout(timer);
          receive(packet);
        }
      }
    } catch {
      close();
    }
  };
  return { send, close, socket };
}

function info(endpoint: Endpoint) {
  return new Promise<Packet>((resolve, reject) => {
    const transport = channel(
      endpoint,
      { kind: "info" },
      (packet) => {
        resolve(packet);
        transport.close();
      },
      () => reject(Error("Host unavailable")),
    );
  });
}

async function boundedFetch(url: string, headers: Record<string, string>, timeout: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) throw Error("Connect request failed (" + response.status + ")");
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function probe(endpoint: Endpoint, origin: string) {
  if (origin.startsWith("http:")) {
    const response = await info({ ...endpoint, lan: origin });
    return typeof response.bearer === "string" && hex.test(response.bearer);
  }
  const nonce = endpoint.random(32);
  const descriptor = await boundedFetch(
    origin + "/.well-known/kingscode/environment?peerChallenge=" + b64.encode(nonce),
    {},
    1600,
  );
  const message = concatBytes(
    utf8ToBytes(
      "kingscode-peer-identity-v1\0" + endpoint.environmentId + "\0" + new URL(origin).host + "\0",
    ),
    nonce,
  );
  return ed25519.verify(
    b64.decode(descriptor.peerIdentityProof),
    message,
    b64.decode(endpoint.publicKey),
  );
}

export async function syncConnect(
  link: ConnectLink,
  random: Endpoint["random"],
  options?: { readonly localEnvironmentId?: string | null },
): Promise<ConnectMachine[]> {
  const localEnvironmentId = options?.localEnvironmentId ?? null;
  const result = await boundedFetch(
    link.origin + "/v1/" + link.account + "/machines",
    { Authorization: "Bearer " + link.token },
    10000,
  );
  if (!Array.isArray(result.machines) || result.machines.length > 64)
    throw Error("Invalid Connect directory");
  const next = new Map<string, Endpoint>();
  const machines = await Promise.all(
    result.machines.map(
      async ({
        environmentId,
        publicKey,
        label,
        kind,
        online,
      }: Record<string, unknown>): Promise<ConnectMachine> => {
        if (
          typeof environmentId !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(environmentId) ||
          typeof publicKey !== "string" ||
          b64.decode(publicKey).length !== 32 ||
          typeof label !== "string" ||
          typeof kind !== "string" ||
          typeof online !== "boolean"
        )
          throw Error("Invalid Connect machine");
        const machine = { environmentId, label, kind, online };
        // Never probe this computer over the relay: it already talks to itself locally, and
        // probing over the relay would create a duplicate self-grant on the host daemon.
        if (localEnvironmentId !== null && environmentId === localEnvironmentId) {
          return { ...machine, online: true, route: "direct" };
        }
        const endpoint: Endpoint = { link, environmentId, publicKey, random };
        const host =
          bytesToHex(sha256(utf8ToBytes(link.account + ":" + environmentId))).slice(0, 48) +
          ".kc.invalid";
        next.set(host, endpoint);
        if (!online) return { ...machine, route: "offline" };
        const response = await info(endpoint).catch(() => null);
        if (!response) return { ...machine, online: false, route: "offline" };
        const { bearer, routes } = response;
        if (typeof bearer !== "string" || !hex.test(bearer) || !Array.isArray(routes))
          return { ...machine, route: "pending" };
        const previous = endpoints.get(host);
        const candidates = orderedConnectRoutes(routes.slice(0, 12));
        // Start probes together, preserving route priority regardless of latency.
        const checks = candidates.map(async (url) => {
          if (await probe(endpoint, url).catch(() => false)) return url;
          if (
            previous?.publicKey === publicKey &&
            previous.direct === url &&
            (await probe(endpoint, url).catch(() => false))
          )
            return url;
          return undefined;
        });
        for (const check of checks) {
          const url = await check;
          if (url) {
            endpoint.direct = url;
            if (url.startsWith("http:")) {
              endpoint.lan = url;
              return { ...machine, route: "direct", httpBaseUrl: "https://" + host, bearer };
            }
            return { ...machine, route: "direct", httpBaseUrl: url, bearer };
          }
        }
        return { ...machine, route: "relay", httpBaseUrl: "https://" + host, bearer };
      },
    ),
  );
  endpoints.clear();
  for (const [host, ep] of next) endpoints.set(host, ep);
  install();
  return machines;
}

/** Only for the native desktop preview bridge. Never persist or log this value. */
export function getConnectPreviewEndpoint(httpBaseUrl: string) {
  const endpoint = endpoints.get(new URL(httpBaseUrl).hostname);
  if (!endpoint) return undefined;
  return { ...endpoint.link, environmentId: endpoint.environmentId, publicKey: endpoint.publicKey };
}

export function clearConnect() {
  endpoints.clear();
  for (const socket of active) socket.close();
}

function relayFetch(endpoint: Endpoint, url: URL, input: RequestInfo | URL, init?: RequestInit) {
  return (async () => {
    const req = new Request(input, init);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const body = ["GET", "HEAD"].includes(req.method)
      ? undefined
      : b64.encode(new Uint8Array(await req.arrayBuffer()));
    const signal = init?.signal ?? req.signal;
    if (signal?.aborted) throw Error("Connect request aborted");
    return new Promise<Response>((resolve, reject) => {
      let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
      let completed = false;
      let meta: ResponseInit | undefined;
      const chunks: Uint8Array[] = [];
      let total = 0;
      const transport = channel(
        endpoint,
        { kind: "http", path: url.pathname + url.search, method: req.method, headers, body },
        (packet) => {
          if (typeof packet.status === "number" && !meta) {
            meta = { status: packet.status, headers: packet.headers as Record<string, string> };
            // Native fetch polyfills without streaming Response support use the bounded buffer.
            if (
              typeof ReadableStream !== "undefined" &&
              "body" in Response.prototype &&
              req.method !== "HEAD" &&
              ![204, 205, 304].includes(packet.status)
            ) {
              const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
                start(c) {
                  controller = c;
                },
                cancel() {
                  transport.close();
                },
              });
              resolve(new Response(body, meta));
            }
          } else if (typeof packet.body === "string") {
            const chunk = b64.decode(packet.body);
            if (controller) {
              controller.enqueue(new Uint8Array(chunk));
              return;
            }
            total += chunk.length;
            if (total > 128 * 1024 * 1024) throw Error("Connect response too large");
            chunks.push(chunk);
          } else if (packet.end && meta) {
            completed = true;
            if (controller) controller.close();
            else resolve(new Response(total ? new Uint8Array(concatBytes(...chunks)) : null, meta));
            transport.close();
          } else transport.close();
        },
        () => {
          signal?.removeEventListener("abort", transport.close);
          if (!completed) {
            const error = Error("Connect request interrupted");
            controller?.error(error);
            reject(error);
          }
        },
      );
      signal?.addEventListener("abort", transport.close, { once: true });
    });
  })();
}

export function connectFetch(fallback: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const raw = typeof input === "string" ? input : "url" in input ? input.url : input.href;
    if (raw?.includes(".kc.invalid")) {
      const url = new URL(raw);
      if (url.hostname.endsWith(".kc.invalid")) {
        const endpoint = endpoints.get(url.hostname);
        return endpoint
          ? relayFetch(endpoint, url, input, init)
          : Promise.reject(Error("Connect host unavailable"));
      }
    }
    return fallback(input, init);
  };
}

/** The RPC adapter and preview tunnels use the browser WebSocket event surface. */
function relaySocket(endpoint: Endpoint, url: URL, protocols?: string | string[]): WebSocket {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let state: number = 0;
  function dispatch(type: string, data?: unknown) {
    const event = { type, target: socket, data };
    for (const listener of listeners.get(type) ?? []) listener(event);
    const handler = Reflect.get(socket, "on" + type);
    if (typeof handler === "function") handler.call(socket, event);
  }
  const transport = channel(
    endpoint,
    {
      kind: "ws",
      path: url.pathname + url.search,
      protocols: Array.isArray(protocols) ? protocols.join(", ") : protocols,
    },
    (packet) => {
      if (packet.open) {
        socket.protocol = typeof packet.protocol === "string" ? packet.protocol : "";
        state = 1;
        dispatch("open");
      } else if (typeof packet.text === "string") dispatch("message", packet.text);
      else if (typeof packet.binary === "string")
        dispatch("message", new Uint8Array(b64.decode(packet.binary)).buffer);
      else transport.close();
    },
    () => {
      const failed = state === 0;
      state = 3;
      if (failed) dispatch("error");
      dispatch("close");
    },
  );
  const socket = {
    url: url.href,
    protocol: "",
    binaryType: "arraybuffer",
    get readyState() {
      return state;
    },
    get bufferedAmount() {
      return transport.socket.bufferedAmount;
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
    send(data: string | ArrayBuffer | ArrayBufferView) {
      if (state !== 1) throw Error("Socket not open");
      if (typeof data === "string") transport.send({ text: data });
      else
        transport.send({
          binary: b64.encode(
            ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data),
          ),
        });
    },
    close() {
      if (state < 2) {
        state = 2;
        transport.close();
      }
    },
  };
  return socket as unknown as WebSocket;
}

function install() {
  if (nativeSocket) return;
  nativeSocket = globalThis.WebSocket;
  globalThis.fetch = connectFetch(globalThis.fetch.bind(globalThis));
  globalThis.WebSocket = new Proxy(nativeSocket, {
    construct(target, args) {
      if (!String(args[0]).includes(".kc.invalid")) return Reflect.construct(target, args);
      const url = new URL(String(args[0]));
      if (!url.hostname.endsWith(".kc.invalid")) return Reflect.construct(target, args);
      const endpoint = endpoints.get(url.hostname);
      if (!endpoint) throw Error("Connect host unavailable");
      return relaySocket(endpoint, url, args[1]);
    },
  });
}
