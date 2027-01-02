#!/usr/bin/env node
// Command-line steps that keep kingscode.dev and its docs in step with releases. The rules live in
// lib.mjs; see "Website and docs" in docs/releasing.md.
//
//   check-docs --version X.Y.Z               fail unless the docs cover the version
//   plan-draft [--version X.Y.Z]             decide which docs to draft
//   check-draft                              fail unless the staged change only edits docs pages
//   should-deploy --latest vX.Y.Z            hold docs that are ahead of the latest release
//   deploy --app <id> --zip <file>           publish the built site (KINGSCODE_CLOUD_TOKEN)
//   verify --dir <out> [--origin <url>]      compare the live pages with the build

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { deploySite } from "./cloud.mjs";
import {
  CHANGELOG_FILE,
  HOME_FILE,
  documentedVersion,
  isAheadOfRelease,
  missingFromDocs,
  pagePath,
  planDraft,
  problemsInDraft,
} from "./lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const inActions = process.env.GITHUB_ACTIONS === "true";
const read = (file) => fs.readFileSync(path.join(repoRoot, file), "utf8");

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    version: { type: "string", default: "" },
    latest: { type: "string", default: "" },
    app: { type: "string", default: "" },
    zip: { type: "string", default: "" },
    dir: { type: "string", default: "" },
    origin: { type: "string", default: "https://kingscode.dev" },
  },
});

function need(name) {
  if (!values[name]) throw new Error(`--${name} is required.`);
  return values[name];
}

function setOutputs(outputs) {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`);
  process.stdout.write(lines.join(""));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(""));
}

const commands = {
  "check-docs"() {
    const version = need("version");
    const missing = missingFromDocs(version, {
      changelog: read(CHANGELOG_FILE),
      home: read(HOME_FILE),
    });
    if (missing.length > 0) {
      throw new Error(
        `The docs don't cover ${version} yet. ${missing.join(" ")} Merge the PR from the "Draft docs" workflow, or run that workflow with this version.`,
      );
    }
    console.log(`The docs cover ${version}.`);
  },

  "plan-draft"() {
    const plan = planDraft({
      requestedVersion: values.version,
      noteFiles: fs.readdirSync(path.join(repoRoot, "release-notes")),
      changelog: read(CHANGELOG_FILE),
    });
    if (!plan.needed) console.log(`The docs already cover ${plan.since}; nothing to draft.`);
    setOutputs(plan);
  },

  "check-draft"() {
    const diff = execFileSync("git", ["diff", "--cached", "--raw", "--no-renames"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    const problems = problemsInDraft(diff);
    if (problems.length > 0) throw new Error(problems.join(" "));
    console.log("The draft only changes docs pages.");
  },

  "should-deploy"() {
    const changelog = read(CHANGELOG_FILE);
    const ahead = isAheadOfRelease(changelog, need("latest"));
    if (ahead) {
      const note = `The docs cover ${documentedVersion(changelog)}, which isn't released yet. The Release workflow deploys the site when it is.`;
      console.log(inActions ? `::notice::${note}` : note);
    }
    setOutputs({ deploy: !ahead });
  },

  async deploy() {
    const token = process.env.KINGSCODE_CLOUD_TOKEN?.trim();
    if (!token) {
      throw new Error(
        'The KINGSCODE_CLOUD_TOKEN secret is missing. See "Website and docs" in docs/releasing.md.',
      );
    }
    const zip = fs.readFileSync(need("zip"));
    await deploySite({ token, appId: need("app"), zip, log: console.log });
    console.log("The site is deployed.");
  },

  async verify() {
    const dir = need("dir");
    let pages = fs
      .readdirSync(dir, { recursive: true })
      .flatMap((file) => (pagePath(file) === null ? [] : [{ file, url: pagePath(file) }]));
    if (pages.length === 0) throw new Error(`${dir} has no pages.`);
    const total = pages.length;
    const isStale = async ({ file, url }) => {
      try {
        const response = await fetch(values.origin + url, { signal: AbortSignal.timeout(15_000) });
        const live = Buffer.from(await response.arrayBuffer());
        return !response.ok || !live.equals(fs.readFileSync(path.join(dir, file)));
      } catch {
        return true;
      }
    };
    // Right after a deployment, some requests can still reach the old version.
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await sleep(10_000);
      const stale = [];
      for (let start = 0; start < pages.length; start += 8) {
        const batch = pages.slice(start, start + 8);
        const results = await Promise.all(batch.map(isStale));
        stale.push(...batch.filter((_, index) => results[index]));
      }
      pages = stale;
      if (pages.length === 0) {
        console.log(`All ${total} live pages match the build.`);
        return;
      }
    }
    const urls = pages.map(({ url }) => url).join(", ");
    throw new Error(`${pages.length} of ${total} live pages don't match the build: ${urls}`);
  },
};

try {
  const command = commands[positionals[0]];
  if (!command) throw new Error(`Unknown command "${positionals[0] ?? ""}".`);
  await command();
} catch (error) {
  console.error(inActions ? `::error::${error.message}` : `error: ${error.message}`);
  process.exitCode = 1;
}
