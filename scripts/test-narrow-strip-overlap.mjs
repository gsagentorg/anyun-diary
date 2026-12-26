/** Issue #10: on a narrow viewport the time-compression strip must only occupy the gaps
 * left over by the track cards — its rendered bounds must never intersect a card, and it must
 * stay visibly painted wherever no card covers it. Synthetic data, offline, Chromium only; no live APIs.
 * Evidence is geometry (card/strip rect intersection) plus pixels (strip column sampled with the
 * cards painted and again with every card hidden, so "visible outside" and "no dependency on
 * card paint" are both measured). */
import assert from 'node:assert/strict';
import http from 'node:http';
import { monthBounds, monthIdAt } from '../src/lib/month.js';

const { PLAYWRIGHT_MODULE, CHROMIUM_PATH } = process.env;
if (!PLAYWRIGHT_MODULE || !CHROMIUM_PATH) throw Error('Set PLAYWRIGHT_MODULE and CHROMIUM_PATH; missing browser is a failure, not a skip');
const { chromium } = await import(PLAYWRIGHT_MODULE);

const now = Math.floor(Date.now() / 1000);
const today = Math.floor((now + 28800) / 86400) * 86400 - 28800;
// 12:00 Shanghai: a cluster of short slices (min-width layout pushes the last card into the
// following blank) plus two late slices so the lane keeps a wide blank strip as well.
const start = today - 3 * 86400 + 12 * 3600;
const id = monthIdAt(start), bounds = monthBounds(id);
const specs = [
  ...Array.from({ length: 10 }, (_, i) => ({ offset: i * 120, duration: 60 })),
  { offset: 11 * 3600, duration: 60 },
  { offset: 11 * 3600 + 600, duration: 60 },
];
// Same-origin cache keys require the real 64-hex audio route shape, otherwise the
// availability query reports "unknown" instead of the confirmed "missing" we need.
const hashes = specs.map((_, i) => (i + 1).toString(16).padStart(2, '0').repeat(32));
const tracks = specs.map((s, i) => ({
  id: 'fixture-' + i, file: 'synthetic-' + i + '.wav', opus: 'audio/' + hashes[i] + '.opus',
  title: 'Synthetic ' + i, startAt: start + s.offset, duration: s.duration, monthId: id, lyrics: [],
}));
const month = { schemaVersion: 2, id, revision: 'fixture-month', audios: tracks };
const manifest = {
  schemaVersion: 2, timezone: 'Asia/Shanghai', generatedAt: now, revision: 'fixture-release',
  months: [{ id, ...bounds, count: tracks.length, revision: month.revision, key: 'months/fixture.json', available: true }],
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');

const servers = [], contexts = [];
let browser, serverErrors = [];
async function listen(server) {
  servers.push(server);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return 'http://127.0.0.1:' + server.address().port;
}

try {
  process.env.PUBLIC_AUDIO_BASE = '';
  const { handler } = await import('../build/handler.js');
  const origin = await listen(http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture.invalid');
    const json = v => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
    if (u.pathname === '/api/current') return json({ schemaVersion: 2, releaseId: 'c'.repeat(64), key: 'releases/' + 'c'.repeat(64) + '/manifest.json' });
    if (u.pathname === '/api/catalog') return json(manifest);
    if (u.pathname.startsWith('/api/month/')) return json(month);
    if (u.pathname.startsWith('/brand/')) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); return res.end(png); }
    // No live API/storage media is reachable: every offline verdict below is a real cache miss.
    if (u.pathname.startsWith('/api/')) { res.writeHead(404); return res.end(); }
    if (!(u.pathname === '/' || u.pathname === '/service-worker.js' || u.pathname.startsWith('/_app/') || ['/favicon', '/icon', '/manifest'].some(p => u.pathname.startsWith(p)))) { res.writeHead(404); return res.end(); }
    Promise.resolve(handler(req, res)).catch(e => { serverErrors.push(e.message); if (!res.headersSent) res.writeHead(500); res.end(); });
  }));
  browser = await chromium.launch({ executablePath: CHROMIUM_PATH, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, serviceWorkers: 'block', timezoneId: 'Asia/Shanghai' });
  contexts.push(context);
  const blocked = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith('blob:') || url.startsWith('data:')) return route.continue();
    if (new URL(url).origin === origin) return route.continue();
    blocked.push(url);
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-continuous-browse][data-cached-months="1"]');
  await page.getByRole('tab', { name: '泳道时间轴', exact: true }).click();
  await page.waitForSelector('[data-timeline-container] [data-track-card]');
  await page.evaluate(() => document.querySelector('[data-timeline-container]')?.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(150);

  // Offline with no cached audio: every visible track resolves to the confirmed "missing" state.
  await context.setOffline(true);
  await page.waitForFunction(() => navigator.onLine === false);
  await page.waitForFunction(() => document.querySelectorAll('[data-offline-availability="missing"]').length > 0);
  const dimmed = await page.locator('[data-track-card]').evaluateAll(cards => cards.filter(el => el.closest('[data-offline-availability]')?.dataset.offlineAvailability === 'missing').length);
  assert.ok(dimmed > 0, 'offline uncached track cards must be marked unavailable and dimmed');

  const geometry = await page.evaluate(() => {
    const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    return {
      cards: [...document.querySelectorAll('[data-track-card]')].map(el => ({ ...rect(el), dimmed: el.closest('[data-offline-availability]')?.dataset.offlineAvailability === 'missing' })),
      strips: [...document.querySelectorAll('[data-compression-strip]')].map(rect),
      viewport: { w: innerWidth, h: innerHeight },
    };
  });
  assert.ok(geometry.cards.length > 1, 'synthetic lane must render track cards');
  assert.ok(geometry.strips.length > 0, 'compressed lane must render time-compression strips');

  const shot = async () => (await page.screenshot()).toString('base64');
  const visible = await shot();
  await page.evaluate(() => { for (const el of document.querySelectorAll('[data-track-card]')) el.style.visibility = 'hidden'; });
  const hidden = await shot();
  await page.evaluate(() => { for (const el of document.querySelectorAll('[data-track-card]')) el.style.visibility = ''; });

  const verdict = await page.evaluate(async ({ a, b, geometry }) => {
    const decode = async b64 => {
      const bin = atob(b64), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bmp.width, bmp.height), ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      return ctx.getImageData(0, 0, bmp.width, bmp.height);
    };
    const A = await decode(a), B = await decode(b);
    const px = (img, x, y) => { const i = (Math.round(y) * img.width + Math.round(x)) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
    const delta = (p, q) => Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));

    // 几何：压缩条与卡片渲染矩形不得相交（带 0 容差）
    const intersects = [];
    for (const s of geometry.strips) {
      for (const c of geometry.cards) {
        const ix = Math.min(s.x + s.w, c.x + c.w) - Math.max(s.x, c.x);
        const iy = Math.min(s.y + s.h, c.y + c.h) - Math.max(s.y, c.y);
        if (ix > 0 && iy > 0) intersects.push({ x: s.x, w: s.w, cardX: c.x, cardW: c.w, ix: +ix.toFixed(2), iy: +iy.toFixed(2) });
      }
    }
    // 裁剪确实发生过：至少一格压缩条的边界紧贴某张卡片边缘（≤2px）
    const clipped = geometry.strips.some(s => geometry.cards.some(c => Math.abs(s.x - (c.x + c.w)) <= 2 || Math.abs(c.x - (s.x + s.w)) <= 2));

    // 像素：找一格完全不被卡片覆盖的压缩条列，与同行背景对比
    let sample = null;
    for (const s of geometry.strips) {
      const bandY = s.y + s.h / 2;
      for (let x = Math.ceil(s.x) + 1; x <= Math.floor(s.x + s.w) - 1; x++) {
        if (x < 2 || x > A.width - 2) continue;
        if (geometry.cards.some(c => x >= c.x - 1 && x <= c.x + c.w + 1)) continue;
        const strength = delta(px(A, x, bandY), px(A, x, s.y - 4));
        if (!(strength > 0)) continue;
        const cur = { x, bandY, strength, unchanged: delta(px(A, x, bandY), px(B, x, bandY)) };
        if (!sample || strength > sample.strength) sample = cur;
      }
    }
    // 卡片与压缩条同时可见时的最大不透明度关系不再依赖卡片覆盖：遮住卡片不得改变任何条纹像素
    let toggleDelta = 0;
    for (const s of geometry.strips) {
      const bandY = s.y + s.h / 2;
      for (let x = Math.ceil(s.x) + 1; x <= Math.floor(s.x + s.w) - 1; x++) {
        if (x < 2 || x > A.width - 2) continue;
        toggleDelta = Math.max(toggleDelta, delta(px(A, x, bandY), px(B, x, bandY)));
      }
    }
    return { intersects, clipped, sample, toggleDelta, strips: geometry.strips.length, size: { w: A.width, h: A.height }, scale: A.width / geometry.viewport.w };
  }, { a: visible, b: hidden, geometry });

  assert.equal(verdict.scale, 1, 'pixel sampling assumes deviceScaleFactor 1');
  assert.deepEqual(verdict.intersects, [], 'compression strips must not intersect any track card: ' + JSON.stringify(verdict.intersects.slice(0, 4)));
  assert.ok(verdict.clipped, 'fixture must exercise clipping: some strip edge must sit flush against a card edge');
  assert.ok(verdict.sample, 'strip must be measured where no card covers it');
  assert.ok(verdict.sample.strength >= 25, 'strip must stay visibly painted in the leftover gap: ' + JSON.stringify(verdict.sample));
  assert.ok(verdict.sample.unchanged <= 2, 'hiding cards must not change strip pixels (no strip under a card): ' + JSON.stringify(verdict.sample));
  assert.ok(verdict.toggleDelta <= 2, 'card visibility must not alter any strip pixel: ' + verdict.toggleDelta);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(serverErrors, []);
  assert.deepEqual(blocked, []);
  console.log('narrow strip overlap:', JSON.stringify({
    viewport: geometry.viewport, cards: geometry.cards.length, strips: verdict.strips,
    clipped: verdict.clipped, intersects: verdict.intersects.length,
    sample: verdict.sample && { x: verdict.sample.x, strength: verdict.sample.strength, unchanged: verdict.sample.unchanged },
    toggleDelta: verdict.toggleDelta,
    engine: 'Chromium; not iOS',
  }));
  // 宽屏（owner 在 1280×800 上量到 0 相交）：同一页重排后仍须零相交。
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(250);
  const wide = await page.evaluate(() => {
    const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    const cards = [...document.querySelectorAll('[data-track-card]')].map(rect);
    const strips = [...document.querySelectorAll('[data-compression-strip]')].map(rect);
    const hits = [];
    for (const s of strips) for (const c of cards) {
      const ix = Math.min(s.x + s.w, c.x + c.w) - Math.max(s.x, c.x);
      const iy = Math.min(s.y + s.h, c.y + c.h) - Math.max(s.y, c.y);
      if (ix > 0 && iy > 0) hits.push({ x: s.x, w: s.w });
    }
    return { cards: cards.length, strips: strips.length, hits: hits.length };
  });
  assert.ok(wide.cards > 1 && wide.strips > 0, 'wide viewport must still render cards and strips: ' + JSON.stringify(wide));
  assert.equal(wide.hits, 0, 'wide viewport must have zero card/strip intersections: ' + JSON.stringify(wide));
  console.log('narrow-strip-overlap: passed at 390 and 1280 (synthetic data, offline, geometry + pixel evidence)');
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close();
  for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
