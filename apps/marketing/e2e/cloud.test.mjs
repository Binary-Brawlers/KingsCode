// Run after pnpm build, like marketing.test.mjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";

const { chromium, webkit } = createRequire(new URL("../../web/package.json", import.meta.url))(
  "playwright",
);
const browserType = process.env.BROWSER === "webkit" ? webkit : chromium;

for (const width of [320, 390, 1024, 1440]) {
  test(`cloud page at ${width}px`, async (t) => {
    const browser = await browserType.launch(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {});
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const { pathname, host } = new URL(route.request().url());
      if (pathname === "/v1/site/stars") {
        return route.fulfill({
          json: { stars: 42 },
          headers: { "access-control-allow-origin": "*" },
        });
      }
      if (host !== "localhost") return route.abort();
      const file = { "/": "index.html", "/cloud": "cloud.html" }[pathname] ?? pathname;
      return route.fulfill({ path: join(import.meta.dirname, "../out", file) });
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const checkWidth = async () =>
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

    await page.goto("http://localhost/cloud");
    await page.getByRole("heading", { level: 1 }).waitFor();
    await checkWidth();
    const signIn = page.getByRole("link", { name: "Open KingsCode Cloud" }).first();
    assert.equal(await signIn.getAttribute("href"), "https://cloud.kingscode.dev");

    // The bot belongs to the homepage only.
    assert.equal(await page.locator("canvas").count(), 0);

    await button("Codex").click();
    await button("Send").click();
    await page.getByText("Codex is packing your project.").waitFor();
    // Saying no is always possible, and nothing happens until the visitor allows it.
    await button("Don’t allow").click();
    await page.getByText("Nothing charged.").waitFor();
    const gate = page.locator(".rampart");
    assert.equal(await gate.getAttribute("data-open"), "false");
    await button("Reset").click();
    await button("Allow").click();
    await page.getByText("Approved.", { exact: true }).waitFor();
    assert.equal(await gate.getAttribute("data-open"), "true");
    await page.getByText("Your project is online.").waitFor();

    // Artwork is never stretched past its own pixels, even on a dense 2x screen.
    const stretched = await page.evaluate(async () => {
      const soft = [];
      for (const piece of document.querySelectorAll(".sky i[class]:not(.sky-stars, .sky-sea)")) {
        const { width } = getComputedStyle(piece);
        const url = getComputedStyle(piece).backgroundImage.match(/url\("(.+?)"\)/)?.[1];
        if (!url || !piece.offsetWidth) continue;
        const image = new Image();
        image.src = url;
        await image.decode();
        if (image.naturalWidth < parseFloat(width) * 2) soft.push(piece.className);
      }
      return soft;
    });
    assert.deepEqual(stretched, []);

    const total = page.locator(".cloud-total strong .sr-only");
    assert.equal(await total.textContent(), "$5.25");
    // Each option says what it would do to the price before it is chosen.
    const memory = page.getByRole("combobox", { name: /^Memory/ });
    await memory.click();
    await page.getByRole("option", { name: /^1 GB.*\+\$5\.59/ }).click();
    assert.equal(await page.getByRole("listbox").count(), 0);
    // The list works from the keyboard and never leaves the screen.
    const region = page.getByRole("combobox", { name: "Region: Germany" });
    await region.focus();
    await page.keyboard.press("Enter");
    const list = await page.getByRole("listbox", { name: "Region" }).boundingBox();
    assert.ok(list.x >= 0 && list.x + list.width <= width, "the list fits");
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("listbox").count(), 0);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByRole("combobox", { name: "Region: New York" }).waitFor();
    assert.equal(await total.textContent(), "$12.78");

    // Every plan is readable without scrolling sideways.
    for (const plan of ["Free", "Pay as you go", "Pro"]) {
      const box = await page.getByRole("columnheader", { name: new RegExp(`^${plan}`) }).boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `${plan} fits at ${width}px`);
    }
    // The table cuts off anything outside it, so each tip has to open inside.
    const table = await page.locator(".cloud-table table").boundingBox();
    for (const tip of await page.locator(".cloud-table .tip").all()) {
      await tip.getByRole("button").focus();
      const box = await tip.getByRole("tooltip").boundingBox();
      assert.ok(box.x >= table.x && box.x + box.width <= table.x + table.width, `tip fits at ${width}px`);
    }
    await page.getByRole("switch", { name: "Pay yearly" }).click();
    await page.getByRole("columnheader", { name: /^Pro.*\$100/ }).waitFor();

    const day = page.getByRole("slider", { name: "Day of the month" });
    await day.focus();
    await page.keyboard.press("End");
    await page.getByRole("heading", { name: "The app renews" }).waitFor();
    assert.match(await day.getAttribute("aria-valuetext"), /^Day 30\. \$4\.00/);

    // The signpost chooses which answer is on the board, by mouse or arrow keys.
    await page.getByRole("tab", { name: "How do I pay?" }).click();
    await page.getByRole("tabpanel").getByText(/by card, bank transfer or USSD/).waitFor();
    await page.keyboard.press("End");
    await page.getByRole("tabpanel", { name: "What address will my project get?" }).waitFor();
    assert.equal(await page.getByRole("tabpanel").count(), 1);
    await checkWidth();

    // The header moves between pages.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    if (width < 1024) await button("Open menu").click();
    const nav = page.getByRole("navigation", { name: "Main" });
    assert.equal(await nav.getByRole("link", { name: "Cloud" }).getAttribute("aria-current"), "page");
    await nav.getByRole("link", { name: "Desktop" }).click();
    await page.waitForURL("http://localhost/");
    await checkWidth();
    assert.deepEqual(errors, []);
  });
}
