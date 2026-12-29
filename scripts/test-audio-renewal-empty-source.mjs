/**
 * 空源快速失败（audio-renewal 包装层防御）。
 *
 * 排障经历（本测试的由来）：用户报告视频"要等几十秒甚至一直转圈卡死"。
 * 静态读代码读了很久——交付链路、resolve 超时、HEVC 编码、moov 布局逐一排查，
 * 全部实测正常（307 3.5ms、Range 206 52ms、faststart 生效、Safari canPlayType
 * hvc1 = "probably"），始终没定位到根因。直到让用户在卡住页面的真实控制台里
 * 逐行探测元素状态，几条输出立刻钉死问题：
 *   <video>  rs=0 ns=0 src="" 但 paused=false   ← 空源却被 play()
 *   <audio>  rs=4 duration=431s src=/api/video/….mp4 ← 视频被装进了音频单例
 *   __anyunBound = undefined                    ← 内核从未绑定元素
 * 根因：会话恢复路径 ensureAudio() 无条件返回音频单例，视频源装错元素；
 * 用户点播放时 currentMedia() 返回空的 <video>，对空 src 元素调 play()
 * 不报错、不触发任何事件、promise 永远 pending —— UI 无限转圈。
 * 教训：媒体元素的"永远 pending"是静默失败，静态推演很难穷举元素状态组合；
 * 真实运行环境的几行状态探测胜过长时间读码。防御层因此必须把这种静默挂起
 * 变成显式快速失败，本测试用忠实还原该行为的 stub 锁住它。
 *
 * 覆盖：
 *  1. 从未赋源的元素：play() 立即 reject、fail 收到消息、原生 play 零调用、无网络请求；
 *  2. removeAttribute('src') + load() 清源后：同样快速失败（不是只在首次生效）；
 *  3. 快速失败不污染后续：重新赋有效源后 play() 正常走 resolve 并起播；
 *  4. 非媒体扩展名的 src（如页面 URL）视为无源，同样快速失败；
 *  5. 失败后 pause() / 再次 play() 状态一致，不残留 pending。
 */
import assert from "node:assert/strict";
import { attachAudioRenewal } from "../src/lib/audio-renewal.ts";

globalThis.location = { href: "https://example.invalid/" };

/** 贴近真实的媒体元素 stub：无 src 时 play() 返回永远 pending 的 promise（浏览器真实行为）。 */
class Media extends EventTarget {
  #src = "";
  currentTime = 0;
  playbackRate = 1;
  volume = 1;
  muted = false;
  paused = true;
  error = null;
  nativePlays = 0;
  get src() {
    return this.#src;
  }
  set src(v) {
    this.#src = String(v);
  }
  getAttribute(name) {
    return name === "src" ? this.#src || null : null;
  }
  removeAttribute(name) {
    if (name === "src") this.#src = "";
  }
  load() {
    this.currentTime = 0;
    queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
  }
  pause() {
    this.paused = true;
  }
  play() {
    this.nativePlays++;
    if (!this.#src) return new Promise(() => {}); // 空源：永远 pending，无事件
    this.paused = false;
    return Promise.resolve();
  }
}

const AUDIO_KEY = "/api/audio/" + "a".repeat(64) + ".opus";
let fetchCalls = 0;
globalThis.fetch = async () => {
  fetchCalls++;
  return Response.json({
    url: "https://cdn.example.invalid/object",
    expiresAt: null,
  });
};

/** 给 play() 的 promise 加超时护栏：一旦回归为「永远 pending」，测试要红而不是挂死。 */
const withDeadline = (p, ms = 2000) =>
  Promise.race([
    p,
    new Promise((_, reject) =>
      setTimeout(
        () =>
          reject(new Error("play() 未在期限内 settle（回归为无限 pending）")),
        ms,
      ).unref?.(),
    ),
  ]);

// ---- 1. 从未赋源：立即 reject + fail 回调 + 原生 play 零调用 + 零网络 ----
{
  const el = new Media();
  const failures = [];
  attachAudioRenewal(
    el,
    () => "track-1",
    (m) => failures.push(m),
  );
  await assert.rejects(withDeadline(el.play()), /没有可播放的媒体源/);
  assert.equal(failures.length, 1, "fail 回调恰好一次");
  assert.match(failures[0], /没有可播放的媒体源/);
  assert.equal(el.nativePlays, 0, "原生 play 绝不能被调用（否则永远 pending）");
  assert.equal(fetchCalls, 0, "空源不产生任何网络请求");
  assert.equal(el.paused, true, "元素保持暂停");
}

// ---- 2. 清源后同样快速失败（防御不是只在首次生效） ----
{
  const el = new Media();
  const failures = [];
  attachAudioRenewal(
    el,
    () => "track-2",
    (m) => failures.push(m),
  );
  el.src = AUDIO_KEY;
  el.load();
  await withDeadline(el.play());
  assert.equal(el.nativePlays, 1, "有源时正常起播");
  el.removeAttribute("src");
  el.load();
  await assert.rejects(withDeadline(el.play()), /没有可播放的媒体源/);
  assert.equal(el.nativePlays, 1, "清源后原生 play 不再被调用");
  assert.equal(failures.length, 1);
}

// ---- 3. 快速失败不污染后续：重新赋源即恢复 ----
{
  const el = new Media();
  const failures = [];
  attachAudioRenewal(
    el,
    () => "track-3",
    (m) => failures.push(m),
  );
  await assert.rejects(withDeadline(el.play()), /没有可播放的媒体源/);
  el.src = AUDIO_KEY;
  el.load();
  await withDeadline(el.play());
  assert.equal(el.paused, false, "重新赋源后正常起播");
  assert.equal(failures.length, 1, "恢复后不再追加失败消息");
  assert.ok(fetchCalls >= 1, "恢复路径走了在线 resolve");
}

// ---- 4. 非媒体 src 视为无源 ----
{
  const el = new Media();
  const failures = [];
  attachAudioRenewal(
    el,
    () => "track-4",
    (m) => failures.push(m),
  );
  el.src = "https://example.invalid/some/page.html";
  el.load();
  await assert.rejects(withDeadline(el.play()), /没有可播放的媒体源/);
  assert.equal(el.nativePlays, 0);
  assert.equal(failures.length, 1);
}

// ---- 5. 失败后状态一致：pause 不抛、重复 play 仍是同样的快速失败 ----
{
  const el = new Media();
  const failures = [];
  attachAudioRenewal(
    el,
    () => "track-5",
    (m) => failures.push(m),
  );
  await assert.rejects(withDeadline(el.play()), /没有可播放的媒体源/);
  el.pause();
  await assert.rejects(withDeadline(el.play()), /没有可播放的媒体源/);
  assert.equal(failures.length, 2, "每次空源 play 都如实报告");
  assert.equal(el.nativePlays, 0);
  assert.equal(el.paused, true);
}

console.log(
  "empty-source guard: immediate reject + fail callback, no native play on empty src, recovery after re-source, non-media src rejected, repeatable failure — passed",
);
