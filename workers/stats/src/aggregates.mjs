/**
 * Aggregate queries over the telemetry archive for the public dashboard in `apps/stats`.
 *
 * Everything returned here is published. Only counts and sums across installs may leave this
 * module: no install hash, no raw event, and no figure that singles out one install.
 *
 * `cost_usd` is left out on purpose. Agents report a running total for the session, so adding it up
 * per turn counts the same money many times over. Token counts are never sent by the app.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const PERIOD_DAYS = [7, 14, 30];

// Builds named like `0.0.0-test` come from checking the pipeline, not from anyone using KingsCode.
const EVENTS = `FROM telemetry_events
  WHERE IFNULL(app_version, '') NOT LIKE '%-test'
    AND event_timestamp >= ?1 AND event_timestamp < ?2`;
const DAY = "substr(event_timestamp, 1, 10)";

const property = (name) => `json_extract(properties_json, '$.${name}')`;

// User-named agents arrive as "custom", but the built-in Claude Code and SubQ drivers still
// identify what ran.
const AGENT = `CASE
  WHEN ${property("agent_id")} <> 'custom' THEN ${property("agent_id")}
  WHEN ${property("provider_kind")} = 'claude_code' THEN 'claude-code'
  WHEN ${property("provider_kind")} = 'subq' THEN 'subq'
  ELSE 'custom' END`;

// Some agents report more tokens than their window holds, which says nothing about how full it was.
const CONTEXT_SHARE = `CASE
  WHEN ${property("context_used_tokens")} BETWEEN 1 AND ${property("context_window_tokens")}
  THEN 1.0 * ${property("context_used_tokens")} / ${property("context_window_tokens")} END`;

/** One row per day, agent and model, so the page can add up any period and selection itself. */
const USAGE = `SELECT ${DAY} AS day, ${AGENT} AS agent, ${property("model")} AS model,
    COUNT(*) AS turns,
    SUM(${property("outcome")} = 'completed') AS completed,
    SUM(${property("outcome")} = 'interrupted') AS interrupted,
    SUM(IFNULL(${property("failure_class")}, '') = 'usage_limit') AS usageLimited,
    SUM(IFNULL(${property("failure_class")}, '') = 'auth_required') AS signInNeeded,
    SUM(${property("tool_call_count")}) AS toolCalls,
    SUM(${property("duration_ms")}) AS durationMs,
    ROUND(SUM(IFNULL(${CONTEXT_SHARE}, 0)), 3) AS contextShareSum,
    COUNT(${CONTEXT_SHARE}) AS contextTurns
  ${EVENTS} AND event_name = 'provider.turn.completed'
  GROUP BY 1, 2, 3 ORDER BY 1`;

const DAILY = `SELECT ${DAY} AS day, COUNT(DISTINCT distinct_id) AS installs,
    SUM(event_name = 'thread.created') AS threads,
    SUM(event_name = 'app.started') AS launches
  ${EVENTS} GROUP BY 1 ORDER BY 1`;

const NEW_INSTALLS = `SELECT day, COUNT(*) AS installs FROM (
    SELECT MIN(${DAY}) AS day ${EVENTS} GROUP BY distinct_id)
  GROUP BY 1 ORDER BY 1`;

const ACTIVE_INSTALLS = `SELECT COUNT(DISTINCT distinct_id) AS installs ${EVENTS}`;

const FEATURES = `SELECT ${property("feature")} AS feature, COUNT(*) AS uses,
    COUNT(DISTINCT distinct_id) AS installs
  ${EVENTS} AND event_name = 'feature.used' GROUP BY 1 ORDER BY 2 DESC`;

// SQLite takes the other columns from the row holding MAX(id), so each install counts once, on the
// version it ran last.
const BUILDS = `SELECT version, os, COUNT(*) AS installs FROM (
    SELECT app_version AS version, os, MAX(id) ${EVENTS} GROUP BY distinct_id)
  GROUP BY 1, 2 ORDER BY 3 DESC`;

/**
 * Reads everything the dashboard shows for the complete UTC days before `today` (`YYYY-MM-DD`).
 * Distinct installs cannot be added up from days, so those come per period.
 */
export async function readStats(db, today) {
  const periods = [...PERIOD_DAYS, "all"];
  const bindSince = (sql, since) => db.prepare(sql).bind(since, today);
  const results = await db.batch([
    ...[USAGE, DAILY, NEW_INSTALLS].map((sql) => bindSince(sql, "")),
    ...periods.flatMap((days) => {
      const since =
        days === "all"
          ? ""
          : new Date(Date.parse(today) - days * DAY_MS).toISOString().slice(0, 10);
      return [ACTIVE_INSTALLS, FEATURES, BUILDS].map((sql) => bindSince(sql, since));
    }),
  ]);
  const [usage, daily, newInstalls, ...perPeriod] = results.map((result) => result.results);
  return {
    lastDay: new Date(Date.parse(today) - DAY_MS).toISOString().slice(0, 10),
    usage,
    daily,
    newInstalls,
    periods: Object.fromEntries(
      periods.map((days, index) => {
        const [[{ installs }], features, builds] = perPeriod.slice(index * 3, index * 3 + 3);
        return [days, { activeInstalls: installs, features, builds }];
      }),
    ),
  };
}
