import assert from "node:assert/strict";
import { test } from "node:test";
import { selectJobs } from "./ci-jobs.mjs";

test("web and shared changes still exercise the daemon on Linux", () => {
  const paths = ["apps/web/src/App.tsx", "packages/shared/src/a.ts", "pnpm-lock.yaml"];
  assert.deepEqual(selectJobs(paths), { rust: false, e2e: ["ubuntu-22.04"], site: false });
  assert.deepEqual(selectJobs(["docs/guide.md", "apps/mobile/src/App.tsx"]), {
    rust: false,
    e2e: [],
    site: false,
  });
});

test("mixed changes, generated bindings and unknown paths require workspace checks", () => {
  for (const path of [
    "crates/core/src/lib.rs",
    "apps/desktop/src-tauri/tauri.conf.json",
    "native/tool.swift",
    "Cargo.lock",
    ".cargo/config.toml",
    "packages/protocol/src/Message.ts",
    "new-directory/input",
  ]) {
    const jobs = selectJobs(["apps/web/src/App.tsx", path]);
    assert.deepEqual(jobs, { rust: true, e2e: ["ubuntu-22.04"], site: false }, path);
  }
});

test("installer, CLI and workflow changes retain the Mac packaging test", () => {
  const both = ["ubuntu-22.04", "macos-latest"];
  for (const path of [
    "scripts/install.sh",
    "scripts/release/lib.mjs",
    "crates/daemon/src/bin/kingscode/main.rs",
  ]) {
    assert.deepEqual(selectJobs([path]), { rust: true, e2e: both, site: false }, path);
  }
  const everything = { rust: true, e2e: both, site: true };
  assert.deepEqual(selectJobs([".github/workflows/ci.yml"]), everything);
  assert.deepEqual(selectJobs(["apps/web/e2e/browserMode.mjs"]), {
    rust: false,
    e2e: both,
    site: false,
  });
  assert.deepEqual(selectJobs(null), everything);
});

test("website changes build the website without the Rust and browser checks", () => {
  const paths = ["apps/marketing/content/docs/index.mdx", "release-notes/1.2.3.md"];
  assert.deepEqual(selectJobs(paths), { rust: false, e2e: [], site: true });
  // The website ships the same KingsBot files as the app.
  assert.equal(selectJobs(["apps/web/src/assets/kingscode-bot.riv"]).site, true);
});
