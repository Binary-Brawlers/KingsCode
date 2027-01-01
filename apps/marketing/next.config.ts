import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";

// Fingerprint the staged bot files, so public/_headers can cache them for good
// and a new rig or Rive runtime still reaches every visitor at once.
const botHash = createHash("sha256");
for (const name of ["kingscode-bot.riv", "rive.wasm", "rive_fallback.wasm", "rive-webgpu.wasm"]) {
  const file = `public/kingsbot/${name}`;
  if (existsSync(file)) botHash.update(readFileSync(file));
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  env: { NEXT_PUBLIC_BOT_VERSION: botHash.digest("hex").slice(0, 10) },
  // Fully static site: `next build` writes plain HTML/CSS/JS to `out/` for Cloudflare Pages.
  output: "export",
  images: {
    unoptimized: true,
  },
};

export default createMDX({ macro: { include: "src/lib/docs.ts" } })(nextConfig);
