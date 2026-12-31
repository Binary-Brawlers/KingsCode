import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BUILD_TARGETS,
  HEADLESS_TARGETS,
  assetFileName,
  buildFullChangelog,
  buildUpdaterManifest,
  formatChecksums,
  formatReleaseNotes,
  parseAiHighlightsResponse,
  parseVersion,
  planFinalize,
  planHeadlessArchive,
  planRelease,
} from "./lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("parseVersion", () => {
  it("accepts stable and beta versions, with or without a leading v", () => {
    assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3, beta: null });
    assert.deepEqual(parseVersion("1.2.3-beta.4"), { major: 1, minor: 2, patch: 3, beta: 4 });
  });

  it("rejects anything else", () => {
    for (const raw of ["1.2", "1.2.3-rc.1", "1.2.3-beta", "beta", "1.2.3-nightly.20260101.1"]) {
      assert.equal(parseVersion(raw), null, raw);
    }
  });
});

describe("planRelease", () => {
  const plan = (channel, tags, requestedVersion = "", packageVersion = "0.1.0") =>
    planRelease({ channel, tags, requestedVersion, packageVersion });

  it("starts the first beta from the repository version", () => {
    assert.deepEqual(plan("beta", []), {
      version: "0.1.0-beta.1",
      tag: "v0.1.0-beta.1",
      previousTag: null,
    });
  });

  it("numbers betas of the same version and links notes to the previous release", () => {
    assert.deepEqual(plan("beta", ["v0.1.0-beta.1", "v0.1.0-beta.2"]), {
      version: "0.1.0-beta.3",
      tag: "v0.1.0-beta.3",
      previousTag: "v0.1.0-beta.2",
    });
  });

  it("promotes the newest beta's version to stable, with notes since the last stable", () => {
    assert.deepEqual(plan("stable", ["v0.1.0-beta.1", "v0.1.0-beta.2"]), {
      version: "0.1.0",
      tag: "v0.1.0",
      previousTag: null,
    });
    assert.deepEqual(plan("stable", ["v0.1.0", "v0.1.1-beta.1", "v0.1.1-beta.2"]), {
      version: "0.1.1",
      tag: "v0.1.1",
      previousTag: "v0.1.0",
    });
  });

  it("moves betas to the next patch after a stable release", () => {
    assert.deepEqual(plan("beta", ["v0.1.0-beta.2", "v0.1.0"]), {
      version: "0.1.1-beta.1",
      tag: "v0.1.1-beta.1",
      previousTag: "v0.1.0",
    });
  });

  it("uses a requested version and continues its beta numbering", () => {
    assert.deepEqual(plan("beta", ["v0.1.0", "v0.2.0-beta.1"], "0.2.0"), {
      version: "0.2.0-beta.2",
      tag: "v0.2.0-beta.2",
      previousTag: "v0.2.0-beta.1",
    });
    assert.deepEqual(plan("stable", ["v0.1.0"], "0.3.0"), {
      version: "0.3.0",
      tag: "v0.3.0",
      previousTag: "v0.1.0",
    });
  });

  it("refuses releases that are not newer than the latest stable", () => {
    assert.throws(() => plan("stable", ["v0.1.0"], "0.1.0"), /not newer/);
    assert.throws(() => plan("stable", ["v0.2.0"], "0.1.5"), /not newer/);
    assert.throws(() => plan("beta", ["v0.2.0"], "0.2.0"), /not newer/);
    assert.throws(() => plan("stable", ["v0.1.0"]), /not newer/);
  });

  it("rejects bad input", () => {
    assert.throws(() => plan("nightly", []), /Unknown channel/);
    assert.throws(() => plan("beta", [], "0.2.0-beta.1"), /must look like/);
    assert.throws(() => plan("beta", [], "", "not-a-version"), /not a valid/);
  });

  it("ignores tags that are not release versions", () => {
    assert.deepEqual(plan("beta", ["beta", "desktop-preview", "v0.1.0-rc.1"]), {
      version: "0.1.0-beta.1",
      tag: "v0.1.0-beta.1",
      previousTag: null,
    });
  });
});

