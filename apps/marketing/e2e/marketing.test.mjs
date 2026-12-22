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

for (const width of [320, 390, 1440]) {
  test(`marketing export at ${width}px`, async (t) => {
    const liveBot = process.env.TEST_RIVE === "1" && width >= 1024;
    const browser = await browserType.launch(liveBot ? { channel: "chrome", args: ["--enable-gpu"] } : {});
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
    // Keep layout checks independent of renderer startup on slower machines.
    const rig = "**/kingsbot/kingscode-bot.riv*";
    await page.route(rig, (route) => route.abort());
    await page.goto("http://localhost/");
    await page.getByText("v1.3.0-beta.1 is live").waitFor();
    const button = (name) => page.getByRole("button", { name, exact: true });
    // The header tucks away while scrolling down; a small scroll up brings it back.
    const revealNav = async () => {
      await page.mouse.wheel(0, -80);
      await page.locator(".site-header:not(.tucked)").waitFor();
    };
    const checkWidth = async () =>
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await checkWidth();
    await page.keyboard.press("Tab");
    assert.equal(await page.getByRole("link", { name: "Skip to main content" })
      .evaluate((el) => document.activeElement === el), true);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.id === "main-content");
    const companion = page.locator(".bot-companion");
    const shortcut = page.getByRole("link", { name: "Meet the bots" });
    assert.equal(await shortcut.count(), 0);
    assert.equal(await companion.locator("canvas").count(), 0);
    await button("Switch to dark mode").click();
    await page.reload();
    await button("Switch to light mode").click();

    await button("Expand workspace preview").click();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("dialog").getByText("Choose what your agent can run").waitFor();
    await button("Zoom in").click();
    await button("Zoom out").click();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("dialog").count(), 0);
    await revealNav();

    if (width < 1024) await button("Open menu").click();
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Bots" })
      .click();
    await page.waitForURL("**/#bots");
    await button("Play bot animation").waitFor();
    assert.equal(await button("Play bot animation").isEnabled(), false);
    await page.waitForFunction(() => document.activeElement === document.querySelector("#bots h2"));
    const jobs = page.locator(".job-cols");
    await jobs.getByRole("button", { name: /^Review sweep\s*When a thread finishes/ }).click();
    assert.equal(await button("Needs you").isEnabled(), false);
    await jobs.getByRole("button", { name: /^Deploy watch\s*On a deploy webhook/ }).click();
    assert.equal(await button("Sleeping").isEnabled(), false);
    assert.equal(await page.locator(".main-bot .bot-poster").count(), 0);
    await checkWidth();
    await revealNav();
    if (width < 1024) await button("Open menu").click();
    await page.getByRole("link", { name: "Features", exact: true }).click();
    await page.waitForURL("**/#workflows");
    // The chapter lines are the navigation; with reduced motion they act as buttons.
    const session = page.locator("#workflows");
    await button("Commands you approve.").click();
    await button("Approve").click();
    await session.getByText("24 passed, 0 failed").waitFor();
    await button("A preview beside the code.").click();
    await button("Next.js").click();
    await session.locator(".kc-url", { hasText: "localhost:3000" }).waitFor();
    await button("Keys that stay out of chat.").click();
    await button("Save to private file").click();
    await session.getByText("Saved to a private local file").waitFor();
    await button("Work that resumes itself.").click();
    await button("Skip to 14:20").click();
    await session.getByText("Resumed at 14:20").waitFor();
    await checkWidth();
    await button("Codex").click();
    await page.getByText("npm install -g @openai/codex").waitFor();

    await page.getByRole("button", { name: /^crates\/core\s*Local storage/ }).click();
    const sourceLink = page.locator(".blueprint-detail a");
    assert.match(await sourceLink.getAttribute("href"), /tree\/main\/crates\/core$/);
    await checkWidth();
    await page.getByRole("link", { name: "Download KingsCode" }).click();
    await page.waitForURL("**/#download");
    // The platform chooser retains focus and every option shares the same layout.
    const installer = page.locator("#download a.primary:visible");
    const downloadHeight = () => page.locator("#download").evaluate((el) => el.offsetHeight);
    const initialHeight = await downloadHeight();
    const choose = async (label) => {
      const platform = page.locator("#download .platforms").getByRole("button", { name: label, exact: true });
      await platform.focus();
      await page.keyboard.press("Enter");
      assert.equal(await platform.getAttribute("aria-pressed"), "true");
      assert.equal(await platform.evaluate((el) => document.activeElement === el), true);
      assert.equal(await downloadHeight(), initialHeight);
    };
    await choose("Windows");
    await page.locator("#download .download-cta:visible", { hasText: "Download for Windows" }).waitFor();
    assert.match(await installer.getAttribute("href"), /1\.3\.0-beta\.1-windows-x64-setup\.exe$/);
    await button("Stable").click();
    assert.equal(await downloadHeight(), initialHeight);
    for (const label of ["macOS (Apple Silicon)", "macOS (Intel)", "Linux"]) {
      await choose(label);
      await page.locator("#download .download-cta:visible", { hasText: `Download for ${label}` }).waitFor();
    }
    assert.match(await installer.getAttribute("href"), /1\.2\.3-linux-x64\.AppImage$/);
    await choose("Build from source");
    await page.getByRole("link", { name: "Build from source" }).waitFor();
    await checkWidth();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    if (width < 1024) {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.locator(".main-bot canvas").waitFor({ state: "attached" });
      assert.equal(await companion.count(), 0);
      assert.deepEqual(errors, []);
      return;
    }
    assert.equal(await shortcut.count(), 0);
    await page.evaluate(() => history.replaceState(null, "", "/"));
    if (liveBot) {
      // A transient model download failure must not disable the live renderer.
      await page.unroute(rig);
      await page.route(rig, (route) => route.abort(), { times: 1 });
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const pose = (state) =>
      page.locator(`.bot-companion[data-playing="true"][data-state="${state}"]`).waitFor({ state: "attached" });
    await pose("Greeting");
    assert.equal(await companion.locator(".bot-poster").count(), 0);
    if (liveBot) {
      // A slight scroll during renderer startup still leaves the bot in the hero.
      await page.evaluate(() => window.scrollTo({ top: 35, behavior: "instant" }));
      const peek = companion.locator('canvas[data-ready="true"][data-gesture="PeekFromBottom"]');
      await peek.waitFor({ timeout: 60000 });
      assert.equal(await page.evaluate(() => window.scrollY), 35);
      const entry = await companion.boundingBox();
      assert.ok(entry.x > width * 0.75 && entry.y > 600);
      await companion.locator('canvas[data-gesture="Wave"]').waitFor({ timeout: 10000 });
      assert.ok((await companion.boundingBox()).y < entry.y);
      await companion.locator("canvas").hover({ force: true });
      await page.locator('.bot-companion[data-hovered="true"]').waitFor();
      const idle = companion.locator('canvas[data-gesture]:not([data-gesture="Wave"])');
      await idle.waitFor({ timeout: 10000 });
      const gesture = await idle.getAttribute("data-gesture");
      assert.notEqual(gesture, "Salute");
      await page.mouse.move(10, 100);
      await page.locator('.bot-companion[data-hovered="false"]').waitFor();
      assert.equal(await companion.locator("canvas").getAttribute("data-gesture"), gesture);
    } else {
      assert.equal(await companion.isVisible(), false);
      assert.equal(await shortcut.count(), 0);
    }

    const start = await companion.evaluate((el) => el.getBoundingClientRect().toJSON());
    await page.evaluate(() => window.scrollTo({ top: 300, behavior: "instant" }));
    await page.waitForFunction(({ x, y }) => {
      const rect = document.querySelector(".bot-companion").getBoundingClientRect();
      return Math.hypot(rect.x - x, rect.y - y) > 20;
    }, start);
    await page.locator(".main-bot").evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.locator('.bot-companion[data-docked="true"]').waitFor({ state: "attached" });
    const visitSection = async (id) =>
      page.locator("#" + id).evaluate((el) => el.scrollIntoView({ behavior: "instant" }));
    await visitSection("workflows");
    await pose("Building");
    await visitSection("agents");
    await pose("Handoff");
    await visitSection("download");
    await pose("Shipping");
    await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
    await pose("Goodbye");
    await visitSection("download");
    await pose("Shipping");
    if (liveBot) {
      await shortcut.focus();
      await page.locator('.bot-companion[data-hovered="true"]').waitFor();
      assert.equal(await companion.locator(".companion-avatar").evaluate((el) => getComputedStyle(el).rotate), "none");
      await page.keyboard.press("Enter");
      await page.waitForURL("**/#bots");
      await page.locator('.bot-companion[data-docked="true"]').waitFor();
      const canvas = companion.locator("canvas");
      const clicks = [await canvas.getAttribute("data-gesture")];
      for (let i = 0; i < 14; i++) {
        await shortcut.click();
        clicks.push(await canvas.getAttribute("data-gesture"));
      }
      assert.equal(new Set(clicks.slice(0, 14)).size, 14);
      assert.notEqual(clicks[13], clicks[14]);
    }
    assert.equal(await companion.locator("button").count(), 0);
    await checkWidth();
    assert.deepEqual(errors, []);
  });
}
