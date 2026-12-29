import assert from "node:assert/strict";
import { monthBounds, shiftMonthId, monthIdAt } from "../src/lib/month.js";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 700 } });
const requests = [],
  errors = [];
let backendModule = "";
page.on("request", (r) => {
  if (new URL(r.url()).pathname === "/src/lib/backend.svelte.ts")
    backendModule = r.url();
});
const current = monthIdAt(Date.now() / 1000),
  months = Array.from({ length: 8 }, (_, i) => {
    const id = shiftMonthId(current, -i);
    return {
      ...monthBounds(id),
      count: 20,
      revision: "fixture-" + i,
      key: "months/" + id + ".json",
      available: true,
    };
  });
const blocks = Object.fromEntries(
  months.map((m) => [
    m.id,
    {
      schemaVersion: 2,
      id: m.id,
      revision: m.revision,
      audios: Array.from({ length: 20 }, (_, i) => ({
        id: m.id + "-" + i,
        file: m.id + "-" + i,
        opus: "audio/fixture",
        title: "fixture " + i,
        startAt: m.startAt + i * 86400 + 3600,
        duration: 180,
        lyrics: [{ t: 0, text: "fixture" }],
        monthId: m.id,
      })),
    },
  ]),
);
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
      generatedAt: Date.now() / 1000,
      revision: "fixture",
      queryMonthLimit: 0,
      months,
    },
  }),
);
await page.route("**/api/month/*", (r) => {
  const id = new URL(r.request().url()).pathname.split("/").pop();
  requests.push(id);
  return r.fulfill({ json: blocks[id] });
});
page.on("pageerror", (e) => errors.push(e.message));
try {
  await page.goto(process.env.TEST_URL ?? "http://127.0.0.1:5173");
  await page.waitForTimeout(600);
  assert.equal(new Set(requests).size, 1);
  for (let i = 0; i < 10; i++) {
    await page.evaluate(() =>
      scrollTo(0, document.documentElement.scrollHeight),
    );
    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(200);
  }
  assert.equal(new Set(requests).size, 8);
  assert.equal(await page.locator("[data-timeline-legend]").count(), 1);
  assert.equal(
    await page
      .locator("[data-continuous-browse] [data-timeline-legend]")
      .count(),
    1,
  );
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(500);
  assert.ok(
    Number(
      await page
        .locator("[data-continuous-browse]")
        .getAttribute("data-cached-months"),
    ) <= 3,
    "bounded full-lyric cache",
  );
  await page.evaluate(
    async ({ from, to, moduleUrl }) => {
      const backend = await import(moduleUrl);
      const id = Object.keys(backend.backend.months).sort().at(-1);
      if (!id) throw Error("test must observe live app cache");
      const before = backend.backend.months[id]?.map((a) => a.id).join();
      const result = await backend.audiosInRange(from, to);
      if (result.length !== 160) throw Error("range traversal incomplete");
      if (backend.backend.months[id]?.map((a) => a.id).join() !== before)
        throw Error("visible month evicted during range traversal");
    },
    {
      from: months.at(-1).startAt,
      to: months[0].endAt,
      moduleUrl: backendModule,
    },
  );
  const before = requests.length;
  await page.waitForTimeout(1000);
  assert.equal(requests.length, before, "no visible-window request loop");
  assert.ok(
    (await page
      .locator("[data-continuous-browse]")
      .first()
      .locator("[role=button]")
      .count()) > 0,
  );
  await page.getByRole("tab", { name: "热力图", exact: true }).click();
  await page.waitForTimeout(400);
  assert.equal(await page.locator("[data-heat-scroll]").count(), 1);
  assert.equal(
    await page.getByText("点击格子装载当天播放列表", { exact: true }).count(),
    1,
  );
  await page
    .locator("[data-heat-scroll]")
    .evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await page.waitForTimeout(400);
  assert.ok(
    (await page.locator("[data-heat-scroll] button").count()) < 24 * 80,
    "horizontal cell window bounded",
  );
  await page.screenshot({
    path:
      process.env.HOME +
      "/.openclaw/workspace/artifacts/anyun-browse-regression/eight-month-horizontal.png",
  });
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({ months: 8, requests, stableRequests: before, errors }),
  );
} finally {
  await browser.close();
}
