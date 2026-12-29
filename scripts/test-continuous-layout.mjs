import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { monthBounds, shiftMonthId, monthIdAt } from "../src/lib/month.js";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--no-sandbox"],
});
const dir =
  process.env.HOME + "/.openclaw/workspace/artifacts/anyun-continuous";
await mkdir(dir, { recursive: true });
const reports = [];
try {
  for (const mock of [false, true])
    for (const width of [1440, 900, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      if (mock) {
        const ids = Array.from({ length: 8 }, (_, i) =>
          shiftMonthId(monthIdAt(Date.now() / 1000), -i),
        );
        const months = ids.map((id, i) => ({
          ...monthBounds(id),
          count: i === 3 ? 0 : 7,
          revision: id,
          key: id,
          available: true,
        }));
        await page.route("**/api/current", (r) =>
          r.fulfill({
            headers: { etag: '"fixture"' },
            json: { schemaVersion: 2, releaseId: "fixture" },
          }),
        );
        await page.route("**/api/catalog", (r) =>
          r.fulfill({
            json: {
              schemaVersion: 2,
              timezone: "Asia/Shanghai",
              generatedAt: 1,
              revision: "mock",
              queryMonthLimit: 0,
              months,
            },
          }),
        );
        await page.route("**/api/month/*", (r) => {
          const id = new URL(r.request().url()).pathname.split("/").pop(),
            m = months.find((m) => m.id === id);
          return r.fulfill({
            json: {
              schemaVersion: 2,
              id,
              revision: id,
              audios: Array.from({ length: m.count }, (_, i) => ({
                id: id + "-" + i,
                monthId: id,
                file: "fixture",
                opus: "fixture",
                title: "Fixture",
                startAt: m.startAt + i * 86400 + 3600,
                duration: 60,
                lyrics: [],
              })),
            },
          });
        });
      }
      await page.goto(process.env.TEST_URL ?? "http://127.0.0.1:5173");
      await page.waitForSelector("[data-continuous-browse] [role=button]");
      await page.getByRole("tab", { name: "日卡片", exact: true }).click();
      await page.waitForTimeout(1300);
      for (let i = 0; i < 14; i++) {
        await page.evaluate(() =>
          scrollTo(0, document.documentElement.scrollHeight),
        );
        await page.mouse.wheel(0, 1000);
        await page.waitForTimeout(250);
      }
      await page.evaluate(() => scrollTo(0, 0));
      await page.waitForTimeout(1000);
      const columns = width >= 1280 ? 3 : width >= 640 ? 2 : 1;
      if (mock)
        assert.equal(
          Number(
            await page
              .locator("[data-continuous-browse]")
              .getAttribute("data-day-count"),
          ),
          49,
          "seven populated blocks × seven days; empty block adds no fake card",
        );
      let boundaries = 0;
      for (let step = 0; step < 20; step++) {
        const cards = await page.locator("[data-day]").evaluateAll((els) =>
          els.map((el) => ({
            day: el.dataset.day,
            month: el.dataset.monthId,
            x: el.getBoundingClientRect().x,
            y: el.getBoundingClientRect().y,
            w: el.getBoundingClientRect().width,
            h: el.getBoundingClientRect().height,
          })),
        );
        assert.equal(await page.locator("[data-day-grid]").count(), 1);
        assert.ok(
          Number(
            await page
              .locator("[data-continuous-browse]")
              .getAttribute("data-cached-months"),
          ) <= 3,
          "full-lyric cache stays at three blocks",
        );
        for (let i = 1; i < cards.length; i++) {
          const a = cards[i - 1],
            b = cards[i];
          if (a.month !== b.month) boundaries++;
          if (Math.abs(a.y - b.y) < 2) {
            assert.ok(
              Math.abs(b.x - a.x - a.w - 16) < 2,
              "same-row gap continuous across month",
            );
          } else {
            assert.ok(
              Math.abs(b.y - a.y - a.h - 16) < 2,
              "new-row gap continuous across month",
            );
            assert.ok(b.x < a.x + 2);
          }
        }
        assert.ok(
          cards.length <= Math.ceil(900 / 40 + 18) * columns,
          "bounded row window",
        );
        if (step === 1 || step === 8)
          await page.screenshot({
            path:
              dir +
              "/" +
              (mock ? "eight" : "real") +
              "-" +
              width +
              "-" +
              step +
              ".png",
          });
        await page.evaluate(() => scrollBy(0, 400));
        await page.waitForTimeout(200);
      }
      assert.ok(boundaries > 0, "cross-month boundary measured");
      await page.getByRole("tab", { name: "泳道时间轴", exact: true }).click();
      await page.waitForTimeout(1000);
      assert.equal(await page.locator("[data-timeline-container]").count(), 1);
      reports.push({ mock, width, columns, boundaries });
      console.log(JSON.stringify({ mock, width, columns, boundaries }));
      await page.close();
    }
  await writeFile(
    dir + "/layout-report.json",
    JSON.stringify(reports, null, 2),
  );
} finally {
  await browser.close();
}
