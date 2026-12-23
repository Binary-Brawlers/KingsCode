// Runs one user-visible scenario against the real provider, screens and daemon client.
import { useSyncExternalStore, type ReactElement } from "react";
import * as Fabric from "react-native/Libraries/Renderer/implementations/ReactFabric-prod";

import TabLayout from "../app/(tabs)/_layout.tsx";
import InboxScreen from "../app/(tabs)/(inbox)/index.tsx";
import { MobileEnvironmentsProvider } from "../src/mobileEnvironments.tsx";
import { ThreadScreen } from "../src/ThreadScreen.tsx";
import { databaseWork, route, storage, widgetWork } from "./native/expo.tsx";
import { hostWork, isTextOnScreen, onCommit, resetHostWork, screenText } from "./native/host.ts";
import { setAppState } from "./native/reactNative.tsx";
import {
  DEAD_ROUTE,
  LAN,
  REMOTE,
  resetTraffic,
  startDaemon,
  traffic,
  type Link,
} from "./simulatedDaemon.ts";
import {
  ENVIRONMENT_ID,
  HEAVY,
  LATEST_MESSAGE_MARKER,
  MAIN_THREAD_ID,
  makeReplyChunks,
  makeThread,
  type WorkloadSize,
} from "./workload.ts";

type Metrics = Record<string, number>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let openThreadId: string | undefined;
let notifyRoute = () => {};
function showThread(threadId: string | undefined) {
  openThreadId = threadId;
  route.segments = threadId ? ["thread"] : ["(tabs)"];
  route.params = threadId ? { environmentId: ENVIRONMENT_ID, threadId } : {};
  notifyRoute();
}

// The Inbox stays mounted beneath a pushed thread, as it does in the native stack.
function App() {
  const threadId = useSyncExternalStore(
    (listener) => {
      notifyRoute = listener;
      return () => {};
    },
    () => openThreadId,
  );
  return (
    <MobileEnvironmentsProvider>
      <TabLayout />
      <InboxScreen />
      {threadId && <ThreadScreen environmentId={ENVIRONMENT_ID} threadId={threadId} />}
    </MobileEnvironmentsProvider>
  );
}

function mountApp(app: ReactElement | null = <App />) {
  (Fabric as any).render(app, 1, null, true, {
    onUncaughtError(error: unknown) {
      console.error(error);
      process.exit(1);
    },
  });
}

/** Resolves with the time until `condition` holds after a layout pass. */
function until(label: string, condition: () => boolean, timeoutMs = 30_000) {
  const startedAt = performance.now();
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`${label} timed out. Screen: ${screenText().slice(0, 400)}`));
    }, timeoutMs);
    const check = () => {
      if (!condition()) return;
      clearTimeout(timer);
      stop();
      resolve(performance.now() - startedAt);
    };
    const stop = onCommit(check);
    check();
  });
}

const isOnline = () => screenText().includes("Online");

// Frequent enough to catch dropped frames without the probe itself showing up in the results.
const PROBE_INTERVAL_MS = 8;
// Lets the reads and first offline write that follow a connect finish before measuring.
const SETTLE_MS = 3_000;

// Longer than the app keeps a backgrounded connection.
const LONG_ABSENCE_MS = 11_000;

/** Measures JS thread occupancy and the stalls a finger would notice. */
function watchJsThread() {
  const before = performance.eventLoopUtilization();
  const simulatedBefore = hostWork.simulationMs;
  let last = performance.now();
  let longestStallMs = 0;
  let stalledMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const stallMs = now - last - PROBE_INTERVAL_MS;
    longestStallMs = Math.max(longestStallMs, stallMs);
    if (stallMs > 16) stalledMs += stallMs;
    last = now;
  }, PROBE_INTERVAL_MS);
  return () => {
    clearInterval(timer);
    const { active } = performance.eventLoopUtilization(before);
    const activeMs = active - (hostWork.simulationMs - simulatedBefore);
    return { activeMs, longestStallMs, stalledMs };
  };
}

function savePairing(routes: readonly string[]) {
  storage.set(
    "kingscode.environments.v1",
    JSON.stringify([{ id: ENVIRONMENT_ID, label: "Bench Mac", routes }]),
  );
}

async function connect(link: Link, size: WorkloadSize = HEAVY) {
  const daemon = startDaemon(link, size);
  savePairing([daemon.liveRoute]);
  mountApp();
  const onlineMs = await until("connect", isOnline);
  return { daemon, onlineMs };
}

async function coldStart(link: Link): Promise<Metrics> {
  const { onlineMs } = await connect(link);
  return { onlineMs, megabytesDown: traffic.bytesDown / 1e6 };
}

/** Reopens the app with no connection and waits for the Inbox saved on the phone. */
async function savedInbox(): Promise<Metrics> {
  await connect(LAN);
  await sleep(SETTLE_MS);
  setAppState("background");
  mountApp(null);
  savePairing([DEAD_ROUTE]);
  await sleep(500);
  setAppState("active");
  const finish = watchJsThread();
  mountApp();
  const firstRowMs = await until("saved inbox", () => screenText().includes("Project 1"));
  return { firstRowMs, jsActiveMs: finish().activeMs };
}

async function resume(link: Link): Promise<Metrics> {
  await connect(link);
  await sleep(SETTLE_MS);
  setAppState("background");
  await sleep(LONG_ABSENCE_MS);
  resetTraffic();
  const startedAt = performance.now();
  setAppState("active");
  await until("resume", () => isOnline() && traffic.requests.includes("notifications.subscribe"));
  return { onlineMs: performance.now() - startedAt, megabytesDown: traffic.bytesDown / 1e6 };
}

