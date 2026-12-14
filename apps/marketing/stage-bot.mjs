// Stage the same rig and preview artwork the desktop app ships. The standalone
// Next export needs local URLs for the artboard and both Rive runtime variants.
import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
