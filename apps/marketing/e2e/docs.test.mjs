// Run after pnpm build. Needs no browser.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const out = join(import.meta.dirname, "../out");
const read = (file) => readFileSync(join(out, file), "utf8");
const pages = [
  "docs.html",
  ...readdirSync(join(out, "docs"), { recursive: true }).filter((file) => file.endsWith(".html")).map((file) => join("docs", file)),
];

test("every link in the docs leads to a page and heading that exist", () => {
  const broken = new Set();
  for (const page of pages) {
    for (const [, href] of read(page).matchAll(/<a\b[^>]*?href="([/#][^"]*)"/g)) {
      const [path, heading] = href.split("#");
      const name = path === "/" ? "index" : path.slice(1);
      const target = path === "" ? page : [`${name}.html`, name].find((file) => existsSync(join(out, file)));
      if (!target || (heading && !read(target).includes(`id="${heading}"`))) broken.add(`${page} → ${href}`);
    }
  }
  assert.deepEqual([...broken], []);
});

test("every docs page is in the sitemap", () => {
  const listed = [...read("sitemap.xml").matchAll(/<loc>https:\/\/kingscode\.dev\/(docs[^<]*)<\/loc>/g)].map(([, path]) => `${path}.html`);
  assert.deepEqual(listed.sort(), pages.map((page) => page.replaceAll("\\", "/")).sort());
});

test("every docs page is also exported as Markdown", () => {
  for (const page of pages) {
    const file = page === "docs.html" ? "index.md" : page.slice("docs/".length).replace(/\.html$/, ".md");
    assert.ok(read(join("docs-md", file)).startsWith("# "), file);
  }
});

test("every local image in the docs exists in out/", () => {
  const missing = new Set();
  for (const page of pages) {
    for (const [, src] of read(page).matchAll(/<img\b[^>]*?src="(\/[^"]*)"/g)) {
      const path = src.split("?")[0].slice(1);
      if (!existsSync(join(out, path))) missing.add(`${page} → ${src}`);
    }
  }
  assert.deepEqual([...missing], []);
});
