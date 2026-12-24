/**
 * KingsCode stats: draws the one file that `workers/stats` publishes each day. It holds every
 * period, so tabs and filters only recompute what is already here.
 */

import { createElement, createStackChart, hideTooltip, setSeriesColor } from "./charts.js";
import {
  AGENTS,
  agentKeyOf,
  groupByDay,
  listModels,
  listPeriodDays,
  modelKeyReader,
  shareOf,
  summarize,
  sumRows,
} from "./usage.js";

const HOUR_MS = 60 * 60 * 1000;

const count = new Intl.NumberFormat("en-US");
const shortDay = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const formatCount = (value) => count.format(Math.round(value));
const formatHours = (milliseconds) => {
  const hours = milliseconds / HOUR_MS;
  return `${hours > 0 && hours < 10 ? hours.toFixed(1) : formatCount(hours)}h`;
};
const formatDay = (day) => shortDay.format(new Date(day));

function formatPercent(share) {
  if (share === null) return "–";
  const percent = 100 * share;
  return percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
}

function formatDuration(milliseconds) {
  if (milliseconds === null) return "–";
  const seconds = Math.round(milliseconds / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const MEASURES = {
  turns: { name: "Turns", format: formatCount },
  toolCalls: { name: "Tool calls", format: formatCount },
  durationMs: { name: "Agent time", format: formatHours },
};

const RATES = [
  {
    name: "Tool calls per turn",
    read: ({ toolCallsPerTurn: value }) => (value === null ? "–" : value.toFixed(1)),
  },
  { name: "Average turn", read: ({ durationMsPerTurn }) => formatDuration(durationMsPerTurn) },
  { name: "Context window used", read: ({ contextUsed }) => formatPercent(contextUsed) },
  { name: "Completed", read: ({ completed }) => formatPercent(completed) },
  { name: "Stopped by the user", read: ({ interrupted }) => formatPercent(interrupted) },
  { name: "Hit a usage limit", read: ({ usageLimited }) => formatPercent(usageLimited) },
];

const OUTCOMES = [
  { key: "completed", name: "Completed", color: "--series-2" },
  { key: "interrupted", name: "Stopped by the user", color: "--series-other" },
  { key: "usageLimited", name: "Hit a usage limit", color: "--series-4" },
  { key: "signInNeeded", name: "Sign-in needed", color: "--series-5" },
  { key: "failed", name: "Failed for another reason", color: "--critical" },
];

const RIVALS = AGENTS.slice(0, 3);
const MATCHUPS = {
  all: { name: "All three", agents: RIVALS },
  "claude-codex": { name: "Claude Code vs Codex", agents: [RIVALS[0], RIVALS[1]] },
  "claude-antigravity": { name: "Claude Code vs Antigravity", agents: [RIVALS[0], RIVALS[2]] },
  "codex-antigravity": { name: "Codex vs Antigravity", agents: [RIVALS[1], RIVALS[2]] },
};

const SYSTEMS = [
  { key: "macos", name: "macOS", color: "--series-2" },
  { key: "windows", name: "Windows", color: "--series-1" },
  { key: "linux", name: "Linux", color: "--series-3" },
];

const FEATURE_NAMES = {
  checkpoint_rollback: "Checkpoint rollback",
  git_commit: "Git commit",
  git_push: "Git push",
  pr_created: "Pull request created",
  pr_checkout: "Pull request checked out",
  preview_opened: "Preview opened",
  terminal_opened: "Terminal opened",
  usage_limit_auto_resume: "Auto-resume after a usage limit",
};

const byId = (id) => document.getElementById(id);

const state = {
  period: "all",
  measure: "turns",
  scale: "share",
  matchup: "all",
  // Keys the visitor switched off, per view, so a model that appears later starts switched on.
  hidden: { agents: new Set(), models: new Set() },
};

/** The published file, and what is derived from it once. */
let snapshot = null;
let models = [];

const plural = (value, noun) => `${formatCount(value)} ${noun}${value === 1 ? "" : "s"}`;

function createLogo({ name, logo }) {
  if (!logo) return createElement("span", "logo letter", name.charAt(0));
  const image = createElement("img", "logo");
  image.src = `assets/${logo}`;
  image.alt = "";
  // These two are drawn in near-black and need inverting on the dark theme.
  if (logo === "codex.svg" || logo === "opencode.svg") image.classList.add("ink");
  return image;
}

/** The logo of an agent or model, or a color key for anything else that a chart draws. */
function createMark(series) {
  if (series.isPlain) return "";
  return series.hasSwatch
    ? setSeriesColor(createElement("i", "swatch"), series.color)
    : createLogo(series);
}

/** A row of choices where exactly one is on. `options` is `{ [value]: { name } }`. */
function createSwitch(label, stateKey, options) {
  const group = createElement("div", "switch");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  for (const [value, { name }] of Object.entries(options)) {
    const button = createElement("button", "", name);
    button.type = "button";
    button.dataset.control = `${stateKey}-${value}`;
    button.setAttribute("aria-pressed", String(state[stateKey] === value));
    button.addEventListener("click", () => {
      state[stateKey] = value;
      renderView();
    });
    group.append(button);
  }
  return group;
}

const createScaleSwitch = () =>
  createSwitch("Scale", "scale", { share: { name: "Share" }, amount: { name: "Total" } });

function createViewHead(title, note, ...controls) {
  return createElement(
    "header",
    "view-head",
    createElement("div", "", createElement("h2", "", title), createElement("p", "note", note)),
    createElement("div", "controls", ...controls),
  );
}

const createEmptyNote = (text) => createElement("p", "empty", text);

/**
 * Ranked rows with a bar each. `whole` is what a full bar stands for, the largest row by default.
 * With `onToggle`, every row is a button that switches its series on or off in the chart beside it.
 */
function createRanking(title, items, { whole, onToggle } = {}) {
  const fullBar = whole ?? Math.max(...items.map(({ size }) => size), 0);
  const rows = items.map(({ series, size, value, detail, isOff }) => {
    const bar = setSeriesColor(createElement("i", "bar"), series.color);
    bar.style.width = `${fullBar > 0 ? (100 * size) / fullBar : 0}%`;
    const row = createElement(
      onToggle ? "button" : "div",
      series.isPlain ? "rank plain" : "rank",
      createMark(series),
      createElement("span", "rank-name", series.name),
      createElement("span", "rank-value", value),
      createElement("span", "rank-detail", detail ?? ""),
      createElement("span", "track", bar),
    );
    if (onToggle) {
      row.type = "button";
      row.dataset.control = `rank-${series.key}`;
      row.setAttribute("aria-pressed", String(!isOff));
      row.addEventListener("click", () => onToggle(series.key));
    }
    return createElement("li", "", row);
  });
  return createElement(
    "div",
    "ranking",
    createElement("h3", "", title),
    createElement("ol", "", ...rows),
  );
}

function createRates(rows) {
  const summary = summarize(rows);
  return createElement(
    "dl",
    "rates",
    ...RATES.map(({ name, read }) =>
      createElement(
        "div",
        "",
        createElement("dt", "", name),
        createElement("dd", "", read(summary)),
      ),
    ),
  );
}

function readPeriod() {
  const days = listPeriodDays(state.period, snapshot.daily[0].day, snapshot.lastDay);
  const included = new Set(days);
  return { days, rows: snapshot.usage.filter(({ day }) => included.has(day)) };
}

const toChartPoints = (points) =>
  points.map(({ day, values }) => ({ label: formatDay(day), values }));

/** Percentage points gained from the first half of the period to the second, as "+3.2 pts". */
function describeChange(points, key) {
  const middle = Math.floor(points.length / 2);
  const before = shareOf(points.slice(0, middle), key);
  const after = shareOf(points.slice(middle), key);
  if (before === null || after === null) return "";
  const change = 100 * (after - before);
  return `${change < 0 ? "−" : "+"}${Math.abs(change).toFixed(1)} pts`;
}

function createUsageView(kind, title, seriesList, keyOf) {
  const { days, rows } = readPeriod();
  const measure = MEASURES[state.measure];
  const hidden = state.hidden[kind];
  const everyPoint = groupByDay(rows, days, keyOf, state.measure);
  const present = seriesList.filter(({ key }) => everyPoint.some(({ values }) => values[key] > 0));
  const shownRows = rows.filter((row) => !hidden.has(keyOf(row)));
  const shownPoints = groupByDay(shownRows, days, keyOf, state.measure);
  const shownSeries = present.filter(({ key }) => !hidden.has(key));

  const totalOf = (key) =>
    sumRows(
      rows.filter((row) => keyOf(row) === key),
      state.measure,
    );
  const ranking = present
    .map((series) => {
      const isOff = hidden.has(series.key);
      const share = isOff ? null : shareOf(shownPoints, series.key);
      const total = totalOf(series.key);
      return {
        series,
        isOff,
        size: isOff ? 0 : total,
        total,
        value: state.scale === "share" ? formatPercent(share) : measure.format(total),
        detail: isOff ? "Off" : describeChange(shownPoints, series.key),
      };
    })
    .sort((left, right) => right.total - left.total);
  const toggle = (key) => {
    if (!hidden.delete(key)) hidden.add(key);
    renderView();
  };

  const chart =
    shownSeries.length > 0
      ? createStackChart({
          points: toChartPoints(shownPoints),
          series: shownSeries,
          isShare: state.scale === "share",
          formatValue: measure.format,
          title: `${title}: ${measure.name.toLowerCase()} per day`,
        })
      : createEmptyNote("Everything is switched off. Pick something from the list to see it here.");
  return [
    createViewHead(
      title,
      `${state.scale === "share" ? "Share of" : "Total"} ${measure.name.toLowerCase()} each day. Pick from the list to compare.`,
      createSwitch("Measure", "measure", MEASURES),
      createScaleSwitch(),
    ),
    createElement(
      "div",
      "split",
      chart,
      createElement(
        "div",
        "",
        createRanking(
          state.scale === "share" ? "Share and change" : "Total and share change",
          ranking,
          { whole: sumRows(ranking, "size"), onToggle: toggle },
        ),
        createElement("p", "note", "Change compares the second half of the period with the first."),
      ),
    ),
    createRates(shownRows),
  ];
}

function createHeadToHeadView() {
  const { days, rows } = readPeriod();
  const { agents } = MATCHUPS[state.matchup];
  const measure = MEASURES[state.measure];
  const keys = new Set(agents.map(({ key }) => key));
  const rivalRows = rows.filter((row) => keys.has(row.agent));
  const points = groupByDay(rivalRows, days, agentKeyOf, state.measure);

  const scores = agents.map((agent) =>
    createElement(
      "div",
      "score",
      createElement("span", "score-name", createLogo(agent), agent.name),
      createElement("strong", "", formatPercent(shareOf(points, agent.key))),
      createElement(
        "span",
        "note",
        `${measure.format(
          sumRows(
            rivalRows.filter((row) => row.agent === agent.key),
            state.measure,
          ),
        )} ${measure.name.toLowerCase()}`,
      ),
    ),
  );
  const split = createElement("div", "score-split");
  for (const { key, color } of agents) {
    const part = setSeriesColor(createElement("i", ""), color);
    part.style.flexGrow = String(shareOf(points, key) ?? 0);
    split.append(part);
  }

  const summaries = agents.map((agent) =>
    summarize(rivalRows.filter((row) => row.agent === agent.key)),
  );
  const head = createElement(
    "tr",
    "",
    createElement("th", "", "Per agent"),
    ...agents.map(({ name }) => createElement("th", "", name)),
  );
  const body = RATES.map(({ name, read }) =>
    createElement(
      "tr",
      "",
      createElement("td", "", name),
      ...summaries.map((summary) => createElement("td", "", read(summary))),
    ),
  );
  return [
    createViewHead(
      agents.map(({ name }) => name).join(" vs "),
      `Share of ${measure.name.toLowerCase()} among these agents only.`,
      createSwitch("Agents", "matchup", MATCHUPS),
      createSwitch("Measure", "measure", MEASURES),
    ),
    createElement("div", "scores", ...scores),
    split,
    createStackChart({
      points: toChartPoints(points),
      series: agents,
      isShare: true,
      formatValue: measure.format,
      title: `Daily share of ${measure.name.toLowerCase()}`,
      height: 320,
    }),
    createElement(
      "div",
      "scroll compare",
      createElement(
        "table",
        "",
        createElement("thead", "", head),
        createElement("tbody", "", ...body),
      ),
    ),
  ];
}

function createReliabilityView() {
  const { days, rows } = readPeriod();
  const outcomeRows = rows.flatMap((row) => {
    const failed =
      row.turns - row.completed - row.interrupted - row.usageLimited - row.signInNeeded;
    return OUTCOMES.map(({ key }) => ({
      day: row.day,
      outcome: key,
      turns: key === "failed" ? failed : row[key],
    }));
  });
  const points = groupByDay(outcomeRows, days, ({ outcome }) => outcome, "turns");
  const ranking = OUTCOMES.map((outcome) => {
    const total = sumRows(
      outcomeRows.filter((row) => row.outcome === outcome.key),
      "turns",
    );
    return {
      series: { ...outcome, hasSwatch: true },
      size: total,
      value: formatPercent(shareOf(points, outcome.key)),
      detail: plural(total, "turn"),
    };
  });
  const byAgent = AGENTS.map((agent) => {
    const { turns, completed } = summarize(rows.filter((row) => agentKeyOf(row) === agent.key));
    return {
      series: agent,
      size: completed ?? 0,
      value: formatPercent(completed),
      detail: plural(turns, "turn"),
      turns,
    };
  })
    .filter(({ turns }) => turns > 0)
    .sort((left, right) => right.size - left.size);
  return [
    createViewHead("Reliability", "How agent turns ended each day.", createScaleSwitch()),
    createElement(
      "div",
      "split",
      createStackChart({
        points: toChartPoints(points),
        series: OUTCOMES,
        isShare: state.scale === "share",
        formatValue: formatCount,
        title: "How turns ended each day",
      }),
      createRanking("How turns ended", ranking, { whole: sumRows(ranking, "size") }),
    ),
    createElement(
      "div",
      "two-columns",
      createRanking("Turns completed, by agent", byAgent, { whole: 1 }),
    ),
  ];
}

function createSingleChart(name, points) {
  return createElement(
    "div",
    "",
    createElement("h3", "", name),
    createStackChart({
      points,
      series: [{ key: "value", name, color: "--series-2" }],
      isShare: false,
      formatValue: formatCount,
      title: name,
      height: 240,
    }),
  );
}

function createAdoptionView() {
  const { days } = readPeriod();
  const { features, builds, activeInstalls } = snapshot.periods[state.period];
  const installsByDay = new Map(snapshot.daily.map(({ day, installs }) => [day, installs]));
  const toPoints = (read) =>
    days.map((day) => ({ label: formatDay(day), values: { value: read(day) } }));
  const plain = { color: "--series-2", isPlain: true };
  const featureRanking = features.map(({ feature, uses, installs }) => ({
    series: { ...plain, name: FEATURE_NAMES[feature] ?? feature },
    size: uses,
    value: formatCount(uses),
    detail: plural(installs, "install"),
  }));
  const systemRanking = SYSTEMS.map((system) => {
    const installs = sumRows(
      builds.filter(({ os }) => os === system.key),
      "installs",
    );
    return { series: { ...system, hasSwatch: true }, size: installs, value: formatCount(installs) };
  });
  const installsByVersion = new Map();
  for (const { version, installs } of builds) {
    installsByVersion.set(version, (installsByVersion.get(version) ?? 0) + installs);
  }
  const versionRanking = [...installsByVersion]
    .sort(([left], [right]) => (right ?? "").localeCompare(left ?? "", "en", { numeric: true }))
    .map(([version, installs]) => ({
      series: { ...plain, name: version ? `Version ${version}` : "Unknown version" },
      size: installs,
      value: formatCount(installs),
    }));
  return [
    createViewHead(
      "Adoption",
      `${plural(activeInstalls, "install")} active in this period, among people who share usage data.`,
    ),
    createElement(
      "div",
      "halves",
      createSingleChart(
        "Active installs per day",
        toPoints((day) => installsByDay.get(day) ?? 0),
      ),
      createSingleChart(
        "Installs sharing data, running total",
        toPoints((day) =>
          sumRows(
            snapshot.newInstalls.filter((row) => row.day <= day),
            "installs",
          ),
        ),
      ),
    ),
    createElement(
      "div",
      "thirds",
      features.length > 0
        ? createRanking("Features used", featureRanking)
        : createEmptyNote("No features were used in this period."),
      createRanking("Operating system", systemRanking, { whole: activeInstalls }),
      createRanking("Version in use", versionRanking, { whole: activeInstalls }),
    ),
  ];
}

function createDownloadsView() {
  const { github } = snapshot;
  if (!github) {
    return [
      createViewHead("Downloads", "From GitHub Releases."),
      createEmptyNote(
        "GitHub did not answer the last daily update. Numbers return after the next one.",
      ),
    ];
  }
  const releases = [...github.releases].reverse();
  const totals = SYSTEMS.map((system) => {
    const total = sumRows(releases, system.key);
    return { series: { ...system, hasSwatch: true }, size: total, total };
  });
  const whole = totals.reduce((sum, { total }) => sum + total, 0);
  const ranking = totals.map((item) => ({
    ...item,
    value: formatCount(item.total),
    detail: formatPercent(whole > 0 ? item.total / whole : null),
  }));
  return [
    createViewHead(
      "Downloads",
      "Installer downloads of each release from GitHub, all time. Includes bots and mirrors, not in-app updates.",
    ),
    createElement(
      "div",
      "split",
      createStackChart({
        points: releases.map((release) => ({ label: release.tag, values: release })),
        series: SYSTEMS,
        isShare: false,
        formatValue: formatCount,
        title: "Installer downloads by release",
      }),
      createRanking("By operating system", ranking, { whole }),
    ),
  ];
}

const VIEWS = {
  agents: () => createUsageView("agents", "Agents", AGENTS, agentKeyOf),
  models: () => createUsageView("models", "Models", models, modelKeyReader(models)),
  "head-to-head": createHeadToHeadView,
  reliability: createReliabilityView,
  adoption: createAdoptionView,
  downloads: createDownloadsView,
};

function renderView() {
  const requested = location.hash.slice(1);
  const name = Object.hasOwn(VIEWS, requested) ? requested : "agents";
  const focused = document.activeElement?.dataset.control;
  hideTooltip();
  byId("view").replaceChildren(...VIEWS[name]());
  for (const tab of document.querySelectorAll("#tabs a")) {
    if (tab.hash === `#${name}`) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  // Downloads come from GitHub as all-time totals, so a period would do nothing there.
  byId("period").disabled = name === "downloads";
  // Redrawing replaced the control that was just used; keep the keyboard where it was.
  if (focused) document.querySelector(`[data-control="${CSS.escape(focused)}"]`)?.focus();
}

function renderFigures() {
  const { usage, newInstalls, github } = snapshot;
  const downloads = github?.releases.reduce(
    (sum, { macos, windows, linux }) => sum + macos + windows + linux,
    0,
  );
  const figures = [
    ["Installs sharing data", formatCount(sumRows(newInstalls, "installs"))],
    ["Agent turns", formatCount(sumRows(usage, "turns"))],
    ["Agent time", formatHours(sumRows(usage, "durationMs"))],
    ["Installer downloads", github ? formatCount(downloads) : "–"],
    ["GitHub stars", github ? formatCount(github.stars) : "–"],
  ];
  byId("figures").replaceChildren(
    ...figures.map(([label, value]) =>
      createElement("div", "", createElement("dt", "", label), createElement("dd", "", value)),
    ),
  );
}

byId("theme").addEventListener("click", () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("kingscode-stats-theme", root.dataset.theme);
});

async function start() {
  try {
    const response = await fetch("/stats.json");
    if (!response.ok) throw new Error(`Stats answered ${response.status}`);
    snapshot = await response.json();
    if (snapshot.daily.length === 0) {
      byId("status").textContent =
        "No usage has been shared yet. Stats appear once someone opts in.";
      return;
    }
    models = listModels(snapshot.usage);
    renderFigures();
    byId("freshness").textContent =
      `Complete days through ${formatDay(snapshot.lastDay)}, updated daily.`;
    renderView();
    byId("status").hidden = true;
    byId("period").addEventListener("change", (event) => {
      state.period = event.target.value === "all" ? "all" : Number(event.target.value);
      renderView();
    });
    window.addEventListener("hashchange", renderView);
  } catch (error) {
    console.error(error);
    byId("status").textContent =
      "Stats could not be loaded. Check your connection, then reload the page.";
  }
}

void start();
