import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { monthBounds } from "../src/lib/month.js";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--no-sandbox"],
});
const evidence =
  process.env.HOME + "/.openclaw/workspace/artifacts/anyun-legend-audit";
await mkdir(evidence, { recursive: true });
const base = process.env.TEST_URL ?? "http://127.0.0.1:5173",
  report = {};
const months = ["2026-11", "2026-10", "2026-09"].map((id) => ({
  ...monthBounds(id),
  count: 20,
  revision: id,
  key: id + ".json",
  available: true,
}));
const blocks = Object.fromEntries(
  months.map((m) => [
    m.id,
    {
      schemaVersion: 2,
      id: m.id,
      revision: m.revision,
      audios: Array.from({ length: 20 }, (_, i) => ({
        id: m.id + "-" + i,
        file: "fixture",
        opus: "audio/fixture",
        monthId: m.id,
        title: "Fixture " + i,
        startAt: m.startAt + i * 86400 + 3600,
        duration: 180,
        lyrics: [{ t: 0, text: "fixture" }],
      })),
    },
  ]),
);
let delayCatalog = 500,
  delayMonth = 0,
  catalogReads = 0;
const monthReads = [];
async function fixture(page) {
  await page.route("**/api/current", (r) =>
    r.fulfill({
      headers: { etag: '"fixture"' },
      json: { schemaVersion: 2, releaseId: "fixture" },
    }),
  );
  await page.route("**/api/catalog", async (r) => {
    catalogReads++;
    await new Promise((x) => setTimeout(x, delayCatalog));
    await r.fulfill({
      json: {
        schemaVersion: 2,
        timezone: "Asia/Shanghai",
        generatedAt: 1,
        revision: "fixture",
        queryMonthLimit: 0,
        months,
      },
    });
  });
  await page.route("**/api/month/*", async (r) => {
    const id = new URL(r.request().url()).pathname.split("/").pop();
    monthReads.push(id);
    await new Promise((x) => setTimeout(x, delayMonth));
    await r.fulfill({ json: blocks[id] });
  });
}
try {
  const p = await browser.newPage({ viewport: { width: 1280, height: 700 } });
  await fixture(p);
  await p.addInitScript(() => {
    HTMLMediaElement.prototype.play = function () {
      return Promise.reject(new DOMException("blocked", "NotAllowedError"));
    };
  });
  await p.goto(base);
  assert.equal(await p.locator("[data-browse-skeleton]").count(), 1);
  assert.equal(await p.getByText("范围内没有切片", { exact: true }).count(), 0);
  await p.waitForSelector("[data-continuous-browse] [role=button]");
  report.initialSkeleton = true;
  for (let i = 0; i < 5; i++) {
    await p.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await p.mouse.wheel(0, 700);
    await p.waitForTimeout(250);
  }
  await p.evaluate(() => scrollTo(0, 500));
  await p.waitForTimeout(400);
  const y = await p.evaluate(() => scrollY);
  await p.getByRole("tab", { name: "日卡片", exact: true }).click();
  await p.waitForTimeout(1300);
  await p.getByRole("tab", { name: "泳道时间轴", exact: true }).click();
  await p.waitForTimeout(1400);
  assert.ok(
    Math.abs((await p.evaluate(() => scrollY)) - y) < 30,
    "view roundtrip position",
  );
  report.viewRoundtrip = true;
  await p.evaluate(() => scrollTo(0, 0));
  await p.getByLabel("开始日期", { exact: true }).fill("2026-09-07");
  await p.getByLabel("结束日期", { exact: true }).fill("2026-11-25");
  await p.getByRole("button", { name: "生成并插入队列", exact: true }).click();
  await p.waitForTimeout(600);
  assert.ok(
    (await p.getByText("队列已就绪，点击播放", { exact: false }).count()) > 0,
    "autoplay rejection visible",
  );
  const snapshot = await p.evaluate(() =>
    JSON.parse(localStorage.getItem("anyun-session-v2") ?? "null"),
  );
  assert.equal(
    snapshot.queue.length,
    Object.values(blocks)
      .flatMap((b) => b.audios)
      .filter(
        (a) =>
          a.startAt >= Date.parse("2026-09-07T00:00:00+08:00") / 1000 &&
          a.startAt < Date.parse("2026-11-26T00:00:00+08:00") / 1000,
      ).length,
    "autoplay denial retains complete generated queue",
  );
  assert.ok(
    (await p.getByRole("button", { name: "播放", exact: true }).count()) > 0,
  );
  await p.screenshot({ path: evidence + "/autoplay-denied.png" });
  report.autoplayPrompt = true;
  await p.getByLabel("搜索", { exact: true }).click();
  await p.route("**/api/search?*", (r) =>
    r.fulfill({
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({ type: "progress", completed: 0, total: 2 }) +
        "\n" +
        JSON.stringify({
          type: "results",
          hits: [{ audio: blocks["2026-11"].audios[0] }],
        }) +
        "\n",
    }),
  );
  await p.getByLabel("搜索关键词").fill("fixture");
  await p.waitForTimeout(600);
  assert.ok(
    (await p.getByText("搜索未完成，保留已有结果", { exact: false }).count()) >
      0,
  );
  assert.ok(
    (await p.getByRole("button", { name: "Fixture 0", exact: false }).count()) >
      0,
  );
  await p.screenshot({ path: evidence + "/search-eof.png" });
  report.searchEOF = true;
  await p.close();
  // Fresh page so range fetches are not satisfied by the browsing cache.
  delayCatalog = 0;
  delayMonth = 500;
  const q = await browser.newPage({ viewport: { width: 1280, height: 700 } });
  await fixture(q);
  await q.addInitScript(
    (audio) =>
      localStorage.setItem(
        "anyun-session-v2",
        JSON.stringify({
          v: 2,
          queue: [{ queueEntryId: "existing-entry", audio }],
          cur: 0,
          t: 0,
        }),
      ),
    blocks["2026-11"].audios[0],
  );
  await q.goto(base);
  await q.waitForSelector("[data-continuous-browse] [role=button]");
  await q.getByLabel("开始日期", { exact: true }).fill("2026-09-07");
  await q.getByLabel("结束日期", { exact: true }).fill("2026-11-25");
  await q.getByRole("button", { name: "生成并插入队列", exact: true }).click();
  await q.waitForTimeout(100);
  assert.ok((await q.getByText(/已读取 \d\/3 块/).count()) > 0);
  await q.screenshot({ path: evidence + "/range-progress.png" });
  await q.getByRole("button", { name: "取消", exact: true }).click();
  await q.waitForTimeout(1000);
  const retained = await q.evaluate(
    () => JSON.parse(localStorage.getItem("anyun-session-v2")).queue,
  );
  assert.equal(retained.length, 1);
  assert.equal(retained[0].queueEntryId, "existing-entry");
  report.rangeProgressCancel = true;
  const before = catalogReads,
    reads = monthReads.length;
  await q.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow")),
  );
  await q.waitForTimeout(300);
  assert.ok(catalogReads > before);
  assert.equal(
    monthReads.length,
    reads,
    "resume refreshes only manifest when revisions unchanged",
  );
  report.resumeManifestOnly = true;
  await q.close();
  const r = await browser.newPage();
  delayMonth = 0;
  await r.clock.install({ time: new Date("2026-11-06T23:58:00+08:00") });
  let boundaryReads = 0;
  const boundaryMonthReads = [];
  let boundary = false;
  await r.route("**/api/current", (route) =>
    route.fulfill({
      headers: { etag: boundary ? '"after"' : '"before"' },
      json: { schemaVersion: 2, releaseId: boundary ? "after" : "before" },
    }),
  );
  await r.route("**/api/catalog", (route) => {
    boundaryReads++;
    return route.fulfill({
      json: {
        schemaVersion: 2,
        timezone: "Asia/Shanghai",
        generatedAt: 1,
        revision: boundary ? "after" : "before",
        queryMonthLimit: 2,
        months: boundary ? months.slice(0, 2) : months.slice(1),
      },
    });
  });
  await r.route("**/api/month/*", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    boundaryMonthReads.push(id);
    return route.fulfill({ json: blocks[id] });
  });
  await r.goto(base);
  await r.waitForSelector("[data-continuous-browse] [role=button]");
  boundary = true;
  await r.clock.setFixedTime(new Date("2026-11-07T00:02:00+08:00"));
  const boundaryBefore = boundaryReads;
  await r.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await r.waitForTimeout(400);
  assert.ok(boundaryReads > boundaryBefore);
  assert.ok(
    boundaryMonthReads.includes("2026-11"),
    "7th boundary loads new current business month",
  );
  const stable = boundaryMonthReads.length;
  await r.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow")),
  );
  await r.waitForTimeout(300);
  assert.equal(
    boundaryMonthReads.length,
    stable,
    "unchanged boundary refresh does not download all month bodies",
  );
  report.businessBoundaryResume = true;
  await r.close();
  await writeFile(
    evidence + "/plan-report.json",
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
}