/** Opens and closes Control Center, which iOS reports as `inactive`. */
async function glanceAway(link: Link): Promise<Metrics> {
  await connect(link);
  await sleep(SETTLE_MS);
  resetTraffic();
  setAppState("inactive");
  await sleep(300);
  setAppState("active");
  await sleep(SETTLE_MS);
  return { reconnects: traffic.connections, megabytesDown: traffic.bytesDown / 1e6 };
}

/** The home LAN address is saved first, but the phone is out and only the second route answers. */
async function awayFromHome(): Promise<Metrics> {
  const daemon = startDaemon(REMOTE, HEAVY);
  savePairing([DEAD_ROUTE, daemon.liveRoute]);
  mountApp();
  return { onlineMs: await until("connect", isOnline) };
}

/** Taps a notification with the app closed and waits for the newest message. */
async function openFromNotification(link: Link): Promise<Metrics> {
  const daemon = startDaemon(link, HEAVY);
  savePairing([daemon.liveRoute]);
  showThread(MAIN_THREAD_ID);
  mountApp();
  const latestMessageMs = await until("latest message", () =>
    isTextOnScreen(LATEST_MESSAGE_MARKER),
  );
  return { latestMessageMs, megabytesDown: traffic.bytesDown / 1e6 };
}

async function openThread(link: Link): Promise<Metrics> {
  await connect(link);
  await sleep(SETTLE_MS);
  resetHostWork();
  const finish = watchJsThread();
  const startedAt = performance.now();
  let commitsToLatest = 0;
  showThread(MAIN_THREAD_ID);
  await until("latest message", () => {
    commitsToLatest = hostWork.commits;
    return isTextOnScreen(LATEST_MESSAGE_MARKER);
  });
  const latestMessageMs = performance.now() - startedAt;
  const { activeMs } = finish();
  return { latestMessageMs, jsActiveMs: activeMs, commitsToLatest, nodesCreated: hostWork.created };
}

/** Follows a reply as it streams, 30 chunks a second. */
async function streamReply(): Promise<Metrics> {
  const { daemon } = await connect(LAN);
  showThread(MAIN_THREAD_ID);
  await until("latest message", () => isTextOnScreen(LATEST_MESSAGE_MARKER));
  await sleep(SETTLE_MS);
  const chunks = makeReplyChunks(120);
  resetHostWork();
  const startedAt = performance.now();
  const finish = watchJsThread();
  let offset = 0;
  for (const [index, text] of chunks.entries()) {
    daemon.broadcast({
      type: "delta",
      topic: `thread:${MAIN_THREAD_ID}`,
      delta: {
        kind: "text_delta",
        thread_id: MAIN_THREAD_ID,
        turn_id: `turn-${HEAVY.turns}`,
        message_id: "streamed",
        content_index: 0,
        offset,
        text,
      },
    });
    offset += text.length;
    await sleep(startedAt + (index + 1) * 33.3 - performance.now());
  }
  const wallMs = performance.now() - startedAt;
  const { activeMs, longestStallMs, stalledMs } = finish();
  return {
    jsBusyPercent: (activeMs / wallMs) * 100,
    longestStallMs,
    stalledPercent: (stalledMs / wallMs) * 100,
    updatesPerSecond: hostWork.commits / (wallMs / 1_000),
    nodesTouched: hostWork.created + hostWork.cloned,
  };
}

/** Agents working in the background change one thread's status at a time. */
async function backgroundActivity(withThreadOpen: boolean): Promise<Metrics> {
  const { daemon } = await connect(LAN);
  if (withThreadOpen) {
    showThread(MAIN_THREAD_ID);
    await until("latest message", () => isTextOnScreen(LATEST_MESSAGE_MARKER));
  }
  await sleep(SETTLE_MS);
  resetHostWork();
  databaseWork.bytesWritten = 0;
  widgetWork.updates = 0;
  const updates = 16;
  const startedAt = performance.now();
  const finish = watchJsThread();
  for (let index = 0; index < updates; index += 1) {
    const thread = makeThread(1 + (index % 6), HEAVY);
    daemon.broadcast({
      type: "event",
      topic: "threads",
      seq: 1_000 + index,
      event: {
        kind: "thread_updated",
        thread: { ...thread, status: index % 2 ? "idle" : "running", updatedAtMs: Date.now() },
      },
    });
    await sleep(startedAt + (index + 1) * 200 - performance.now());
  }
  await sleep(1_200);
  const { activeMs, longestStallMs } = finish();
  return {
    jsMsPerUpdate: activeMs / updates,
    longestStallMs,
    nodesTouched: hostWork.created + hostWork.cloned,
    megabytesWritten: databaseWork.bytesWritten / 1e6,
  };
}

const scenarios: Record<string, () => Promise<Metrics>> = {
  "cold-start-lan": () => coldStart(LAN),
  "cold-start-remote": () => coldStart(REMOTE),
  "saved-inbox": savedInbox,
  "resume-lan": () => resume(LAN),
  "resume-remote": () => resume(REMOTE),
  "glance-remote": () => glanceAway(REMOTE),
  "away-from-home": awayFromHome,
  "notification-remote": () => openFromNotification(REMOTE),
  "open-thread-lan": () => openThread(LAN),
  "stream-reply": streamReply,
  "background-activity-inbox": () => backgroundActivity(false),
  "background-activity-thread": () => backgroundActivity(true),
};

const scenario = scenarios[process.argv[2] ?? ""];
if (!scenario) throw new Error(`Choose a scenario: ${Object.keys(scenarios).join(", ")}`);
void scenario().then(
  (metrics) => {
    console.log(`RESULT ${JSON.stringify(metrics)}`);
    process.exit(0);
  },
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
