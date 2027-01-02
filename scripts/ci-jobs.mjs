import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Only skip work for known independent paths. Cargo includes scripts/install.sh
// and the protocol drift test reads the committed TypeScript bindings.
function needsRustWorkspace(path) {
  if (path.startsWith("packages/protocol/")) return true;
  return !(
    path.startsWith("apps/web/") ||
    path.startsWith("packages/") ||
    ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "vite.config.ts"].includes(path) ||
    /^tsconfig\.[^/]+\.json$/.test(path)
  );
}

function needsMacInstaller(path) {
  return (
    path === ".github/workflows/ci.yml" ||
    path === "scripts/ci-jobs.mjs" ||
    path === "scripts/install.sh" ||
    path.startsWith("scripts/release/") ||
    path.startsWith("crates/daemon/src/bin/kingscode/") ||
    path === "apps/web/e2e/browserMode.mjs"
  );
}

function needsWebsite(path) {
  return (
    path.startsWith("apps/marketing/") ||
    path.startsWith("apps/web/src/assets/kingscode-bot.") ||
    path.startsWith("patches/@rive-app") ||
    path === ".github/workflows/ci.yml" ||
    path === "scripts/ci-jobs.mjs"
  );
}

export function selectJobs(paths) {
  // Manual dispatch or an unavailable comparison runs every check.
  if (!paths) return { rust: true, e2e: ["ubuntu-22.04", "macos-latest"], site: true };

  const relevant = paths.filter(
    (path) => !/^(apps\/(mobile|marketing|stats)\/|docs\/|release-notes\/|[^/]+\.md$)/.test(path),
  );
  const e2e = relevant.length ? ["ubuntu-22.04"] : [];
  if (relevant.some(needsMacInstaller)) e2e.push("macos-latest");
  return { rust: relevant.some(needsRustWorkspace), e2e, site: paths.some(needsWebsite) };
}

function changedPaths(base) {
  if (!base || base === process.env.GITHUB_SHA) return null;
  try {
    // Compare the tested merge tree with the PR base, or the entire push with
    // the last successful push. Treat renames as delete/add so both paths count.
    const args = ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"];
    const diff = execFileSync("git", args);
    return diff.toString().split("\0").filter(Boolean);
  } catch {
    // A multi-commit or force push can put the old tip outside the shallow clone.
    console.warn("::warning::Cannot determine changed files. Running all checks.");
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { rust, e2e, site } = selectJobs(changedPaths(process.env.BASE_SHA));
  console.log(`rust=${rust}`);
  console.log(`e2e=${JSON.stringify(e2e)}`);
  console.log(`site=${site}`);
}
