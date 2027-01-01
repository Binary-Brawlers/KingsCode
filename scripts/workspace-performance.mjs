#!/usr/bin/env node
// Measures workspace performance locally. See docs/ui-performance.md.
// Reports hold numbers and the platform only: no paths, command lines, titles or process names.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPORT_MARKER = "WORKSPACE_PERFORMANCE ";
const MB = 1024 * 1024;
const USAGE = `Usage:
  node scripts/workspace-performance.mjs web [--runs 3] [--out report.json]
  node scripts/workspace-performance.mjs native [--pid PID] [--seconds 30] [--interval 1]
                                                [--include-webkit] [--out report.json]
  node scripts/workspace-performance.mjs compare before.json after.json`;

const round = (value) => Math.round(value * 100) / 100;

export function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function parseWebReport(output) {
  const line = output.split("\n").find((entry) => entry.includes(REPORT_MARKER));
  if (!line) throw new Error("The browser profile printed no report. Was it skipped?");
  return JSON.parse(line.slice(line.indexOf(REPORT_MARKER) + REPORT_MARKER.length));
}

/** `[[DD-]HH:]MM:SS[.cc]` from ps, in seconds. */
export function parseCpuTime(text) {
  const [clock, days = "0"] = text.trim().split("-").reverse();
  return Number(days) * 86_400 + clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

export function parsePs(output) {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) return [];
    const [, pid, ppid, rssKb, cpu, command] = match;
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        id: pid,
        name: path.posix.basename(command),
        cpuSeconds: parseCpuTime(cpu),
        memoryBytes: Number(rssKb) * 1024,
      },
    ];
  });
}

/** Parses /proc/PID/stat. The command name can itself contain spaces and parentheses. */
export function parseProcStat(stat, { ticksPerSecond, pageSize }) {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  const pid = Number(stat.slice(0, open));
  const fields = stat.slice(close + 2).split(" ");
  return {
    pid,
    ppid: Number(fields[1]),
    // The start time tells a reused pid apart from the original process.
    id: `${pid}:${fields[19]}`,
    name: stat.slice(open + 1, close),
    cpuSeconds: (Number(fields[11]) + Number(fields[12])) / ticksPerSecond,
    memoryBytes: Number(fields[21]) * pageSize,
  };
}

function createProcessReader() {
  if (process.platform === "darwin") {
    return () =>
      parsePs(
        execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time=,comm="], {
          encoding: "utf8",
          env: { ...process.env, LC_ALL: "C" },
          maxBuffer: 16 * MB,
        }),
      );
  }
  if (process.platform !== "linux") throw new Error("Native monitoring supports Linux and macOS.");
  const getconf = (name) => Number(execFileSync("getconf", [name], { encoding: "utf8" }));
  const units = { ticksPerSecond: getconf("CLK_TCK"), pageSize: getconf("PAGESIZE") };
  return () =>
    fs.readdirSync("/proc").flatMap((entry) => {
      if (!/^\d+$/.test(entry)) return [];
      try {
        return [parseProcStat(fs.readFileSync(`/proc/${entry}/stat`, "utf8"), units)];
      } catch {
        return []; // The process exited while we were listing.
      }
    });
}

/**
 * PSS splits shared pages between processes, so WebKit's libraries are not counted repeatedly.
 * Returns null when the kernel hides it, and 0 for a process that has just exited.
 */
function readPss(pid) {
  try {
    const match = /^Pss:\s+(\d+) kB/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    return match ? Number(match[1]) * 1024 : 0;
  } catch (error) {
    return fs.existsSync("/proc/self/smaps_rollup") && ["ENOENT", "ESRCH"].includes(error.code)
      ? 0
      : null;
  }
}

// Linux truncates process names to 15 characters.
const isApp = (name) => name.startsWith("kingscode-deskt");
const isWebKit = (name) => /^(WebKit|com\.apple\.WebKit)/.test(name);

