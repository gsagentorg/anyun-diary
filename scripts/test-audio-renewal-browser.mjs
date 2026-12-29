import assert from "node:assert/strict";
import { createServer } from "node:http";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
const samples = 16000 * 100,
  bytes = Buffer.alloc(44 + samples * 2);
bytes.write("RIFF");
bytes.writeUInt32LE(bytes.length - 8, 4);
bytes.write("WAVEfmt ", 8);
bytes.writeUInt32LE(16, 16);
bytes.writeUInt16LE(1, 20);
bytes.writeUInt16LE(1, 22);
bytes.writeUInt32LE(16000, 24);
bytes.writeUInt32LE(32000, 28);
bytes.writeUInt16LE(2, 32);
bytes.writeUInt16LE(16, 34);
bytes.write("data", 36);
bytes.writeUInt32LE(samples * 2, 40);
for (let i = 0; i < samples; i++)
  bytes.writeInt16LE(
    Math.round(Math.sin((i / 16000) * 440 * Math.PI * 2) * 1000),
    44 + i * 2,
  );
let issues = 0,
  ranges = 0,
  expired = 0;
const server = createServer((req, res) => {
  const u = new URL(req.url, "http://localhost");
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "no-store");
  if (u.pathname === "/resolve") {
    issues++;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        url:
          "http://127.0.0.1:" +
          server.address().port +
          "/media?until=" +
          (Date.now() + 6500),
        expiresAt: Date.now() + 6500,
      }),
    );
    return;
  }
  if (Date.now() > Number(u.searchParams.get("until"))) {
    expired++;
    res.writeHead(403);
    res.end();
    return;
  }
  res.setHeader("content-type", "audio/wav");
  res.setHeader("accept-ranges", "bytes");
  const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
  let start = 0,
    end = bytes.length - 1;
  if (match) {
    ranges++;
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), end) : end;
    res.statusCode = 206;
    res.setHeader(
      "content-range",
      "bytes " + start + "-" + end + "/" + bytes.length,
    );
  }
  res.setHeader("content-length", end - start + 1);
  res.end(bytes.subarray(start, end + 1));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
});
const page = await browser.newPage();
const key = "/api/audio/" + "b".repeat(64) + ".opus";
await page.route("**" + key + "?resolve=1", async (r) => {
  const response = await fetch(
    "http://127.0.0.1:" + server.address().port + "/resolve",
  );
  await r.fulfill({ json: await response.json() });
});
await page.route("**" + key, (r) => r.fulfill({ status: 404 }));
try {
  await page.goto(process.env.TEST_URL);
  await page.evaluate(async (key) => {
    const { attachAudioRenewal } = await import("/src/lib/audio-renewal.ts");
    window.errors = [];
    window.identity = "entry-a";
    window.media = new Audio();
    window.media.crossOrigin = "anonymous";
    window.media.preload = "metadata";
    window.renewal = attachAudioRenewal(
      window.media,
      () => window.identity,
      (e) => window.errors.push(e),
    );
    window.media.src = key;
    window.media.load();
    window.media.playbackRate = 1.25;
    window.media.volume = 0.3;
    await window.media.play();
  }, key);
  await page.waitForFunction(() => window.media.currentTime > 0.3);
  assert(issues === 1);
  await page.evaluate(() => window.media.pause());
  const before = await page.evaluate(() => window.media.currentTime);
  await page.waitForTimeout(7000);
  await page.evaluate(() => window.media.play());
  await page.waitForFunction((t) => window.media.currentTime > t + 0.3, before);
  assert.equal(issues, 2, "long pause renews once");
  await page.evaluate(() => window.media.pause());
  await page.waitForTimeout(7000);
  await page.evaluate(() => {
    window.media.currentTime = 70;
  });
  await page.waitForFunction(
    () =>
      window.media.currentTime >= 69 &&
      window.renewal.inspect().expiresAt > Date.now() + 5000,
  );
  await page.waitForTimeout(500);
  assert.equal(issues, 3, "expired seek renews once");
  const state = await page.evaluate(() => ({
    time: window.media.currentTime,
    paused: window.media.paused,
    rate: window.media.playbackRate,
    volume: window.media.volume,
    errors: window.errors,
    id: window.identity,
  }));
  assert(state.time >= 69 && state.time < 72);
  assert(state.paused);
  assert.equal(state.rate, 1.25);
  assert(Math.abs(state.volume - 0.3) < 0.01);
  assert.equal(state.id, "entry-a");
  assert.deepEqual(state.errors, []);
  assert(ranges > 0);
  await page.evaluate(() => window.media.dispatchEvent(new Event("error")));
  await page.waitForFunction(
    () => window.media.currentTime >= 69 && window.media.readyState >= 1,
  );
  await page.waitForTimeout(400);
  assert.equal(issues, 4, "private media error resolves a new URL");
  assert.equal(await page.evaluate(() => window.media.paused), true);
  console.log(
    JSON.stringify({
      mediaErrorRecovery: true,
      decodedAudio: true,
      longPauseRenewal: true,
      seekRenewalPaused: true,
      issues,
      ranges,
      expired,
      state,
    }),
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
