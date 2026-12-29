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
      hasTouch: liveBot,
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const { pathname, host } = new URL(route.request().url());
      // An installer arrives as a file, so the page stays where it is.
      if (pathname.includes("/releases/download/")) {
        return route.fulfill({ body: "file", headers: { "content-disposition": "attachment" } });
      }
      const headers = { "access-control-allow-origin": "*" };
      if (pathname === "/v1/site/releases") return route.fulfill({ json: catalog, headers });
      if (pathname === "/v1/site/stars") return route.fulfill({ json: { stars: 42 }, headers });
      if (host !== "localhost") return route.abort();
      return route.fulfill({
        path: join(import.meta.dirname, "../out", pathname === "/" ? "index.html" : pathname),
      });
    });
    // Keep layout checks independent of renderer startup on slower machines.
    const rig = "**/kingsbot/kingscode-bot.riv*";
    await page.route(rig, (route) => route.abort());
    await page.goto("http://localhost/");
    await page.getByText("See what’s new in 1.3.0-beta.1").waitFor();
    // Every scene fetches its pictures soon after the page, not only once you reach it,
    // so a page left open keeps them when the connection drops.
    for (const id of ["agents", "compare", "architecture", "computer-use", "anywhere"]) {
      await page.locator(`#${id}[data-near="true"]`).waitFor({ state: "attached" });
    }
    const button = (name) => page.getByRole("button", { name, exact: true });
    // The header keeps off the text while you read, and waits at the start of the page.
    const revealNav = async () => {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.locator(".site-header:not(.tucked)").waitFor();
    };
    // The places along the night horizon lead back up; small screens list them.
    const tour = (name) => (width < 1024 ? page.getByRole("contentinfo") : page.getByRole("navigation", { name: "Features" }))
      .getByRole("link", { name, exact: true });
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

    // Without motion the app window shows how its ten seconds end: Codex is waiting for a yes.
    const app = page.locator("#interface");
    const phone = width < 640;
    const conversation = async (title, status) => {
      if (phone && await button("Back to the conversations").isVisible()) await button("Back to the conversations").click();
      await app.getByRole("button", { name: `${title}, ${status}`, exact: true }).click();
      assert.equal(await app.locator(".live-side").isVisible(), !phone);
      if (phone) await page.waitForFunction(() => document.activeElement?.matches(".live-back"));
    };
    await app.scrollIntoViewIfNeeded();
    await conversation("Speed up search, Claude Code", "Done");
    await app.getByText("Each keystroke now takes 12 ms, even in your largest notebook.", { exact: true }).waitFor();
    await conversation("Fix refund totals, Codex", "Approval");
    await app.getByRole("button", { name: "Decline" }).click();
    await app.locator(".live-ask").getByText("Declined. The command didn’t run.").waitFor();
    await app.getByRole("button", { name: "Reset" }).click();
    await app.getByRole("button", { name: "Approve" }).click();
    await app.getByText("Refunds now count only what came back.").waitFor();
    await conversation("Check the shipping change, OpenCode", "Done");
    await app.getByRole("button", { name: "Merge now" }).click();
    await app.locator(".live-merged").getByText("Merged into main").waitFor();
    await checkWidth();
    await revealNav();

    // The header lists pages; sections are linked from the footer.
    if (width < 1024) await button("Open menu").click();
    const pages = page.getByRole("navigation", { name: "Main" });
    assert.equal(await pages.getByRole("link", { name: "Desktop" }).getAttribute("aria-current"), "page");
    assert.equal(await pages.getByRole("link", { name: "Cloud" }).getAttribute("href"), "/cloud");
    if (width < 1024) await button("Close menu").click();
    await tour("Bots").click();
    await page.waitForURL("**/#bots");
    // Without motion, the times of day are buttons over one still street.
    const street = page.locator(".street-stage");
    const moment = (index) => page.locator(`.street-stage[data-moment="${index}"]`).waitFor();
    await button("11:42 AM CI watch").click();
    await moment(2);
    await street.getByText("check failed").waitFor();
    assert.equal(await button("Keep branch").isVisible(), false);
    await button("4:00 PM Workspace cleanup").click();
    await moment(4);
    await button("Keep branch").click();
    await street.getByText("Kept spike/new-editor").waitFor();
    await button("Delete branch").click();
    await street.getByText("Deleted spike/new-editor").waitFor();
    await street.evaluate((el) => el.scrollIntoView({ behavior: "instant" }));
    assert.match(await page.locator(".street-pose").getAttribute("style"), /pose-4\.webp/);
    await checkWidth();
    await tour("Tasks").click();
    await page.waitForURL("**/#workflows");
    // The seven stones show the way through the task; without motion they are its buttons.
    const session = page.locator("#workflows");
    const stone = (index, title) => session.getByRole("button", { name: `Step ${index}: ${title}`, exact: true });
    const step = (index) => session.locator(".build-step[data-on='true']", { hasText: `Step ${index} of 7` }).waitFor();
    await step(1);
    await button("Next: Work in a separate copy").click();
    await step(2);
    await stone(4, "Approve commands").click();
    await step(4);
    assert.equal(await stone(4, "Approve commands").getAttribute("aria-current"), "step");
    assert.equal(await session.locator(".build-stones [data-state='done']").count(), 3);
    await session.locator(".build-window").getByRole("button", { name: "Decline", exact: true }).click();
    await session.getByText("Declined. Send a message").waitFor();
    await session.locator(".build-window").getByRole("button", { name: "Reset", exact: true }).click();
    await session.locator(".build-window").getByRole("button", { name: "Approve", exact: true }).click();
    await session.getByText("24 passed, 0 failed").waitFor();
    await stone(5, "Test in a browser").click();
    await session.locator(".kc-url", { hasText: "localhost:5173/invoices" }).waitFor();
    await stone(6, "Go back to any message").click();
    await button("Revert files too").click();
    await session.getByText("The files are back too.").waitFor();
    await stone(7, "Merge the pull request").click();
    await session.getByRole("button", { name: "Merge now", exact: true }).click();
    await session.getByText("Merged into main").waitFor();
    assert.equal(await session.locator(".build-stones [data-state='done']").count(), 7);
    await session.getByRole("heading", { name: "Keep secrets private" }).waitFor();
    await session.getByRole("heading", { name: "Send later" }).waitFor();
    // KingsBot on the desktop can be answered too.
    const desk = session.locator(".desk-card");
    await desk.getByRole("button", { name: "Decline" }).click();
    await desk.getByText("Declined", { exact: true }).waitFor();
    await desk.getByRole("button", { name: "Reset" }).click();
    await desk.getByRole("button", { name: "Approve" }).click();
    await desk.getByText("Approved", { exact: true }).waitFor();
    await checkWidth();
    // The five lanterns show how far the conversation has travelled along the ridge.
    const ridge = page.locator("#agents");
    const lantern = (index, name) => ridge.getByRole("button", { name: `Agent ${index}: ${name}`, exact: true });
    const agent = async (index, words) => {
      await ridge.getByText(`Agent ${index} of 5`, { exact: true }).waitFor();
      await ridge.locator(".ridge-words[data-on='true']", { hasText: words }).waitFor();
    };
    await agent(1, "Fixes slow search");
    await lantern(2, "Codex").click();
    await agent(2, "Tests the fix");
    assert.equal(await lantern(2, "Codex").getAttribute("aria-current"), "step");
    if (width >= 390) await ridge.getByText("npm install -g @openai/codex").waitFor();
    await lantern(5, "your own agent").click();
    await agent(5, "Fixes what the review found");
    await checkWidth();

    // Three models, three bridges: keep one, and the other two are archived.
    const compare = page.locator("#compare");
    await compare.getByText("6m 40s", { exact: true }).waitFor();
    await compare.getByRole("button", { name: "Keep GPT Sol 6.2" }).click();
    await compare.getByText("You kept GPT Sol 6.2.").waitFor();
    assert.equal(await compare.locator(".isle[data-away='true']").count(), 2);
    assert.equal(await compare.getByText("Archived", { exact: true }).count(), 2);
    await page.waitForFunction(() => document.activeElement?.textContent?.includes("Choose again"));
    await compare.getByRole("button", { name: "Choose again" }).click();
    assert.equal(await compare.locator(".isle[data-away='true']").count(), 0);
    await checkWidth();

    // Five windows and a gate show how far down the castle you are.
    const castle = page.locator("#architecture");
    const room = async (name, words) => {
      await castle.getByText(name, { exact: true }).waitFor();
      await castle.locator(".keep-words[data-on='true']", { hasText: words }).waitFor();
    };
    await room("Step 1 of 6", "You send a message");
    await castle.getByRole("button", { name: "Step 4: The thread is saved" }).click();
    await room("Step 4 of 6", "one local folder");
    await castle.getByRole("button", { name: "Step 6: What leaves your computer" }).click();
    await room("Step 6 of 6", "Usage reports are sent only if you turn them on");
    // In the harbour, the flags are the buttons, and Stop really stops the agent.
    const harbour = page.locator("#computer-use");
    const flag = async (name, words) => {
      await harbour.getByRole("button", { name, exact: true }).click();
      await harbour.locator(".harbour-words[data-on='true']", { hasText: words }).waitFor();
      assert.equal(await harbour.getByRole("button", { name, exact: true }).getAttribute("aria-current"), "step");
    };
    await flag("Click and type", "your mouse and keyboard");
    assert.equal(await harbour.locator(".sail-typed").textContent(), "river-walk.pdf");
    await harbour.getByRole("button", { name: "Stop", exact: true }).click();
    await harbour.getByText("Claude Code has stopped").waitFor();
    await harbour.getByRole("button", { name: "Start again" }).click();
    await harbour.getByText("Claude Code is using Fieldnotes").waitFor();
    await flag("Stop it at any time", "press Escape twice");
    await flag("See the screen", "turn on computer use in Settings");
    assert.equal(await harbour.locator(".sail-typed").textContent(), "");
    await checkWidth();
    // The train's four tickets are its buttons.
    const train = page.locator("#anywhere");
    const ticket = async (name, words) => {
      await train.getByRole("button", { name }).click();
      await train.locator(".ride-words[data-on='true']", { hasText: words }).waitFor();
      assert.equal(await train.getByRole("button", { name }).getAttribute("aria-current"), "step");
    };
    await ticket("Approve requests", "needs to stay on");
    await ticket("Switch between computers", "through Tailscale");
    await ticket("Ask from Claude", "check how one is going");
    assert.equal(await train.locator(".ride-phone[data-light]").count(), 1);
    await ticket("Scan to connect", "your phone’s browser");
    await checkWidth();
    await checkWidth();
    await page.locator(".hero").getByRole("link", { name: "Download KingsCode" }).click();
    await page.waitForURL("**/#download");
    // One button for the visitor's computer; the sentence below it offers the others.
    const download = page.locator("#download");
    const installer = download.locator(".download-cta");
    const chooseDownload = async (name, label) => {
      const choice = download.locator(".download-else").getByRole("button", { name, exact: true });
      if (await choice.count()) {
        await choice.focus();
        await page.keyboard.press("Enter");
        // The choice leaves the sentence, so the keyboard moves on to its download.
        await page.waitForFunction(() => document.activeElement?.matches(".download-cta"));
        assert.equal(await choice.count(), 0);
      }
      await installer.filter({ hasText: label }).waitFor();
      await checkWidth();
    };
    const details = download.locator("details");
    const more = () => details.locator("summary").click();
    await chooseDownload("Windows", "Download for Windows");
    await more();
    await details.getByText("irm https://kingscode.dev/install-desktop.ps1 | iex").waitFor();
    await details.getByRole("button", { name: "Beta" }).click();
    assert.match(await installer.getAttribute("href"), /1\.3\.0-beta\.1-windows-x64-setup\.exe$/);
    await details.getByRole("button", { name: "Stable" }).click();
    assert.match(await installer.getAttribute("href"), /1\.2\.3-windows-x64-setup\.exe$/);
    // What to do next appears only once the download has started.
    assert.equal(await download.getByText("click More info, then Run anyway").count(), 0);
    await more();
    await installer.click();
    await download.getByRole("heading", { name: "Your download has started" }).waitFor();
    await download.getByText("click More info, then Run anyway").waitFor();
    assert.match(await download.getByRole("link", { name: "Try again" }).getAttribute("href"), /1\.2\.3-windows-x64-setup\.exe$/);
    await checkWidth();
    await button("go back").click();
    await chooseDownload("Mac", "Download for Mac");
    assert.match(await installer.getAttribute("href"), /1\.2\.3-macos-arm64\.dmg$/);
    await chooseDownload("Intel Mac", "Download for Intel Mac");
    assert.match(await installer.getAttribute("href"), /1\.2\.3-macos-x64\.dmg$/);
    await chooseDownload("Linux", "Download for Linux");
    assert.match(await installer.getAttribute("href"), /1\.2\.3-linux-x64\.AppImage$/);
    await more();
    await button("Build from source").click();
    await installer.filter({ hasText: "Open the code on GitHub" }).waitFor();
    await download.getByText("pnpm tauri:dev").waitFor();
    await checkWidth();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const visitBuild = (index) => page.evaluate((index) => {
      const track = document.querySelector(".build-track");
      const range = track.offsetHeight - innerHeight;
      window.scrollTo({ top: track.getBoundingClientRect().top + scrollY + range * (index + 0.5) / 7, behavior: "instant" });
    }, index);
    const visitAgent = (index) => page.evaluate((index) => {
      const track = document.querySelector(".ridge-track");
      const range = track.offsetHeight - innerHeight;
      window.scrollTo({ top: track.getBoundingClientRect().top + scrollY + range * (index + 0.5) / 5, behavior: "instant" });
    }, index);
    const visitRoom = (index) => page.evaluate((index) => {
      const track = document.querySelector(".keep-track");
      const range = track.offsetHeight - innerHeight;
      window.scrollTo({ top: track.getBoundingClientRect().top + scrollY + range * (index + 1.5) / 7, behavior: "instant" });
    }, index);
    const visitRide = (index) => page.evaluate((index) => {
      const track = document.querySelector(".ride-track");
      const range = track.offsetHeight - innerHeight;
      window.scrollTo({ top: track.getBoundingClientRect().top + scrollY + range * (index + 0.5) / 4, behavior: "instant" });
    }, index);
    const visitCompare = (share) => page.evaluate((share) => {
      const track = document.querySelector(".isles-track");
      window.scrollTo({ top: track.getBoundingClientRect().top + scrollY + (track.offsetHeight - innerHeight) * share, behavior: "instant" });
    }, share);
    const visitHarbour = (index) => page.evaluate((index) => {
      const track = document.querySelector(".harbour-track");
      window.scrollTo({ top: track.getBoundingClientRect().top + scrollY + (track.offsetHeight - innerHeight) * (index + 0.5) / 3, behavior: "instant" });
    }, index);
    const visitMoment = (index) => page.evaluate((index) => {
      const street = document.querySelector(".street");
      const range = street.offsetHeight - innerHeight;
      window.scrollTo({ top: street.getBoundingClientRect().top + scrollY + range * (index + 0.5) / 6, behavior: "instant" });
    }, index);
    if (width < 1024) {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.locator(".main-bot canvas").waitFor({ state: "attached" });
      // The one live bot moves from the headline to the street with you.
      await visitMoment(1);
      await moment(1);
      await page.locator(".street-bot canvas").waitFor({ state: "attached" });
      assert.equal(await page.locator(".main-bot canvas").count(), 0);
      await visitBuild(2);
      await step(3);
      await page.locator(".build-bot canvas").waitFor({ state: "attached" });
      await visitAgent(2);
      await agent(3, "Tries it in a browser");
      await page.locator(".ridge-bot canvas").waitFor({ state: "attached" });
      await visitCompare(0.4);
      await page.locator(".isles-bot canvas").waitFor({ state: "attached" });
      await visitRoom(2);
      await room("Step 3 of 6", "with your own logins");
      await page.locator(".keep-bot canvas").waitFor({ state: "attached" });
      await visitHarbour(1);
      await page.locator(".harbour-bot canvas").waitFor({ state: "attached" });
      await visitRide(1);
      await train.locator(".ride-words[data-on='true']", { hasText: "Tap to approve or decline" }).waitFor();
      await page.locator(".ride-bot canvas").waitFor({ state: "attached" });
      await checkWidth();
      assert.equal(await companion.count(), 0);
      assert.deepEqual(errors, []);
      return;
    }
    assert.equal(await shortcut.count(), 0);
    // The header comes back on the way up and always leaves on the way down,
    // also right after something in it was pressed.
    const header = page.locator(".site-header");
    const roll = async (by) => {
      for (let i = 0; i < 8; i++) {
        await page.evaluate((by) => window.scrollBy({ top: by, behavior: "instant" }), by);
        await page.waitForTimeout(30);
      }
    };
    const gone = () => page.waitForFunction(() => document.querySelector(".site-header").getBoundingClientRect().bottom <= 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await visitAgent(2);
    await roll(20);
    await gone();
    await roll(-20);
    await page.locator(".site-header.scene:not(.tucked)").waitFor();
    const theme = header.getByRole("button", { name: /^Switch to/ });
    await theme.click();
    await roll(20);
    await gone();
    await theme.evaluate((el) => el.click());
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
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
      // Both inputs can end between animation ticks. The rig must see the
      // press, and tapping the character must not follow the tour link.
      const canvas = companion.locator("canvas");
      for (const [fraction, interaction] of [[0.18, "CrownClick"], [0.39, "VisorBoop"]]) {
        const box = await canvas.boundingBox();
        const x = box.x + box.width / 2;
        const y = box.y + box.height * fraction;
        if (interaction === "CrownClick") await page.mouse.click(x, y);
        else await page.touchscreen.tap(x, y);
        await companion.locator(`canvas[data-interaction="${interaction}"]`).waitFor();
        assert.equal(await page.evaluate(() => location.hash), "");
      }
    } else {
      assert.equal(await companion.isVisible(), false);
      assert.equal(await shortcut.count(), 0);
    }

    // The plain parts between the scenes arrive once, and nothing stays hidden.
    const extras = page.locator(".build-more li, .desk, .ridge-why p");
    assert.equal(await page.locator('.build-more li[data-revealed="false"]').count(), 6);
    for (const extra of await extras.all()) await extra.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" })).then(() => page.waitForTimeout(60));
    await page.waitForFunction(() => [...document.querySelectorAll(".build-more li, .desk, .ridge-why p")].every((el) => getComputedStyle(el).opacity === "1"));
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.waitForTimeout(400);

    // A mouse wheel coasts, but still travels exactly as far as it was turned.
    await page.mouse.move(720, 450);
    const before = await page.evaluate(() => window.scrollY);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 100);
    await page.waitForFunction((y) => Math.abs(window.scrollY - y) < 1, before + 300);
    // Anything else that scrolls the page takes over at once.
    await page.mouse.wheel(0, 900);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => window.scrollY), 0);

    // The app window plays by itself once enough of it is on screen.
    await app.getByRole("button", { name: "Check the shipping change, OpenCode, Working" }).waitFor();
    await app.locator(".window").evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await app.getByRole("button", { name: "Check the shipping change, OpenCode, Done" }).waitFor();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.waitForTimeout(300);

    const start = await companion.evaluate((el) => el.getBoundingClientRect().toJSON());
    await page.evaluate(() => window.scrollTo({ top: 300, behavior: "instant" }));
    await page.waitForFunction(({ x, y }) => {
      const rect = document.querySelector(".bot-companion").getBoundingClientRect();
      return Math.hypot(rect.x - x, rect.y - y) > 20;
    }, start);
    await page.locator(".main-bot").evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.locator('.bot-companion[data-docked="true"]').waitFor({ state: "attached" });
    // It flies to whichever workshop is awake, and does that bot's job.
    for (const [index, act] of [[0, "Guarding"], [2, "Searching"], [4, "Sweeping"], [5, "Sleeping"]]) {
      await visitMoment(index);
      await moment(index);
      await pose(act);
    }
    const visitSection = async (id) =>
      page.locator("#" + id).evaluate((el) => el.scrollIntoView({ behavior: "instant" }));
    // Then on to the building site, where it stays through all seven steps.
    for (const [index, act] of [[0, "Reading"], [2, "Conducting"], [4, "Searching"]]) {
      await visitBuild(index);
      await step(index + 1);
      await pose(act);
    }
    // And along the ridge beside the lantern, until morning.
    for (const [index, act] of [[1, "Relaying"], [4, "Celebrating"]]) {
      await visitAgent(index);
      await agent(index + 1, "");
      await pose(act);
    }
    // It leads the builders until all three are done, and celebrates the bridge you keep.
    await visitCompare(0.3);
    await pose("Conducting");
    assert.equal(await compare.getByRole("button", { name: "Keep Opus 5.6" }).isDisabled(), true);
    await visitCompare(0.95);
    await pose("Asking");
    await compare.getByRole("button", { name: "Keep Opus 5.6" }).click();
    await pose("Celebrating");
    await page.waitForFunction(() => {
      const bot = document.querySelector(".bot-companion").getBoundingClientRect(), isle = document.querySelector(".isle").getBoundingClientRect();
      return bot.x + bot.width / 2 > isle.left && bot.x + bot.width / 2 < isle.right;
    });
    // Then down through the castle in its lift, and out to the gate.
    for (const [index, act] of [[1, "Reading"], [2, "Conducting"], [5, "Saluting"]]) {
      await visitRoom(index);
      await room(`Step ${index + 1} of 6`, "");
      await pose(act);
    }
    // Beside the sail in the harbour, until you stop the agent.
    await visitHarbour(0);
    await pose("Searching");
    await visitHarbour(1);
    await pose("Directing");
    await harbour.getByRole("button", { name: "Stop", exact: true }).click();
    await pose("Saluting");
    await harbour.getByRole("button", { name: "Start again" }).click();
    await visitHarbour(2.3);
    await harbour.getByText("Claude Code has stopped").waitFor();
    // Along beside the train, and Approve presses itself in passing.
    await visitRide(0);
    await pose("Saluting");
    await visitRide(1);
    await pose("Relaying");
    assert.equal(await train.locator(".ride-phone[data-approved]").count(), 0);
    await visitRide(1.3);
    await train.locator(".ride-phone[data-approved]").waitFor();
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