describe("buildUpdaterManifest", () => {
  it("merges signed platforms from every build and drops unsigned ones", () => {
    const manifest = buildUpdaterManifest({
      version: "0.2.0",
      notes: "- **Faster.** It is faster.",
      pubDate: "2026-12-01T00:00:00.000Z",
      fragments: [
        { platforms: { "windows-x86_64": { url: "https://x/w.exe", signature: "sig-w" } } },
        {
          platforms: {
            "darwin-aarch64": { url: "https://x/a.tar.gz", signature: "sig-a" },
            "linux-x86_64-rpm": { url: "https://x/l.rpm", signature: " " },
          },
        },
      ],
    });
    assert.deepEqual(manifest, {
      version: "0.2.0",
      notes: "- **Faster.** It is faster.",
      pub_date: "2026-12-01T00:00:00.000Z",
      platforms: {
        "darwin-aarch64": { url: "https://x/a.tar.gz", signature: "sig-a" },
        "windows-x86_64": { url: "https://x/w.exe", signature: "sig-w" },
      },
    });
  });

  it("refuses a platform produced by two builds", () => {
    const entry = { url: "u", signature: "s" };
    assert.throws(
      () =>
        buildUpdaterManifest({
          version: "0.2.0",
          notes: "",
          pubDate: "",
          fragments: [
            { platforms: { "darwin-aarch64": entry } },
            { platforms: { "darwin-aarch64": entry } },
          ],
        }),
      /produced twice/,
    );
  });
});

