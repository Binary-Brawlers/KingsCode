import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareReports,
  findAppPid,
  groupProcesses,
  parseCpuTime,
  parseProcStat,
  parsePs,
  parseWebReport,
  summarizeSamples,
} from "./workspace-performance.mjs";

const MB = 1024 * 1024;

test("reads process counters on macOS and Linux", () => {
  assert.equal(parseCpuTime("123:04.50"), 7384.5);
  assert.equal(parseCpuTime("1-02:03:04"), 93_784);
  const [app] = parsePs(
    "  42     1  2048   0:01.25 /Applications/Kings Code.app/Contents/MacOS/kingscode-desktop\n",
  );
  assert.equal(app.name, "kingscode-desktop");
  assert.equal(app.cpuSeconds, 1.25);
  assert.equal(app.memoryBytes, 2 * MB);
  // Fields 3-24 of proc(5), with a name that contains the delimiters.
  const stat = "7 (a) b (c) S 3 7 7 0 -1 0 0 0 0 0 150 50 0 0 20 0 1 0 999 0 256 0";
  assert.deepEqual(parseProcStat(stat, { ticksPerSecond: 100, pageSize: 4096 }), {
    pid: 7,
    ppid: 3,
    id: "7:999",
    name: "a) b (c",
    cpuSeconds: 2,
    memoryBytes: MB,
  });
});

test("groups the app tree and only adds detached WebKit helpers on request", () => {
  const processes = [
    { pid: 10, ppid: 1, name: "kingscode-deskt" },
    { pid: 11, ppid: 10, name: "WebKitWebProcess" },
    { pid: 12, ppid: 10, name: "claude" },
    { pid: 13, ppid: 12, name: "node" },
    { pid: 20, ppid: 1, name: "com.apple.WebKit.WebContent" },
    { pid: 30, ppid: 1, name: "kingscode" },
  ];
  const root = findAppPid(processes);
  assert.equal(root, 10);
  const { members, detachedWebKit } = groupProcesses(processes, root);
  assert.deepEqual(
    members.map(({ pid, group }) => [pid, group]),
    [
      [10, "app"],
      [11, "webview"],
      [12, "tools"],
      [13, "tools"],
    ],
  );
  assert.equal(detachedWebKit, 1);
  assert.equal(groupProcesses(processes, root, true).members.length, 5);
  const second = { pid: 40, ppid: 1, name: "kingscode-deskt" };
  assert.throws(() => findAppPid([...processes, second]), /10, 40/);
});

test("charges CPU to the interval and includes processes that start mid-run", () => {
  const app = { id: "app", group: "app", memoryBytes: 100 * MB };
  const tool = { id: "tool", group: "tools", cpuSeconds: 1, memoryBytes: 50 * MB };
  const metrics = summarizeSamples([
    { seconds: 0, members: [{ ...app, cpuSeconds: 500 }] },
    { seconds: 2, members: [{ ...app, cpuSeconds: 501 }, tool] },
    { seconds: 4, members: [{ ...app, cpuSeconds: 501 }] },
  ]);
  assert.equal(metrics["app.cpuPercent"], 25);
  assert.equal(metrics["app.cpuPeakPercent"], 50);
  assert.equal(metrics["total.cpuPercent"], 50);
  assert.equal(metrics["total.memoryPeakMB"], 150);
  assert.equal(metrics["total.memoryEndMB"], 100);
});

test("rejects a skipped browser profile and mismatched reports", () => {
  assert.deepEqual(parseWebReport('noise\nWORKSPACE_PERFORMANCE {"Resize.layouts":1}\n'), {
    "Resize.layouts": 1,
  });
  assert.throws(() => parseWebReport("1 skipped"), /no report/);
  const web = { kind: "web", metrics: { "Idle.fps": 50 } };
  assert.equal(
    compareReports(web, { ...web, metrics: { "Idle.fps": 60 } })["Idle.fps"]["change %"],
    20,
  );
  assert.throws(() => compareReports(web, { ...web, kind: "native" }), /different kind/);
});
