// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as path from "node:path";
import type { Plugin } from "vite-plus";

const CORE_EXCALIDRAW_FONTS = [
  "Assistant",
  "Cascadia",
  "ComicShanns",
  "Excalifont",
  "Liberation",
  "Lilita",
  "Nunito",
  "Virgil",
] as const;

const EXCALIDRAW_PUBLIC_PREFIX = "/assets/excalidraw/fonts/";

function resolveExcalidrawFontsDir(rootDir: string): string | null {
  const candidates = [
    path.resolve(rootDir, "node_modules/@excalidraw/excalidraw/dist/prod/fonts"),
    path.resolve(rootDir, "../../node_modules/@excalidraw/excalidraw/dist/prod/fonts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

/**
 * Bundles core Excalidraw fonts locally (offline-first, ~512 KiB) and patches out
 * `@excalidraw/excalidraw`'s upstream `https://esm.sh/...` CDN fallback so zero external
 * network requests can occur when rendering or exporting diagrams.
 */
export function excalidrawAssetsPlugin(): Plugin {
  let rootDir = process.cwd();
  let outDir = "dist";

  return {
    name: "kingscode:excalidraw-assets",
    configResolved(config) {
      rootDir = config.root;
      outDir = config.build.outDir;
    },
    transform(code, id) {
      if (!id.includes("excalidraw") || !code.includes("esm.sh")) {
        return null;
      }
      // Replace Excalidraw's upstream `https://esm.sh/.../dist/prod/` CDN fallback (which
      // contains a nested template literal) with the locally bundled asset path.
      let patched = code.replace(
        /`https:\/\/esm\.sh\/[^;\n]*?\/dist\/prod\/`/g,
        // Excalidraw passes this to `new URL(file, base)`, which throws on a relative base.
        `new URL("/assets/excalidraw/",window.location.href).href`,
      );
      patched = patched.replace(
        /https:\/\/esm\.sh\/@excalidraw\/excalidraw[^"'`)\s]*/g,
        "/assets/excalidraw/",
      );
      return patched === code ? null : { code: patched, map: null };
    },
    configureServer(server) {
      const fontsDir = resolveExcalidrawFontsDir(rootDir);
      if (!fontsDir) return;
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split("?", 1)[0];
        if (!url || !url.startsWith(EXCALIDRAW_PUBLIC_PREFIX)) {
          next();
          return;
        }
        const rel = decodeURIComponent(url.slice(EXCALIDRAW_PUBLIC_PREFIX.length));
        if (rel.includes("..") || rel.includes("\0") || rel.startsWith("/")) {
          res.statusCode = 400;
          res.end();
          return;
        }
        const abs = path.resolve(fontsDir, rel);
        if (!abs.startsWith(fontsDir + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }
        if (abs.endsWith(".woff2")) res.setHeader("Content-Type", "font/woff2");
        else if (abs.endsWith(".woff")) res.setHeader("Content-Type", "font/woff");
        else if (abs.endsWith(".ttf")) res.setHeader("Content-Type", "font/ttf");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        fs.createReadStream(abs).pipe(res);
      });
    },
    closeBundle() {
      const fontsDir = resolveExcalidrawFontsDir(rootDir);
      if (!fontsDir) return;
      const targetFontsRoot = path.resolve(rootDir, outDir, "assets/excalidraw/fonts");
      for (const family of CORE_EXCALIDRAW_FONTS) {
        const src = path.join(fontsDir, family);
        if (fs.existsSync(src)) {
          copyDirRecursive(src, path.join(targetFontsRoot, family));
        }
      }
    },
  };
}
