// Usage: node benchmarks/run.mjs [--runs 5] [--only name,name] [--save file] [--compare file]
// Prints the median and range of each metric. Runs one process at a time, with V8's JIT off
// because Hermes also interprets bytecode on phones. Compare runs from the same computer only.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";

process.env.NODE_ENV = "production";
const run = promisify(execFile);
const { values: options } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    only: { type: "string" },
    save: { type: "string" },
    compare: { type: "string" },
  },
});
const scenarios = options.only?.split(",") ?? [
  "cold-start-lan",
  "cold-start-remote",
  "saved-inbox",
  "resume-lan",
  "resume-remote",
  "glance-remote",
  "away-from-home",
  "notification-remote",
  "open-thread-lan",
  "stream-reply",
  "background-activity-inbox",
  "background-activity-thread",
];
const save = options.save && path.resolve(options.save);
const baseline = options.compare && JSON.parse(await readFile(options.compare, "utf8"));

const bundle = path.join(
  await mkdtemp(path.join(tmpdir(), "kingscode-mobile-bench-")),
  "bundle.js",
);
await createRequire(import.meta.url)("./build.cjs").build(bundle);

const results = {};
for (const scenario of scenarios) {
  const samples = [];
  for (let index = 0; index < Number(options.runs); index += 1) {
    const { stdout } = await run(process.execPath, ["--jitless", bundle, scenario], {
      timeout: 60_000,
      maxBuffer: 1e8,
    });
    samples.push(JSON.parse(stdout.match(/^RESULT (.*)$/m)[1]));
  }
  results[scenario] = {};
  console.log(`\n${scenario}`);
  for (const metric of Object.keys(samples[0])) {
    const sorted = samples.map((sample) => sample[metric]).sort((left, right) => left - right);
    const median = sorted[Math.floor(sorted.length / 2)];
    results[scenario][metric] = { median, min: sorted[0], max: sorted.at(-1) };
    const before = baseline?.[scenario]?.[metric]?.median;
    const ratio = median ? ` (${format(before / median)}x)` : "";
    const change = before ? `  was ${format(before)}${ratio}` : "";
    console.log(
      `  ${metric.padEnd(20)} ${format(median).padStart(9)}  [${format(sorted[0])} – ${format(sorted.at(-1))}]${change}`,
    );
  }
}
if (save) await writeFile(save, `${JSON.stringify(results, null, 2)}\n`);
// Metro keeps its file watcher and workers alive.
process.exit(0);

function format(value) {
  return value.toFixed(value < 10 ? 2 : 0);
}
