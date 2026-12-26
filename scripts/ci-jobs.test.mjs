import assert from "node:assert/strict";
import { test } from "node:test";
import { selectJobs } from "./ci-jobs.mjs";

test("web and shared changes still exercise the daemon on Linux", () => {
  const paths = ["apps/web/src/App.tsx", "packages/shared/src/a.ts", "pnpm-lock.yaml"];
  assert.deepEqual(selectJobs(paths), { rust: false, e2e: ["ubuntu-22.04"] });
  assert.deepEqual(selectJobs(["docs/guide.md", "apps/mobile/src/App.tsx"]), {
    rust: false,
    e2e: [],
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
    assert.deepEqual(jobs, { rust: true, e2e: ["ubuntu-22.04"] }, path);
  }
});

test("installer, CLI and workflow changes retain the Mac packaging test", () => {
  const both = ["ubuntu-22.04", "macos-latest"];
  for (const path of [
    "scripts/install.sh",
    "scripts/release/lib.mjs",
    "crates/daemon/src/bin/kingscode/main.rs",
    ".github/workflows/ci.yml",
  ]) {
    assert.deepEqual(selectJobs([path]), { rust: true, e2e: both }, path);
  }
  assert.deepEqual(selectJobs(["apps/web/e2e/browserMode.mjs"]), { rust: false, e2e: both });
  assert.deepEqual(selectJobs(null), { rust: true, e2e: both });
});
