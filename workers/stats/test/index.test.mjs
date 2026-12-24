import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import worker from "../src/index.mjs";

const MIGRATION = new URL(
  "../../telemetry-ingest/migrations/0001_telemetry_events.sql",
  import.meta.url,
);
const NOW = "2026-12-24T08:00:00.000Z";
const FIRST_INSTALL = "a".repeat(64);
const SECOND_INSTALL = "b".repeat(64);

/** Runs the Worker's D1 calls against a real in-memory SQLite database. */
function createSqliteD1(events) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(MIGRATION, "utf8"));
  const insert = sqlite.prepare(
    `INSERT INTO telemetry_events (received_at, event_timestamp, event_name, distinct_id,
      app_version, os, arch, properties_json) VALUES (?, ?, ?, ?, ?, 'macos', 'aarch64', ?)`,
  );
  for (const { at, event, install, version = "0.3.5", properties = {} } of events) {
    insert.run(at, at, event, install, version, JSON.stringify(properties));
  }
  const prepare = (sql, args = []) => ({
    bind: (...boundArgs) => prepare(sql, boundArgs),
    all: () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare, batch: async (statements) => statements.map((statement) => statement.all()) };
}

function turn(at, install, properties) {
  return {
    at,
    install,
    event: "provider.turn.completed",
    properties: {
      provider_kind: "acp",
      agent_id: "codex-acp",
      model: "gpt",
      outcome: "completed",
      ...properties,
    },
  };
}

const EVENTS = [
  {
    at: "2026-12-01T10:00:00.000Z",
    event: "app.started",
    install: "0".repeat(64),
    version: "0.0.0-test",
  },
  {
    at: "2026-12-02T10:00:00.000Z",
    event: "app.started",
    install: FIRST_INSTALL,
    version: "0.1.0",
  },
  turn("2026-12-23T10:00:00.000Z", FIRST_INSTALL, {
    provider_kind: "claude_code",
    agent_id: "custom",
    model: "opus",
    duration_ms: 1000,
    cost_usd: 2.5,
    tool_call_count: 4,
    context_used_tokens: 50,
    context_window_tokens: 200,
  }),
  turn("2026-12-23T11:00:00.000Z", FIRST_INSTALL, {
    agent_id: "custom",
    duration_ms: 9000,
    context_used_tokens: 900,
    context_window_tokens: 200,
  }),
  turn("2026-12-22T07:00:00.000Z", SECOND_INSTALL, { duration_ms: 3000 }),
  // Today is not over, so this must not be published yet.
  turn("2026-12-24T07:00:00.000Z", SECOND_INSTALL, { duration_ms: 5 }),
  turn("2026-12-22T07:30:00.000Z", SECOND_INSTALL, {
    outcome: "failed",
    failure_class: "usage_limit",
    duration_ms: 1,
  }),
];

const RELEASES = [
  {
    tag_name: "v1",
    published_at: "2026-12-20T00:00:00Z",
    assets: [
      { name: "KingsCode.dmg", download_count: 3 },
      { name: "KingsCode.dmg.sig", download_count: 9 },
      { name: "KingsCode-setup.exe", download_count: 2 },
    ],
  },
  {
    tag_name: "beta",
    published_at: "2026-12-20T00:00:00Z",
    assets: [{ name: "latest.json", download_count: 50 }],
  },
];

/** Sets up the Worker over `events`; `github.isUp` decides whether GitHub answers. */
function createStatsSite(context, events) {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  context.mock.method(console, "error", () => {});
  const github = { isUp: true };
  context.mock.method(globalThis, "fetch", async (url) => {
    if (!github.isUp) return new Response("rate limited", { status: 403 });
    return Response.json(
      url.includes("/releases") ? RELEASES : { stargazers_count: 9, forks_count: 3 },
    );
  });
  const saved = new Map();
  const env = {
    DB: createSqliteD1(events),
    SNAPSHOTS: {
      get: async (name, type) => {
        const value = saved.get(name) ?? null;
        return type === "json" ? JSON.parse(value) : value;
      },
      put: async (name, value) => void saved.set(name, value),
    },
  };
  return {
    github,
    runDailyBatch: () => worker.scheduled({}, env),
    // Without the archive, so a visit that queried it would throw.
    visit: () =>
      worker.fetch(new Request("https://stats.kingscode.dev/stats.json"), { ...env, DB: null }),
  };
}

it("publishes complete days without test builds or install hashes", async (context) => {
  const site = createStatsSite(context, EVENTS);
  assert.equal((await site.visit()).status, 503);
  await site.runDailyBatch();
  const response = await site.visit();
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.doesNotMatch(body, /[0-9a-f]{64}/);
  const { lastDay, usage, daily, newInstalls, periods } = JSON.parse(body);
  assert.equal(lastDay, "2026-12-23");
  // A cost would be wrong here: agents report a running total, not a price per turn.
  assert.doesNotMatch(body, /cost/i);
  assert.deepEqual(usage, [
    {
      day: "2026-12-22",
      agent: "codex-acp",
      model: "gpt",
      turns: 2,
      completed: 1,
      interrupted: 0,
      usageLimited: 1,
      signInNeeded: 0,
      toolCalls: null,
      durationMs: 3001,
      contextShareSum: 0,
      contextTurns: 0,
    },
    {
      day: "2026-12-23",
      agent: "claude-code",
      model: "opus",
      turns: 1,
      completed: 1,
      interrupted: 0,
      usageLimited: 0,
      signInNeeded: 0,
      toolCalls: 4,
      durationMs: 1000,
      contextShareSum: 0.25,
      contextTurns: 1,
    },
    {
      day: "2026-12-23",
      agent: "custom",
      model: "gpt",
      turns: 1,
      completed: 1,
      interrupted: 0,
      usageLimited: 0,
      signInNeeded: 0,
      toolCalls: null,
      durationMs: 9000,
      // More tokens than the window holds, so it is left out.
      contextShareSum: 0,
      contextTurns: 0,
    },
  ]);
  assert.deepEqual(daily[0], { day: "2026-12-02", installs: 1, threads: 0, launches: 1 });
  assert.deepEqual(newInstalls, [
    { day: "2026-12-02", installs: 1 },
    { day: "2026-12-22", installs: 1 },
  ]);
  assert.equal(periods.all.activeInstalls, 2);
  // Each install counts once, on its latest version.
  assert.deepEqual(periods.all.builds, [{ version: "0.3.5", os: "macos", installs: 2 }]);
});

it("counts installers only and keeps the last GitHub numbers when it refuses", async (context) => {
  const site = createStatsSite(context, EVENTS);
  const expected = {
    stars: 9,
    forks: 3,
    releases: [{ tag: "v1", publishedAt: "2026-12-20T00:00:00Z", macos: 3, windows: 2, linux: 0 }],
  };
  await site.runDailyBatch();
  assert.deepEqual((await (await site.visit()).json()).github, expected);
  site.github.isUp = false;
  await site.runDailyBatch();
  assert.deepEqual((await (await site.visit()).json()).github, expected);
});

it("publishes an empty archive while GitHub is down", async (context) => {
  const site = createStatsSite(context, []);
  site.github.isUp = false;
  await site.runDailyBatch();
  const { github, periods } = await (await site.visit()).json();
  assert.equal(github, null);
  assert.equal(periods.all.activeInstalls, 0);
});
