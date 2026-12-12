// Run after pnpm build. Use the repository's existing Playwright install so
// the standalone Cloudflare build doesn't need any browser dependencies.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { resolveReleaseCatalogFromGitHubApi } from "../src/lib/releases.ts";

const { chromium, webkit } = createRequire(new URL("../../web/package.json", import.meta.url))(
  "playwright",
);
const browserType = process.env.BROWSER === "webkit" ? webkit : chromium;
const catalog = resolveReleaseCatalogFromGitHubApi([
  { tag_name: "v1.2.3" },
  { tag_name: "v1.3.0-beta.1", prerelease: true },
]);

for (const width of [390, 1440]) {
  test(`marketing export at ${width}px`, async (t) => {
    const browser = await browserType.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const { pathname, host } = new URL(route.request().url());
      if (host !== "localhost") return route.abort();
      if (pathname === "/api/releases") return route.fulfill({ json: catalog });
      if (pathname === "/api/stars") return route.fulfill({ json: { stars: 42 } });
      return route.fulfill({
        path: join(import.meta.dirname, "../out", pathname === "/" ? "index.html" : pathname),
      });
    });
    await page.goto("http://localhost/");
    await page.getByText("v1.3.0-beta.1 is live").waitFor();
    const button = (name) => page.getByRole("button", { name, exact: true });
    const checkWidth = async () =>
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await checkWidth();
    const companion = page.locator(".bot-companion");
    const shortcut = page.getByRole("link", { name: "Meet the bots" });
    await shortcut.waitFor();
    assert.equal(await companion.locator("canvas").count(), 0);
    await button("Switch to dark mode").click();
    await page.reload();
    await button("Switch to light mode").click();

    await button("Take a tour").click();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("dialog").getByText("Choose what your agent can run").waitFor();
    await button("Zoom in").click();
    await button("Zoom out").click();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("dialog").count(), 0);

    if (width < 1024) await button("Open menu").click();
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Bots" })
      .click();
    await page.waitForURL("**/#bots");
    await button("Play bot animation").waitFor();
    await button("Preview Review sweep").click();
    await button("Needs you").click();
    await page.getByText("Two branches need a review. Start with auth?").waitFor();
    await page.getByRole("button", { name: /Deploy watch On a deploy webhook/ }).click();
    await button("Sleeping").click();
    await page.getByText("I’ll wake up on the next deploy.").waitFor();
    assert.equal(await page.locator(".main-bot canvas").count(), 0);
    await checkWidth();
    if (width < 1024) await button("Open menu").click();
    await page.getByRole("link", { name: "Features", exact: true }).click();
    await page.waitForURL("**/#workflows");
    await page.locator("#workflows").getByRole("button", { name: "Approvals" }).click();
    await button("Approve").click();
    await page.getByText("4 tests passed").waitFor();
    await button("Next feature").click();
    await button("Next.js").click();
    await page.getByText("localhost:3000").waitFor();
    await button("Secrets").click();
    await button("Save to private file").click();
    await button("Saved · Reset").waitFor();
    await button("Auto-resume").click();
    await button("Skip to 14:20").click();
    await page.getByText("Working again").waitFor();
    await checkWidth();
    await button("Codex").click();
    await page.getByText("npm install -g @openai/codex").waitFor();

    await button("Local storage").click();
    const sourceLink = page.getByRole("link", { name: "Explore crates/core" });
    assert.match(await sourceLink.getAttribute("href"), /tree\/main\/crates\/core$/);
    await checkWidth();
    await page.getByRole("link", { name: "Download KingsCode" }).click();
    await page.waitForURL("**/#download");
    await button("Windows (x64)").click();
    const installer = page.locator("#download a.primary");
    assert.match(await installer.getAttribute("href"), /1\.3\.0-beta\.1-windows-x64-setup\.exe$/);
    await button("Stable").click();
    await button("Linux (x64)").click();
    assert.match(await installer.getAttribute("href"), /1\.2\.3-linux-x64\.AppImage$/);
    await button("Build from Source").click();
    await page.getByRole("link", { name: "Open repository" }).waitFor();
    await checkWidth();
    // Keep these checks independent of WebGL. The companion should still
    // travel and its shortcut should work when only the poster is available.
    await page.route("**/kingsbot/kingscode-bot.riv", (route) => route.abort());
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    assert.equal(await companion.evaluate((el) => el.getAnimations().length), 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const pose = (state) =>
      page.locator(`.bot-companion[data-playing="true"][data-state="${state}"]`).waitFor();
    await pose("Greeting");
    await companion.locator(".bot-poster").waitFor();

    const expectTravel = async () => {
      const start = await companion.boundingBox();
      await page.waitForFunction(({ x, y }) => {
        const rect = document.querySelector(".bot-companion").getBoundingClientRect();
        return Math.hypot(rect.x - x, rect.y - y) > 20;
      }, start);
    };
    await expectTravel();
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    const visitSection = async (id) =>
      page.locator("#" + id).evaluate((el) => el.scrollIntoView({ behavior: "instant" }));
    await visitSection("workflows");
    await pose("Building");
    await visitSection("agents");
    await pose("Handoff");
    await visitSection("download");
    await pose("Shipping");
    await expectTravel();
    await shortcut.focus();
    await pose("Wink");
    await page.waitForFunction(
      () => document.querySelector(".bot-companion").getAnimations()[0]?.playState === "paused",
    );
    await page.keyboard.press("Enter");
    await page.waitForURL("**/#bots");
    await button("Hide floating bot").focus();
    await page.keyboard.press("Enter");
    await companion.waitFor({ state: "detached" });
    await checkWidth();
    assert.deepEqual(errors, []);
  });
}
