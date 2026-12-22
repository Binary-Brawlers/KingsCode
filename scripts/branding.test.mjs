// Fails when the former deployment provider's name comes back into the repository: in a tracked
// file's text or in its path. Deployments now go through KingsCode Cloud, and this repository is
// public, so nothing in it names the provider behind it.
//
// Run with `node --test scripts/branding.test.mjs`.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Spelled backwards, so this file never contains the word it looks for.
const RETIRED_NAME = [..."lqognil"].reverse().join("");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Tracked text files under `root` whose contents name the retired provider, in any case. */
function filesMentioning(root, name) {
  const found = spawnSync("git", ["grep", "-I", "-i", "-l", "-z", "--fixed-strings", "-e", name], {
    cwd: root,
    encoding: "utf8",
  });
  // `git grep` exits 1 when nothing matches.
  if (found.status === 1) return [];
  if (found.status !== 0) throw new Error(`git grep failed: ${found.stderr}`);
  return found.stdout.split("\0").filter(Boolean);
}

/** Tracked files under `root` whose path names the retired provider, in any case. */
function filesNamed(root, name) {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  return listed.split("\0").filter((file) => file.toLowerCase().includes(name.toLowerCase()));
}

describe("retired provider name", () => {
  it("is not in any tracked file or path", () => {
    const mentions = filesMentioning(REPO_ROOT, RETIRED_NAME);
    const named = filesNamed(REPO_ROOT, RETIRED_NAME);
    assert.deepEqual(
      { mentions, named },
      { mentions: [], named: [] },
      "Remove the former deployment provider's name from these files. Deployments go through KingsCode Cloud.",
    );
  });

  it("is found in text and paths, in any case, and only in tracked files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "branding-guard-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      const shouted = RETIRED_NAME.toUpperCase();
      fs.writeFileSync(path.join(root, "clean.md"), "Deploy with KingsCode Cloud.\n");
      fs.writeFileSync(path.join(root, "notes.md"), `Deploy to ${shouted} first.\n`);
      fs.mkdirSync(path.join(root, `${RETIRED_NAME}-client`));
      fs.writeFileSync(path.join(root, `${RETIRED_NAME}-client`, "index.ts"), "export {};\n");
      fs.writeFileSync(path.join(root, "untracked.md"), `${RETIRED_NAME}\n`);
      execFileSync("git", ["add", "clean.md", "notes.md", `${RETIRED_NAME}-client`], { cwd: root });

      assert.deepEqual(filesMentioning(root, RETIRED_NAME), ["notes.md"]);
      assert.deepEqual(filesNamed(root, RETIRED_NAME), [`${RETIRED_NAME}-client/index.ts`]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