export function findAppPid(processes, requested) {
  if (requested !== undefined) {
    if (!processes.some(({ pid }) => pid === requested)) {
      throw new Error(`Process ${requested} is not running.`);
    }
    return requested;
  }
  const apps = processes.filter(({ name }) => isApp(name));
  const roots = apps.filter(({ ppid }) => !apps.some(({ pid }) => pid === ppid));
  if (roots.length === 1) return roots[0].pid;
  throw new Error(
    roots.length
      ? `Several KingsCode apps are running. Pass --pid with one of: ${roots.map(({ pid }) => pid).join(", ")}`
      : "KingsCode desktop is not running. Start it first, or pass --pid.",
  );
}

/** Groups the app's process tree into app, webview and tools (agents, terminals, helpers). */
export function groupProcesses(processes, rootPid, includeWebKit = false) {
  const children = Map.groupBy(processes, ({ ppid }) => ppid);
  const root = processes.find(({ pid }) => pid === rootPid);
  const members = new Map(root ? [[rootPid, root]] : []);
  for (const parent of members.values()) {
    for (const child of children.get(parent.pid) ?? []) members.set(child.pid, child);
  }
  // macOS starts WebKit helpers from launchd, so the process tree cannot tell whose they are.
  const detached = processes.filter(({ pid, name }) => isWebKit(name) && !members.has(pid));
  if (includeWebKit) for (const entry of detached) members.set(entry.pid, entry);
  return {
    detachedWebKit: detached.length,
    members: [...members.values()].map((entry) => ({
      ...entry,
      group:
        entry.pid === rootPid || isApp(entry.name)
          ? "app"
          : isWebKit(entry.name)
            ? "webview"
            : "tools",
    })),
  };
}

/** CPU is a percentage of one core. `samples` are `{ seconds, members }` in time order. */
export function summarizeSamples(samples) {
  const seen = new Map();
  const series = {};
  samples.forEach(({ seconds, members }, index) => {
    const totals = {};
    for (const group of ["app", "webview", "tools", "total"]) totals[group] = { cpu: 0, memory: 0 };
    for (const { id, group, cpuSeconds, memoryBytes } of members) {
      // A process that starts mid-run is charged from its start.
      const used = index === 0 ? 0 : Math.max(0, cpuSeconds - (seen.get(id) ?? 0));
      seen.set(id, cpuSeconds);
      for (const total of [totals[group], totals.total]) {
        total.cpu += used;
        total.memory += memoryBytes;
      }
    }
    const elapsed = index === 0 ? 0 : seconds - samples[index - 1].seconds;
    for (const [group, { cpu, memory }] of Object.entries(totals)) {
      (series[group] ??= []).push({ cpu, elapsed, memory });
    }
  });
  const metrics = {};
  for (const [group, entries] of Object.entries(series)) {
    const intervals = entries.slice(1);
    const elapsed = intervals.reduce((sum, entry) => sum + entry.elapsed, 0);
    const cpu = intervals.reduce((sum, entry) => sum + entry.cpu, 0);
    metrics[`${group}.cpuPercent`] = round((100 * cpu) / elapsed);
    metrics[`${group}.cpuPeakPercent`] = round(
      Math.max(...intervals.map((entry) => (100 * entry.cpu) / entry.elapsed)),
    );
    metrics[`${group}.memoryStartMB`] = round(entries[0].memory / MB);
    metrics[`${group}.memoryEndMB`] = round(entries.at(-1).memory / MB);
    metrics[`${group}.memoryPeakMB`] = round(Math.max(...entries.map((e) => e.memory)) / MB);
  }
  return metrics;
}

function positive(name, value) {
  const number = Number(value);
  if (!(Number.isFinite(number) && number > 0)) throw new Error(`--${name} must be above zero.`);
  return number;
}

function runBrowserProfile() {
  const args = ["--filter", "@kingscode/web", "test:browser"];
  args.push(
    "src/components/Sidebar.drag.browser.test.tsx",
    "-t",
    "profiles workspace interactions",
  );
  args.push("--reporter=verbose", "--maxWorkers=1");
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", args, {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`The browser profile failed (exit ${code}).`));
    });
  });
}

async function measureWeb({ runs: requested }) {
  const count = positive("runs", requested ?? 3);
  if (!Number.isInteger(count)) throw new Error("--runs must be a whole number.");
  const runs = [];
  for (let i = 0; i < count; i++) runs.push(parseWebReport(await runBrowserProfile()));
  const metrics = Object.fromEntries(
    Object.keys(runs[0]).map((key) => [key, round(median(runs.map((run) => run[key])))]),
  );
  return { kind: "web", metrics, runs };
}

