// Bind the portable skills to one operator's public Connect origin. No credentials belong here.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const [, , origin, destination] = process.argv;
if (
  !origin ||
  !destination ||
  !URL.canParse(origin) ||
  !origin.startsWith("https://") ||
  new URL(origin).origin !== origin ||
  new URL(origin).port
) {
  throw new Error(
    "Usage: node scripts/build-claude-plugin.mjs https://connect.example.org NEW_DIRECTORY",
  );
}
const output = resolve(destination);
await mkdir(output);
await cp(new URL("../plugins/kingscode/", import.meta.url), output, { recursive: true });
const servers = { kingscode: { type: "http", url: origin + "/mcp" } };
await writeFile(resolve(output, ".mcp.json"), JSON.stringify(servers, null, 2) + "\n", {
  flag: "wx",
});
const manifestPath = resolve(output, ".claude-plugin/plugin.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.privacyPolicyUrl = origin + "/privacy";
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
await cp(
  new URL("../apps/web/public/icon-512x512.png", import.meta.url),
  resolve(output, ".claude-plugin/icon.png"),
);
