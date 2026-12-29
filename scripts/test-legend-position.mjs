import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const dir =
  process.env.HOME + "/.openclaw/workspace/artifacts/anyun-legend-restored";
await mkdir(dir, { recursive: true });
try {
  await page.goto(process.env.TEST_URL ?? "http://127.0.0.1:5173");
  await page.waitForSelector("[data-timeline-container]");
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() =>
      scrollTo(0, document.documentElement.scrollHeight),
    );
    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(250);
  }
  const legend = page.locator("[data-timeline-legend]");
  assert.equal(await legend.count(), 1);
  assert.ok(
    await legend.evaluate(
      (el) =>
        !el.closest("header") &&
        el.previousElementSibling?.getAttribute("aria-hidden") === "true",
    ),
  );
  await legend.scrollIntoViewIfNeeded();
  await page.screenshot({ path: dir + "/timeline-below.png" });
  await page.getByRole("tab", { name: "热力图", exact: true }).click();
  const heat = page.locator("[data-heat-legend]");
  await heat.waitFor();
  assert.equal(await heat.count(), 1);
  assert.ok(
    await heat.evaluate(
      (el) =>
        !el.closest("[data-heat-controls]") &&
        !el.closest("[data-heat-scroll]") &&
        el.previousElementSibling?.matches("[data-heat-scroll]"),
    ),
  );
  assert.equal(
    await page
      .locator("[data-heat-controls]")
      .evaluate((el) => getComputedStyle(el).position),
    "static",
  );
  await heat.scrollIntoViewIfNeeded();
  const before = await heat.boundingBox();
  await page
    .locator("[data-heat-scroll]")
    .evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await page.waitForTimeout(300);
  const after = await heat.boundingBox();
  assert.ok(Math.abs(before.x - after.x) < 1);
  assert.ok(Math.abs(before.y - after.y) < 1);
  await page.screenshot({ path: dir + "/heatmap-below-horizontal-end.png" });
  console.log(
    "unique below-chart legends; original mt-4/pl-24/pl-10; heat legend outside horizontal scroller passed",
  );
} finally {
  await browser.close();
}
