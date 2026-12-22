// Stage the same rig and preview artwork the desktop app ships. The standalone
// Next export needs local URLs for the artboard and both Rive runtime variants.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const output = new URL("./public/kingsbot/", import.meta.url);
mkdirSync(output, { recursive: true });
for (const ext of ["riv", "webp"]) {
  const name = `kingscode-bot.${ext}`;
  copyFileSync(new URL(`../web/src/assets/${name}`, import.meta.url), new URL(name, output));
}
for (const name of ["rive.wasm", "rive_fallback.wasm"]) {
  copyFileSync(
    fileURLToPath(import.meta.resolve(`@rive-app/webgl2/${name}`)),
    new URL(name, output),
  );
}
copyFileSync(
  fileURLToPath(import.meta.resolve("@rive-app/webgpu/rive.wasm")),
  new URL("rive-webgpu.wasm", output),
);
// The host does not compress .riv files, so ship a gzip copy that the browser
// unpacks itself. The artboard bytes are identical, at well under half the download.
const rig = new URL("kingscode-bot.riv", output);
writeFileSync(new URL("kingscode-bot.riv.gz", output), gzipSync(readFileSync(rig), { level: 9 }));
