import { mkdir, writeFile } from "node:fs/promises";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--no-sandbox"],
});
try {
  const page = await browser.newPage();
  await page.goto(process.env.TEST_URL ?? "http://127.0.0.1:5173");
  const result = await page.evaluate(() => {
    const audio = {
      id: "representative",
      monthId: "2026-11",
      startAt: 1794000000,
      file: "fixture.opus",
      opus: "audio/fixture.opus",
      title: "代表性含歌词音频",
      duration: 240,
      lyricsFingerprint: "fixture",
      lyrics: Array.from({ length: 80 }, (_, i) => ({
        t: i * 3,
        text: "代表性中文歌词行，用于本地队列内存和序列化测量 " + i,
      })),
    };
    const samples = [];
    for (const count of [100, 250, 500, 1000, 2000]) {
      const rows = Array.from({ length: count }, (_, i) => ({
        queueEntryId: "entry-" + i,
        audio: { ...audio, id: "audio-" + i },
      }));
      const times = [];
      let bytes = 0;
      for (let i = 0; i < 7; i++) {
        const start = performance.now();
        const json = JSON.stringify(rows);
        bytes = new TextEncoder().encode(json).length;
        JSON.parse(json);
        times.push(performance.now() - start);
      }
      samples.push({
        count,
        bytes,
        medianMs: times.sort((a, b) => a - b)[3],
        maxMs: Math.max(...times),
      });
    }
    return {
      fixture: {
        lyricLines: 80,
        description:
          "synthetic CJK lyric snapshots; distinct queue entries; stringify+UTF8+parse",
      },
      samples,
      deviceMemory: navigator.deviceMemory,
    };
  });
  const dir =
    process.env.HOME + "/.openclaw/workspace/artifacts/anyun-legend-audit";
  await mkdir(dir, { recursive: true });
  await writeFile(
    dir + "/queue-measurement.json",
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
