/**
 * Names, colors and arithmetic for the usage rows published by `workers/stats`: one row per day,
 * agent and model. Colors belong to the agent or model, so filtering never repaints what is left.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MODELS_WITH_COLOR = 7;
const OTHER_COLOR = "--series-other";

/** In stacking order, which is the order the colors were checked in for color blindness. */
export const AGENTS = [
  { key: "claude-code", name: "Claude Code", logo: "claude.svg", color: "--series-1" },
  { key: "codex-acp", name: "Codex", logo: "codex.svg", color: "--series-2" },
  { key: "antigravity-acp", name: "Antigravity", logo: "antigravity.png", color: "--series-3" },
  { key: "opencode", name: "OpenCode", logo: "opencode.svg", color: "--series-4" },
  { key: "subq", name: "SubQ", color: "--series-5" },
  { key: "custom", name: "Custom agents", color: "--series-6" },
  { key: "cursor", name: "Cursor", color: "--series-7" },
  { key: "other", name: "Other agents", color: OTHER_COLOR, hasSwatch: true },
];
const AGENT_KEYS = new Set(AGENTS.map(({ key }) => key));

const WORD_NAMES = {
  gpt: "GPT",
  glm: "GLM",
  deepseek: "DeepSeek",
  subq: "SubQ",
  opus: "Opus",
};
const MODEL_LOGOS = [
  [/^claude/, "claude.svg"],
  [/^gpt/, "codex.svg"],
  [/^gemini/, "gemini.png"],
];

/** Drops provider prefixes and effort suffixes: `opencode/gpt-6.2-sol/high` is `gpt-6.2-sol`. */
export function cleanModelSlug(model) {
  const slug = (model ?? "unknown")
    .replace(/\/(minimal|low|medium|high|xhigh|max)$/, "")
    .replace(/^.*\//, "")
    .replace(/-(minimal|low|medium|high|xhigh|max|free)$/, "");
  return /^(opus|sonnet|haiku|fable)$/.test(slug) ? `claude-${slug}` : slug;
}

/** `gpt-6.3-astra` reads "GPT-6.3 Astra" and `claude-opus-5-5` reads "Claude Opus 5.5". */
export function formatModelName(slug) {
  if (slug === "default") return "Agent default";
  if (slug === "custom") return "Unlisted model";
  return slug
    .replace(/(\d)-(\d)(?=-|$)/g, "$1.$2")
    .split("-")
    .map((word) => WORD_NAMES[word] ?? word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
    .replace(/^GPT /, "GPT-");
}

/** The most used models of all time, each with its own color, then one entry for the rest. */
export function listModels(usage) {
  const turnsBySlug = new Map();
  for (const { model, turns } of usage) {
    const slug = cleanModelSlug(model);
    turnsBySlug.set(slug, (turnsBySlug.get(slug) ?? 0) + turns);
  }
  const slugs = [...turnsBySlug].sort((left, right) => right[1] - left[1]).map(([slug]) => slug);
  const models = slugs.slice(0, MODELS_WITH_COLOR).map((slug, index) => ({
    key: slug,
    name: formatModelName(slug),
    logo: MODEL_LOGOS.find(([pattern]) => pattern.test(slug))?.[1],
    color: `--series-${index + 1}`,
  }));
  const restCount = slugs.length - models.length;
  return restCount > 0
    ? [
        ...models,
        { key: "other", name: `${restCount} other models`, color: OTHER_COLOR, hasSwatch: true },
      ]
    : models;
}

export const agentKeyOf = ({ agent }) => (AGENT_KEYS.has(agent) ? agent : "other");

export function modelKeyReader(models) {
  const keys = new Set(models.map(({ key }) => key));
  return ({ model }) => {
    const slug = cleanModelSlug(model);
    return keys.has(slug) ? slug : "other";
  };
}

/** Every UTC day from `firstDay` through `lastDay`, so days without events still show. */
export function listDays(firstDay, lastDay) {
  const days = [];
  for (let time = Date.parse(firstDay); time <= Date.parse(lastDay); time += DAY_MS) {
    days.push(new Date(time).toISOString().slice(0, 10));
  }
  return days;
}

/** The days of a period ending on `lastDay`, never starting before the first recorded day. */
export function listPeriodDays(period, firstDay, lastDay) {
  if (period === "all") return listDays(firstDay, lastDay);
  const start = new Date(Date.parse(lastDay) - (period - 1) * DAY_MS).toISOString().slice(0, 10);
  return listDays(start > firstDay ? start : firstDay, lastDay);
}

export function sumRows(rows, field) {
  return rows.reduce((total, row) => total + (row[field] ?? 0), 0);
}

/** Adds up `field` per day and series: `[{ day, values: { [seriesKey]: number } }]`. */
export function groupByDay(rows, days, keyOf, field) {
  const points = new Map(days.map((day) => [day, {}]));
  for (const row of rows) {
    const values = points.get(row.day);
    if (values) values[keyOf(row)] = (values[keyOf(row)] ?? 0) + (row[field] ?? 0);
  }
  return days.map((day) => ({ day, values: points.get(day) }));
}

/** Share of `key` among all series over `points`, or null when nothing was recorded. */
export function shareOf(points, key) {
  let part = 0;
  let whole = 0;
  for (const { values } of points) {
    part += values[key] ?? 0;
    for (const value of Object.values(values)) whole += value;
  }
  return whole > 0 ? part / whole : null;
}

/** Averages and rates over `rows`. Each is null when no turn reported what it needs. */
export function summarize(rows) {
  const turns = sumRows(rows, "turns");
  const contextTurns = sumRows(rows, "contextTurns");
  const perTurn = (field) => (turns > 0 ? sumRows(rows, field) / turns : null);
  return {
    turns,
    toolCallsPerTurn: perTurn("toolCalls"),
    durationMsPerTurn: perTurn("durationMs"),
    completed: perTurn("completed"),
    interrupted: perTurn("interrupted"),
    usageLimited: perTurn("usageLimited"),
    contextUsed: contextTurns > 0 ? sumRows(rows, "contextShareSum") / contextTurns : null,
  };
}
