// Stage the standalone CLI without model weights. With no subcommand, only stage it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

// GitHub asset digests from kyutai-labs/pocket-tts/releases/tags/v4.0.1.
const hashes = {
  "aarch64-unknown-linux-gnu": "2b9a727bffd86ea6d73370d675cbd91a7db118f11b7f5a60343c2d5da12b187a",
  "aarch64-apple-darwin": "ee9ca6c7c000ee72c5846e3a8ba01d08f56636d94a614d2259c3f12b8fd69afa",
  "x86_64-apple-darwin": "f04baa94d4fc47a689cc9f11ca2b0ba869dc002f9e78e15d387c6ecaeb1d654b",
  "x86_64-pc-windows-msvc": "98753041f2e65744b989776f87bccb93f1f574a08afe1890c5427ec94cd6309c",
  "x86_64-unknown-linux-gnu": "9abff0aa138a804e44052952d8c3bdaae247fb267ca8f4b83fe178897d1a0559",
};

const args = process.argv.slice(2);
const command = ["build", "dev"].includes(args[0]) ? args.shift() : undefined;
const { values } = parseArgs({
  args,
  options: { target: { type: "string", short: "t" } },
  strict: false,
});
const target =
  values.target ?? execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)?.[1];
if (!Object.hasOwn(hashes, target)) throw new Error(`Unsupported Pocket TTS target: ${target}`);

process.chdir(join(import.meta.dirname, "../apps/desktop"));
const directory = "src-tauri/binaries";
const windows = target.includes("windows");
const suffix = windows ? ".exe" : "";
const name = `pocket-tts-3.3.0-${target}`;
const archive = `${name}.${windows ? "zip" : "tar.gz"}`;
const cache = join(directory, archive);
const output = join(directory, `pocket-tts-${target}${suffix}`);
mkdirSync(directory, { recursive: true });
const matchesDigest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex") === hashes[target];
const temporary = mkdtempSync(join(directory, ".pocket-tts-"));
try {
  if (!existsSync(cache) || !matchesDigest(readFileSync(cache))) {
    const response = await fetch(
      `https://github.com/kyutai-labs/pocket-tts/releases/download/v4.0.1/${archive}`,
    );
    if (!response.ok) throw new Error(`Downloading ${archive} failed: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!matchesDigest(bytes)) {
      throw new Error(`SHA-256 mismatch for ${archive}`);
    }
    writeFileSync(join(temporary, archive), bytes);
    renameSync(join(temporary, archive), cache);
  }
  // Git Bash can shadow Windows' ZIP-capable bsdtar with GNU tar.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const member = `${name}/pocket-tts${suffix}`;
  execFileSync(tar, ["-xf", cache, "-C", temporary, member]);
  const binary = join(temporary, member);
  if (!windows) chmodSync(binary, 0o755);
  renameSync(binary, output);
  console.log(`Staged ${output}`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

if (command) {
  const { default: tauri } = await import("@tauri-apps/cli");
  if (command === "build") args.unshift("--config", "src-tauri/tauri.web-ui.conf.json");
  await tauri.run([command, ...args], "tauri");
}