async function measureNative(options) {
  const seconds = positive("seconds", options.seconds ?? 30);
  const interval = positive("interval", options.interval ?? 1);
  if (interval > seconds) throw new Error("--interval cannot exceed --seconds.");
  const includeWebKit = options["include-webkit"] ?? false;
  const readProcesses = createProcessReader();
  const requested = options.pid === undefined ? undefined : positive("pid", options.pid);
  const rootPid = findAppPid(readProcesses(), requested);
  let rootId;
  let stopped = false;
  let detachedWebKit = 0;
  const onInterrupt = () => {
    stopped = true;
  };
  process.once("SIGINT", onInterrupt);
  console.error(`Sampling KingsCode for ${seconds} s. Press Ctrl+C to finish early.`);
  const samples = [];
  const start = performance.now();
  while (true) {
    const processes = readProcesses();
    const at = (performance.now() - start) / 1000;
    const grouped = groupProcesses(processes, rootPid, includeWebKit);
    const root = grouped.members.find(({ pid }) => pid === rootPid);
    rootId ??= root?.id;
    if (!root || root.id !== rootId) throw new Error("KingsCode exited during the measurement.");
    detachedWebKit = Math.max(detachedWebKit, grouped.detachedWebKit);
    const members = grouped.members.map((entry) => {
      const pss = process.platform === "linux" ? readPss(entry.pid) : null;
      return { ...entry, rss: entry.memoryBytes, pss };
    });
    samples.push({ seconds: at, members });
    if (samples.length > 1 && (stopped || at >= seconds)) break;
    await sleep(Math.max(50, Math.min(interval, seconds - at) * 1000));
  }
  process.off("SIGINT", onInterrupt);
  // Mixing PSS and RSS would show a memory change that never happened.
  const usesPss = samples.every(({ members }) => members.every(({ pss }) => pss !== null));
  const metrics = summarizeSamples(
    samples.map(({ seconds: at, members }) => ({
      seconds: at,
      members: members.map((entry) => ({
        ...entry,
        memoryBytes: usesPss ? entry.pss : entry.rss,
      })),
    })),
  );
  if (process.platform === "darwin" && !includeWebKit && detachedWebKit > 0) {
    console.error(
      `Left out ${detachedWebKit} WebKit processes that may belong to KingsCode. Quit Safari and other WebKit apps, then pass --include-webkit to count them.`,
    );
  }
  return {
    kind: "native",
    memory: usesPss ? "pss" : "rss",
    includeWebKit,
    seconds: round(samples.at(-1).seconds),
    metrics,
  };
}

export function compareReports(before, after) {
  for (const key of ["kind", "platform", "arch", "cpus", "memory", "includeWebKit"]) {
    if (before[key] !== after[key]) {
      throw new Error(`Cannot compare reports with different ${key} values.`);
    }
  }
  const rows = {};
  for (const key of new Set([...Object.keys(before.metrics), ...Object.keys(after.metrics)])) {
    const [from, to] = [before.metrics[key], after.metrics[key]];
    const known = from !== undefined && to !== undefined;
    rows[key] = {
      before: from ?? "n/a",
      after: to ?? "n/a",
      change: known ? round(to - from) : "n/a",
      "change %": known && from !== 0 ? round((100 * (to - from)) / Math.abs(from)) : "n/a",
    };
  }
  return rows;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      runs: { type: "string" },
      pid: { type: "string" },
      seconds: { type: "string" },
      interval: { type: "string" },
      "include-webkit": { type: "boolean" },
      out: { type: "string" },
    },
  });
  const [command, ...files] = positionals;
  if (values.help) return console.log(USAGE);
  if (command === "compare" && files.length === 2) {
    const [before, after] = files.map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
    return console.table(compareReports(before, after));
  }
  if (!["web", "native"].includes(command) || files.length) throw new Error(USAGE);
  if (values.out && fs.existsSync(values.out)) {
    throw new Error("The --out file already exists. Choose another name to keep the old report.");
  }
  const result = await (command === "web" ? measureWeb(values) : measureNative(values));
  const report = {
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    ...result,
  };
  console.table(report.metrics);
  if (values.out) fs.writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