describe("release.mjs updater-config", () => {
  const script = path.join(repoRoot, "scripts/release/release.mjs");

  it("omits build overrides by default and clears beforeBuildCommand with --skip-before-build", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kingscode-updater-config-"));
    try {
      const defaultOut = path.join(dir, "default.json");
      const skipOut = path.join(dir, "skip.json");
      const env = {
        ...process.env,
        TAURI_UPDATER_PUBKEY: "",
        TAURI_SIGNING_PRIVATE_KEY: "",
        APPLE_SIGNING_IDENTITY: "Developer ID Application: Test",
      };
      execFileSync("node", [script, "updater-config", "--out", defaultOut], { env });
      execFileSync("node", [script, "updater-config", "--skip-before-build", "--out", skipOut], {
        env,
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(defaultOut, "utf8")), { bundle: {} });
      assert.deepEqual(JSON.parse(fs.readFileSync(skipOut, "utf8")), {
        bundle: {},
        build: { beforeBuildCommand: "" },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("asset names and checksums", () => {
  it("names assets by version and target", () => {
    assert.equal(
      assetFileName("0.2.0-beta.1", "macos-arm64", ".dmg"),
      "KingsCode-0.2.0-beta.1-macos-arm64.dmg",
    );
  });

  it("formats sorted sha256sum lines", () => {
    assert.equal(
      formatChecksums([
        { name: "b.deb", sha256: "22" },
        { name: "a.dmg", sha256: "11" },
      ]),
      "11  a.dmg\n22  b.deb\n",
    );
  });
});

describe("parseAiHighlightsResponse", () => {
  it("normalizes titled and untitled highlights, trims whitespace, and caps at maxHighlights", () => {
    const raw = JSON.stringify({
      highlights: [
        { title: "  Fast startup  ", description: "  Launch time is twice as fast.  " },
        { description: "Added keyboard shortcuts." },
        { title: 123, description: "Improved error recovery." },
      ],
    });
    assert.deepEqual(parseAiHighlightsResponse(raw, 2), [
      { title: "Fast startup", description: "Launch time is twice as fast." },
      { title: "", description: "Added keyboard shortcuts." },
    ]);
  });

  it("returns null for blank, whitespace, or non-string input", () => {
    for (const raw of ["", "   \n\t ", null, undefined, 42, {}]) {
      assert.equal(parseAiHighlightsResponse(raw), null);
    }
  });

  it("returns null for malformed JSON or missing/non-array highlights", () => {
    for (const raw of [
      "{bad json",
      "[]",
      "{}",
      JSON.stringify({ highlights: "nope" }),
      JSON.stringify({ items: [] }),
    ]) {
      assert.equal(parseAiHighlightsResponse(raw), null);
    }
  });

  it("drops entries missing a non-empty description and returns null when none remain", () => {
    const partial = JSON.stringify({
      highlights: [
        null,
        { title: "No description" },
        { title: "Blank description", description: "   " },
        { title: "Valid", description: "Works as expected." },
      ],
    });
    assert.deepEqual(parseAiHighlightsResponse(partial), [
      { title: "Valid", description: "Works as expected." },
    ]);

    const empty = JSON.stringify({
      highlights: [{ title: "Only title" }, { description: "  " }, "string-item"],
    });
    assert.equal(parseAiHighlightsResponse(empty), null);
  });
});

describe("buildFullChangelog", () => {
  it("preserves GitHub's generated PR list unchanged when it already has bullets", () => {
    const generated =
      "## What's Changed\n* fix: thing by @alice in https://github.com/o/r/pull/1\n";
    assert.equal(
      buildFullChangelog({
        repo: "o/r",
        tag: "v0.2.0",
        previousTag: "v0.1.0",
        generatedNotes: generated,
        commits: [{ hash: "abc123", subject: "direct commit" }],
      }),
      generated.trim(),
    );
  });

  it("falls back to a chronological commit list when GitHub generated only a compare link", () => {
    const compareOnly = "**Full Changelog**: https://github.com/o/r/compare/v0.1.0...v0.2.0";
    const result = buildFullChangelog({
      repo: "o/r",
      tag: "v0.2.0",
      previousTag: "v0.1.0",
      generatedNotes: compareOnly,
      commits: [
        { hash: "2222", subject: "fix: second commit" },
        { hash: "1111", subject: "feat: first commit" },
      ],
      commitAuthors: new Map([
        ["1111", "alice"],
        ["2222", "dependabot[bot]"],
      ]),
    });
    assert.equal(
      result,
      [
        "## What's Changed",
        "",
        "- feat: first commit by @alice in https://github.com/o/r/commit/1111",
        "- fix: second commit in https://github.com/o/r/commit/2222",
        "",
        compareOnly,
      ].join("\n"),
    );
  });

  it("synthesizes a Full Changelog link when generatedNotes is empty and previousTag exists", () => {
    const result = buildFullChangelog({
      repo: "o/r",
      tag: "v0.2.0",
      previousTag: "v0.1.0",
      generatedNotes: "",
      commits: [{ hash: "1111", subject: "fix: patch" }],
    });
    assert.match(
      result,
      /\*\*Full Changelog\*\*: https:\/\/github\.com\/o\/r\/compare\/v0\.1\.0\.\.\.v0\.2\.0$/,
    );
  });
});

describe("formatReleaseNotes", () => {
  it("formats compact KingsCode-style notes without extra headings or duplicate contributors", () => {
    const { body, highlightsText } = formatReleaseNotes({
      tag: "v0.1.0-beta.2",
      commitsCount: 10,
      contributorsCount: 2,
      highlights: [
        { title: "Faster rewinds.", description: "Rewinding no longer waits for checkpoints" },
        { title: "", description: "Minor polish." },
      ],
      fullChangelog: "## What's Changed\n\n- fix: thing",
    });

    assert.equal(
      highlightsText,
      "- **Faster rewinds.** Rewinding no longer waits for checkpoints.\n- Minor polish.\n",
    );
    assert.equal(
      body,
      [
        "**v0.1.0-beta.2** · 10 changes from 2 contributors",
        "",
        "- **Faster rewinds.** Rewinding no longer waits for checkpoints.",
        "- Minor polish.",
        "",
        "### Plus 8 more changes.",
        "",
        "<details>",
        "<summary>Full changelog</summary>",
        "",
        "## What's Changed",
        "",
        "- fix: thing",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  it("omits the remaining line and details block when empty", () => {
    const { body } = formatReleaseNotes({
      tag: "v0.1.0",
      commitsCount: 1,
      contributorsCount: 0,
      highlights: [{ title: "Initial release", description: "First build." }],
      fullChangelog: "",
    });
    assert.equal(body, "**v0.1.0** · 1 change\n\n- **Initial release.** First build.\n");
  });
});

describe("headless packaging", () => {
  it("names the tarball and plans the archive layout", () => {
    const plan = planHeadlessArchive({ version: "0.2.8", label: "linux-arm64", hasLicense: true });
    assert.equal(plan.name, "kingscode-daemon-0.2.8-linux-arm64.tar.gz");
    assert.equal(plan.root, "kingscode-daemon-0.2.8-linux-arm64");
    assert.deepEqual(
      plan.entries.map((entry) => [entry.path.slice(plan.root.length + 1), entry.kind, entry.mode]),
      [
        ["bin/kingscode", "file", 0o755],
        ["share/kingscode/web", "tree", undefined],
        ["LICENSE", "file", undefined],
        ["README.txt", "file", undefined],
      ],
    );
  });

  it("omits LICENSE when the repository has none", () => {
    const plan = planHeadlessArchive({ version: "0.2.8", label: "macos-x64" });
    assert.ok(plan.entries.every((entry) => !entry.path.endsWith("/LICENSE")));
  });

  it("rejects unknown labels and malformed versions", () => {
    assert.throws(
      () => planHeadlessArchive({ version: "0.2.8", label: "windows-x64" }),
      /Unknown headless label/,
    );
    assert.throws(
      () => planHeadlessArchive({ version: "latest", label: "linux-x64" }),
      /not a release version/,
    );
  });
});

describe("planFinalize", () => {
  const fragment = (label, kind) => ({
    label,
    ...(kind ? { kind } : {}),
    checksums: [{ name: `${kind ?? "desktop"}-${label}.asset`, sha256: label }],
  });
  const allFragments = () => [
    ...Object.keys(BUILD_TARGETS).map((label) => fragment(label)),
    ...Object.keys(HEADLESS_TARGETS).map((label) => fragment(label, "headless")),
  ];

  it("requires every desktop and headless fragment and keeps headless out of the updater", () => {
    const plan = planFinalize({ fragments: allFragments() });
    assert.equal(
      plan.checksums.length,
      Object.keys(BUILD_TARGETS).length + Object.keys(HEADLESS_TARGETS).length,
    );
    assert.equal(plan.updaterFragments.length, Object.keys(BUILD_TARGETS).length);
    assert.ok(plan.updaterFragments.every((entry) => entry.kind !== "headless"));
    assert.deepEqual(
      buildUpdaterManifest({
        version: "0.2.8",
        notes: "",
        pubDate: "",
        fragments: plan.updaterFragments,
      }).platforms,
      {},
    );
  });

  it("rejects a missing headless fragment", () => {
    const missing = allFragments().filter(
      (entry) => !(entry.kind === "headless" && entry.label === "linux-arm64"),
    );
    assert.throws(() => planFinalize({ fragments: missing }), /Expected build fragments/);
  });

  it("rejects duplicates even when a desktop and a headless target share a label", () => {
    const duplicated = allFragments();
    duplicated.push(fragment("linux-x64", "headless"));
    assert.throws(() => planFinalize({ fragments: duplicated }), /Expected build fragments/);
  });
});

/** The release label install.sh picks for this machine, or null when it is unsupported. */
function hostInstallLabel() {
  const system = spawnSync("uname", ["-s"], { encoding: "utf8" }).stdout?.trim();
  let machine = spawnSync("uname", ["-m"], { encoding: "utf8" }).stdout?.trim();
  if (system === "Darwin" && machine === "x86_64") {
    const translated = spawnSync("sysctl", ["-n", "sysctl.proc_translated"], { encoding: "utf8" });
    if ((translated.stdout ?? "").trim() === "1") machine = "arm64";
  }
  return (
    {
      "Linux/x86_64": "linux-x64",
      "Linux/amd64": "linux-x64",
      "Linux/aarch64": "linux-arm64",
      "Linux/arm64": "linux-arm64",
      "Darwin/arm64": "macos-arm64",
      "Darwin/x86_64": "macos-x64",
    }[`${system}/${machine}`] ?? null
  );
}

describe("install.sh", () => {
  const label = hostInstallLabel();
  const skip =
    process.platform === "win32"
      ? "install.sh is POSIX-only"
      : label === null
        ? `unsupported test platform ${process.platform}/${process.arch}`
        : false;
  const script = path.join(repoRoot, "scripts/install.sh");

  function runInstall(fixture) {
    return spawnSync("sh", [script], {
      env: {
        ...process.env,
        HOME: fixture.root,
        XDG_CONFIG_HOME: path.join(fixture.root, ".config"),
        KINGSCODE_DATA_DIR: path.join(fixture.root, "data"),
        KINGSCODE_VERSION: fixture.version,
        KINGSCODE_STAGE_ONLY: fixture.stageOnly ? "1" : "0",
        KINGSCODE_DOWNLOAD_BASE: `file://${fixture.assets}`,
        KINGSCODE_INSTALL_DIR: fixture.installDir,
        KINGSCODE_BIN_DIR: fixture.binDir,
      },
      encoding: "utf8",
    });
  }

  /** A fake release: a tiny tarball with a stub binary + web app and its SHA256SUMS.txt. */
  function makeFixture({ matchingChecksum = true, version = "9.9.9" } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kingscode-install-"));
    const name = `kingscode-daemon-${version}-${label}.tar.gz`;
    const stage = path.join(root, "stage");
    const tree = path.join(stage, `kingscode-daemon-${version}-${label}`);
    fs.mkdirSync(path.join(tree, "bin"), { recursive: true });
    fs.mkdirSync(path.join(tree, "share", "kingscode", "web"), { recursive: true });
    fs.writeFileSync(
      path.join(tree, "bin", "kingscode"),
      `#!/bin/sh
echo "${version} $*" >> "$HOME/calls"
exit 1
`,
    );
    fs.chmodSync(path.join(tree, "bin", "kingscode"), 0o755);
    fs.writeFileSync(path.join(tree, "share", "kingscode", "web", "index.html"), "<html></html>");
    const assets = path.join(root, "assets");
    fs.mkdirSync(assets);
    execFileSync("tar", ["-czf", path.join(assets, name), "-C", stage, path.basename(tree)]);
    const digest = createHash("sha256")
      .update(fs.readFileSync(path.join(assets, name)))
      .digest("hex");
    fs.writeFileSync(
      path.join(assets, "SHA256SUMS.txt"),
      `${matchingChecksum ? digest : "0".repeat(64)}  ${name}\n`,
    );
    return {
      root,
      assets,
      version,
      installDir: path.join(root, "lib"),
      binDir: path.join(root, "bin"),
    };
  }

  it("keeps scripts/install.sh and the marketing copy byte-identical", () => {
    assert.equal(
      fs.readFileSync(path.join(repoRoot, "scripts/install.sh"), "utf8"),
      fs.readFileSync(path.join(repoRoot, "apps/marketing/public/install.sh"), "utf8"),
    );
  });

  it("installs a version and points the symlinks at it", { skip }, () => {
    const fixture = makeFixture();
    try {
      const result = runInstall(fixture);
      assert.equal(result.status, 0, result.stderr);
      const versionsDir = path.join(fixture.installDir, "versions", fixture.version);
      const current = path.join(fixture.installDir, "current");
      const bin = path.join(fixture.binDir, "kingscode");
      assert.ok(fs.lstatSync(current).isSymbolicLink());
      assert.equal(fs.realpathSync(current), fs.realpathSync(versionsDir));
      assert.ok(fs.lstatSync(bin).isSymbolicLink());
      assert.equal(
        fs.realpathSync(bin),
        fs.realpathSync(path.join(versionsDir, "bin", "kingscode")),
      );
      assert.ok(fs.existsSync(path.join(versionsDir, "share", "kingscode", "web", "index.html")));
      assert.match(result.stdout, /kingscode service install/);
      assert.match(result.stdout, /kingscode pair/);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("switches current, retains rollback and tolerates failed service repair", { skip }, () => {
    const fixture = makeFixture();
    const upgrade = makeFixture({ version: "10.0.0" });
    try {
      const initial = runInstall(fixture);
      assert.equal(initial.status, 0, initial.stderr);
      const definition = path.join(
        fixture.root,
        process.platform === "darwin"
          ? "Library/LaunchAgents/com.kingscode.daemon.plist"
          : ".config/systemd/user/kingscode.service",
      );
      fs.mkdirSync(path.dirname(definition), { recursive: true });
      fs.writeFileSync(definition, "user definition");
      const active = path.join(fixture.installDir, "current");
      const original = fs.realpathSync(active);
      const next = { ...fixture, assets: upgrade.assets, version: upgrade.version };
      const staged = runInstall({ ...next, stageOnly: true });
      assert.equal(staged.status, 0, staged.stderr);
      assert.ok(
        fs.existsSync(
          path.join(fixture.installDir, "versions", upgrade.version, "bin", "kingscode"),
        ),
      );
      assert.equal(fs.realpathSync(active), original);
      assert.equal(fs.existsSync(path.join(fixture.root, "calls")), false);
      const conflict = runInstall({ ...fixture, stageOnly: true });
      assert.notEqual(conflict.status, 0);
      assert.match(conflict.stderr, /active KingsCode release/);
      const result = runInstall(next);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /service repair failed/);
      assert.match(result.stdout, /Restart when ready/);
      assert.equal(
        fs.readFileSync(path.join(fixture.root, "calls"), "utf8"),
        "10.0.0 service repair\n",
      );
      const versions = path.join(fixture.installDir, "versions");
      assert.equal(
        fs.realpathSync(path.join(fixture.installDir, "current")),
        fs.realpathSync(path.join(versions, upgrade.version)),
      );
      assert.deepEqual(fs.readdirSync(path.join(versions, fixture.version)).sort(), [
        "bin",
        "share",
      ]);
      assert.ok(fs.existsSync(path.join(versions, fixture.version, "bin", "kingscode")));
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
      fs.rmSync(upgrade.root, { recursive: true, force: true });
    }
  });

  it("aborts on a checksum mismatch and installs nothing", { skip }, () => {
    const fixture = makeFixture({ matchingChecksum: false });
    try {
      const result = runInstall(fixture);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /checksum mismatch/);
      assert.equal(
        fs.existsSync(path.join(fixture.installDir, "versions", fixture.version)),
        false,
      );
      assert.equal(fs.existsSync(path.join(fixture.binDir, "kingscode")), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

describe("desktop install scripts", () => {
  const version = "9.9.9";
  const macAsset = `KingsCode-${version}-macos-arm64.app.tar.gz`;
  const windowsAsset = `KingsCode-${version}-windows-x64-setup.exe`;
  const posixOnly = process.platform === "win32" ? "needs a POSIX shell" : false;
  const hasPwsh = spawnSync("pwsh", ["-Version"]).status === 0;

  /** A temp folder with a fake release, and command stubs so the macOS script runs anywhere. */
  function withFixture(run) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kingscode-desktop-install-"));
    const assets = path.join(root, "assets");
    const stubs = path.join(root, "stubs");
    const appDir = path.join(root, "Applications");
    const app = path.join(appDir, "KingsCode.app");
    const executable = path.join(app, "Contents", "MacOS", "kingscode-desktop");
    const writeApp = (parent, content) => {
      const dir = path.join(parent, "KingsCode.app", "Contents", "MacOS");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "kingscode-desktop"), content);
    };
    const stub = (name, body) =>
      fs.writeFileSync(path.join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const writeChecksum = (name, digest) =>
      fs.writeFileSync(path.join(assets, "SHA256SUMS.txt"), `${digest}  ${name}\n`);
    try {
      for (const dir of [assets, stubs, appDir]) fs.mkdirSync(dir);
      writeApp(path.join(root, "stage"), "new");
      const archive = path.join(assets, macAsset);
      // Relative paths: GNU tar on Windows reads `C:` as a remote host.
      execFileSync("tar", ["-czf", macAsset, "-C", "../stage", "KingsCode.app"], { cwd: assets });
      writeChecksum(macAsset, createHash("sha256").update(fs.readFileSync(archive)).digest("hex"));
      stub("uname", 'if [ "$1" = "-s" ]; then echo Darwin; else echo arm64; fi');
      stub("sw_vers", "echo 14.5");
      stub("pgrep", "exit 1");
      stub("shasum", 'shift 2\nexec sha256sum "$@" 2>/dev/null || exec /usr/bin/shasum -a 256 "$@"');
      const install = () =>
        spawnSync("sh", [path.join(repoRoot, "scripts/install-desktop.sh")], {
          env: {
            ...process.env,
            PATH: `${stubs}${path.delimiter}${process.env.PATH}`,
            KINGSCODE_VERSION: version,
            KINGSCODE_DOWNLOAD_BASE: `file://${assets}`,
            KINGSCODE_APP_DIR: appDir,
          },
          encoding: "utf8",
        });
      run({ root, assets, appDir, executable, writeApp, stub, writeChecksum, install });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("keeps the marketing copies byte-identical", () => {
    for (const name of ["install-desktop.sh", "install-desktop.ps1"]) {
      assert.equal(
        fs.readFileSync(path.join(repoRoot, "scripts", name), "utf8"),
        fs.readFileSync(path.join(repoRoot, "apps/marketing/public", name), "utf8"),
        name,
      );
    }
  });

  it("downloads files the release publishes", () => {
    for (const [label, suffix] of [
      ["macos-arm64", ".app.tar.gz"],
      ["macos-x64", ".app.tar.gz"],
      ["windows-x64", "-setup.exe"],
    ]) {
      assert.ok(BUILD_TARGETS[label].assets.some(({ name }) => name === suffix), label);
    }
  });

  it("replaces the macOS app and leaves nothing else behind", { skip: posixOnly }, () => {
    withFixture(({ appDir, executable, writeApp, install }) => {
      writeApp(appDir, "old");
      const result = install();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(executable, "utf8"), "new");
      assert.deepEqual(fs.readdirSync(appDir), ["KingsCode.app"]);
    });
  });

  it("keeps the current macOS app when it can't install", { skip: posixOnly }, () => {
    const cases = [
      [/checksum mismatch/, ({ writeChecksum }) => writeChecksum(macAsset, "0".repeat(64))],
      [/KingsCode is open/, ({ stub }) => stub("pgrep", "exit 0")],
      [/needs macOS 13\.3/, ({ stub }) => stub("sw_vers", "echo 13.2.1")],
      // Fails only the rename that puts the new app in place.
      [
        /could not install/,
        ({ stub }) =>
          stub("mv", 'case "$1" in */.kingscode-install.*/KingsCode.app) exit 1 ;; esac\nexec /bin/mv "$@"'),
      ],
    ];
    for (const [message, arrange] of cases) {
      withFixture((fixture) => {
        fixture.writeApp(fixture.appDir, "old");
        arrange(fixture);
        const result = fixture.install();
        assert.notEqual(result.status, 0, String(message));
        assert.match(result.stderr, message);
        assert.equal(fs.readFileSync(fixture.executable, "utf8"), "old", String(message));
        assert.deepEqual(fs.readdirSync(fixture.appDir), ["KingsCode.app"], String(message));
      });
    }
  });

  it("never runs a Windows installer whose checksum is wrong", { skip: !hasPwsh && "needs pwsh" }, () => {
    withFixture(({ root, assets, writeChecksum }) => {
      const ran = path.join(root, "ran");
      fs.writeFileSync(path.join(assets, windowsAsset), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
      writeChecksum(windowsAsset, "0".repeat(64));
      const script = path.join(repoRoot, "scripts/install-desktop.ps1");
      const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", script], {
        env: { ...process.env, KINGSCODE_VERSION: version, KINGSCODE_DOWNLOAD_BASE: assets },
        encoding: "utf8",
      });
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}${result.stderr}`, /Checksum mismatch/);
      assert.equal(fs.existsSync(ran), false);
    });
  });
});
