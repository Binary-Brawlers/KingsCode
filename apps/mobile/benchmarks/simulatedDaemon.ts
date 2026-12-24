// An in-process daemon behind the `fetch` and `WebSocket` globals the app uses. It charges each
// exchange for round trips and payload transfer, so connection costs repeat exactly.
import type {
  ServerFrame,
  ThreadsSubscribeParams,
  ThreadsSubscribeResult,
  ThreadSubscribeParams,
  ThreadSubscribeResult,
} from "@kingscode/protocol";

import {
  sampleAppSettings,
  sampleEnvHealth,
  sampleSystemInfo,
} from "../../../packages/kingscode-client/src/kingsCodeAdapter.testkit.ts";
import { ENVIRONMENT_ID, makeThreadList, makeThreadReplay, type WorkloadSize } from "./workload.ts";

export interface Link {
  readonly name: string;
  readonly roundTripMs: number;
  readonly megabitsPerSecond: number;
}

export const LAN: Link = { name: "Wi-Fi LAN", roundTripMs: 6, megabitsPerSecond: 150 };
export const REMOTE: Link = {
  name: "Remote (5G/Tailscale)",
  roundTripMs: 60,
  megabitsPerSecond: 20,
};

const LIVE_ROUTE = "http://192.168.1.10:43123";
/** A private address that swallows packets, like a home LAN address while the phone is away. */
export const DEAD_ROUTE = "http://192.168.1.99:43123";

/** Counts what crossed the simulated link. */
export const traffic = { bytesDown: 0, requests: [] as string[], connections: 0 };

export function resetTraffic() {
  traffic.bytesDown = 0;
  traffic.requests.length = 0;
  traffic.connections = 0;
}

let link = LAN;
let threadList: ThreadsSubscribeResult;
let threadReplay: ThreadSubscribeResult;
const openSockets = new Set<SimulatedSocket>();

export function startDaemon(nextLink: Link, size: WorkloadSize) {
  link = nextLink;
  threadList = makeThreadList(size);
  threadReplay = makeThreadReplay(size);
  globalThis.WebSocket = SimulatedSocket as unknown as typeof WebSocket;
  return { liveRoute: LIVE_ROUTE, broadcast };
}

function broadcast(frame: ServerFrame) {
  const text = JSON.stringify(frame);
  for (const socket of openSockets) socket.deliver(text);
}

function transferMs(bytes: number) {
  return (bytes * 8) / (link.megabitsPerSecond * 1_000);
}

/** A new TCP connection costs one round trip before its request can leave. */
export async function simulatedFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  traffic.requests.push(`HTTP ${url.pathname}`);
  if (url.origin === DEAD_ROUTE) {
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }
  const body = JSON.stringify({
    environmentId: ENVIRONMENT_ID,
    label: "Bench Mac",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.3.5",
    capabilities: { repositoryIdentity: true },
  });
  await new Promise((resolve) => setTimeout(resolve, link.roundTripMs * 2));
  return new Response(body, { headers: { "content-type": "application/json" } });
}

/** Shortens subagent text as the daemon does for clients that ask. */
function listThreads({ excerptSubagents }: ThreadsSubscribeParams) {
  if (!excerptSubagents) return threadList;
  return {
    ...threadList,
    threads: threadList.threads.map((thread) =>
      thread.subagent
        ? {
            ...thread,
            subagent: {
              ...thread.subagent,
              prompt: thread.subagent.prompt.slice(0, 160),
              resultSummary: thread.subagent.resultSummary?.slice(0, 160),
            },
          }
        : thread,
    ),
  };
}

/** Replays only the newest turns' events when asked, like the daemon. */
function replayThread({ tailTurns }: ThreadSubscribeParams) {
  const { turns, events } = threadReplay;
  if (!tailTurns || tailTurns >= turns.length) return threadReplay;
  const tail = turns.slice(-tailTurns);
  const turnIds = new Set(tail.map(({ id }) => id));
  return {
    ...threadReplay,
    events: events.filter(({ turnId }) => !turnId || turnIds.has(turnId)),
    historyStartTurnIndex: tail[0]?.turnIndex,
  };
}

function answer(method: string, params: any): unknown {
  switch (method) {
    case "system.info":
      return { ...sampleSystemInfo(), environmentId: ENVIRONMENT_ID };
    case "system.env_health":
      return sampleEnvHealth();
    case "system.settings_get":
      return { settings: sampleAppSettings() };
    case "system.ui_settings_get":
      return { settings: null };
    case "system.keybindings_get":
      return { rules: [] };
    case "threads.subscribe":
      return listThreads(params);
    case "thread.subscribe":
      return replayThread(params);
    case "notifications.subscribe":
      return { notifications: [], unread: 0 };
    case "agent.list_skills":
      return { agents: [] };
    default:
      return undefined;
  }
}

class SimulatedSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  binaryType = "arraybuffer";
  private downlinkFreeAtMs = 0;

  constructor(readonly url: string) {
    super();
    traffic.connections += 1;
    if (new URL(url).host === new URL(DEAD_ROUTE).host) return;
    // TCP handshake, then the upgrade request.
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      openSockets.add(this);
      this.dispatchEvent(new Event("open"));
    }, link.roundTripMs * 2);
  }

  send(data: string) {
    const frame = JSON.parse(data) as {
      type: string;
      id: string;
      method: string;
      params: unknown;
    };
    if (frame.type === "auth") {
      this.deliver(JSON.stringify({ type: "auth_ok", protocol_version: 1 }), link.roundTripMs);
      return;
    }
    if (frame.type !== "req") return;
    traffic.requests.push(frame.method);
    const result = answer(frame.method, frame.params);
    this.deliver(
      JSON.stringify(
        result === undefined
          ? {
              type: "res",
              id: frame.id,
              ok: false,
              result: null,
              error: { code: "method_not_found", message: `No simulated ${frame.method}` },
            }
          : { type: "res", id: frame.id, ok: true, result, error: null },
      ),
      link.roundTripMs,
    );
  }

  /** Queues a frame behind earlier ones, since one socket shares one downlink. */
  deliver(text: string, delayMs = link.roundTripMs / 2) {
    traffic.bytesDown += text.length;
    const nowMs = performance.now();
    const startMs = Math.max(nowMs + delayMs, this.downlinkFreeAtMs);
    this.downlinkFreeAtMs = startMs + transferMs(text.length);
    setTimeout(() => {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data: text }));
    }, this.downlinkFreeAtMs - nowMs);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    openSockets.delete(this);
    this.dispatchEvent(new Event("close"));
  }
}
