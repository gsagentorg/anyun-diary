/**
 * 品牌图运行时回归（issue #13）：真实 Chromium + 两个独立 HTTP 源。
 *
 * 覆盖：
 *  A. 页面源 ≠ 图片源：avatar/cover 都从 PUBLIC_BRAND_BASE 指定的跨域源解码渲染，
 *     不依赖 CORS 响应头（<img> 不带 crossorigin）。
 *  B. 替换图片不需要重建：只改图片源字节，同一个应用进程/同一份 build 下重新加载即生效。
 *  C. 缺图降级：图片源 404 时两张图都变占位，且每张最多请求两次（首次 + 一次重试）。
 *  D. Capacitor 形态（模拟）：静态壳没有 /brand/，页面初始无可用品牌源 → 占位；
 *     用户在后台地址 sheet 里配置后端后，品牌图切到 <backend>/brand/ 并真实渲染。
 *     （Chromium 里用 globalThis.CapacitorCustomPlatform 模拟原生平台，不是真机。）
 *
 * 运行（本机）：
 *   CHROMIUM_PATH=/home/user/.local/opt/chrome-linux64/chrome \
 *   WS_MODULE=file:///home/user/.openclaw/extensions/systemone/node_modules/ws/index.js \
 *   pnpm run test:brand:cors
 *
 * 脚本默认先以 PUBLIC_LIVE_ROOM_ID=1 构建（封面在直播间区块里，构建期开关）；
 * 设 BRAND_TEST_SKIP_BUILD=1 可复用现有 build/（前提是同样带 PUBLIC_LIVE_ROOM_ID=1）。
 * 只服务 127.0.0.1，不访问任何外部地址；图片源故意不返回 Access-Control-Allow-Origin。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { launchChrome, openPage } from "./cdp-session.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!process.env.CHROMIUM_PATH)
  throw Error(
    "Set CHROMIUM_PATH to a Chromium binary; a missing browser is a failure, not a skip",
  );
if (!process.env.WS_MODULE)
  throw Error("Set WS_MODULE to a usable ws module path");

let checks = 0;
function ok(name) {
  checks += 1;
  console.log("PASS " + name);
}

// ---------- 最小 PNG/JPEG 生成（无第三方依赖） ----------
function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}
function png(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = 1 + width * 3;
  const raw = Buffer.alloc(height * row);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * row + 1 + x * 3;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const JPEG_1x1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64",
);

// ---------- 图片源：跨域、无 CORS 头、可切换 404 ----------
const imageState = {
  avatar: png(2, 2, [220, 30, 30]),
  cover: JPEG_1x1,
  missing: false,
  hits: { "avatar.png": 0, "cover.jpg": 0 },
  // 权威源夹具：带任意 Referer 返回 403，无 Referer 返回 200（模拟 B 站 CDN 防盗链）。
  authoritativeAvatar: png(4, 3, [30, 120, 220]),
  authoritativeCover: JPEG_1x1,
  authoritativeMissing: false,
  hotlinkGuard: false,
  hotlinkHits: 0,
  authoritativeHits: { "avatar.png": 0, "cover.jpg": 0 },
};
const imageServer = http.createServer((req, res) => {
  const path = new URL(req.url, "http://fixture.invalid").pathname;
  const authoritativeFile = path.startsWith("/authoritative/")
    ? path.slice("/authoritative/".length)
    : "";
  if (authoritativeFile === "avatar.png" || authoritativeFile === "cover.jpg") {
    imageState.authoritativeHits[authoritativeFile] += 1;
    if (imageState.hotlinkGuard && req.headers.referer) {
      imageState.hotlinkHits += 1;
      res.writeHead(403, { "cache-control": "no-store" });
      return res.end();
    }
    if (imageState.authoritativeMissing) {
      res.writeHead(404, { "cache-control": "no-store" });
      return res.end();
    }
    const bytes =
      authoritativeFile === "avatar.png"
        ? imageState.authoritativeAvatar
        : imageState.authoritativeCover;
    res.writeHead(200, {
      "content-type":
        authoritativeFile === "avatar.png" ? "image/png" : "image/jpeg",
      "content-length": String(bytes.length),
      "cache-control": "no-store",
    });
    return res.end(bytes);
  }
  const file = path.startsWith("/brand/") ? path.slice("/brand/".length) : "";
  if (file === "avatar.png" || file === "cover.jpg") {
    imageState.hits[file] += 1;
    if (imageState.missing) {
      // 故意不带 CORS 头，也不缓存失败：用例要验证 <img> 无 CORS 也可跨域显示。
      res.writeHead(404, { "cache-control": "no-store" });
      return res.end();
    }
    const bytes = file === "avatar.png" ? imageState.avatar : imageState.cover;
    res.writeHead(200, {
      "content-type": file === "avatar.png" ? "image/png" : "image/jpeg",
      "content-length": String(bytes.length),
      "cache-control": "no-store",
    });
    return res.end(bytes);
  }
  res.writeHead(404, { "cache-control": "no-store" });
  res.end();
});
await new Promise((resolve, reject) => {
  imageServer.once("error", reject);
  imageServer.listen(0, "127.0.0.1", resolve);
});
const imageOrigin = "http://127.0.0.1:" + imageServer.address().port;

// ---------- 构建 ----------
if (process.env.BRAND_TEST_SKIP_BUILD !== "1") {
  const build = spawnSync("pnpm", ["run", "build"], {
    cwd: root,
    env: { ...process.env, PUBLIC_LIVE_ROOM_ID: "1" },
    encoding: "utf8",
  });
  if (build.status !== 0) {
    process.stderr.write(build.stdout ?? "");
    process.stderr.write(build.stderr ?? "");
    throw new Error("pnpm run build failed (needed for the app fixture)");
  }
}
const handlerPath = join(root, "build", "handler.js");
const handlerMtime = (await stat(handlerPath)).mtimeMs;

// ---------- 应用固定装置：子进程按各自 PUBLIC_BRAND_BASE 启动 ----------
const appChildren = new Set();
function startApp({ publicBrandBase, live }) {
  const childCode = [
    "import http from 'node:http';",
    "const { handler } = await import(" +
      JSON.stringify("file://" + handlerPath) +
      ");",
    "const json = (res, body, status = 200) => {",
    "  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });",
    "  res.end(JSON.stringify(body));",
    "};",
    "const server = http.createServer((req, res) => {",
    "  const path = new URL(req.url, 'http://fixture.invalid').pathname;",
    // live:null 走“状态未知”的兜底版式：封面只有一个 <img> 实例，重试次数可精确断言。
    "  if (path === '/api/live') return json(res, " +
      JSON.stringify(live) +
      ");",
    "  if (path === '/api/current') return json(res, { error: 'fixture' }, 503);",
    "  if (path === '/brand/' || path.startsWith('/brand/')) { res.writeHead(404); return res.end(); }",
    "  Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });",
    "});",
    "server.listen(0, '127.0.0.1', () => console.log('PORT ' + server.address().port));",
  ].join("\n");
  const env = { ...process.env };
  delete env.PUBLIC_BRAND_BASE;
  if (publicBrandBase) env.PUBLIC_BRAND_BASE = publicBrandBase;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", childCode],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  appChildren.add(child);
  child.once("exit", () => appChildren.delete(child));
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const origin = new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      const match = /PORT (\d+)/.exec(stdout);
      if (!match) return;
      child.stdout.removeAllListeners("data");
      resolve("http://127.0.0.1:" + match[1]);
    });
    child.once("exit", (code) =>
      reject(
        new Error(
          "app fixture exited early (" + code + "): " + stderr.slice(0, 500),
        ),
      ),
    );
  });
  return { child, origin };
}

const unknownLive = {
  live: null,
  title: null,
  area: null,
  cover: null,
  avatar: null,
  checkedAt: "2026-12-07T00:00:00.000Z",
};
const webApp = startApp({
  publicBrandBase: imageOrigin + "/brand/",
  live: unknownLive,
});
const nativeApp = startApp({ publicBrandBase: "", live: unknownLive });
const authoritativeApp = startApp({
  publicBrandBase: "",
  live: {
    live: false,
    title: "fixture",
    area: null,
    cover: imageOrigin + "/authoritative/cover.jpg",
    avatar: imageOrigin + "/authoritative/avatar.png",
    checkedAt: "2026-12-07T00:00:00.000Z",
  },
});
const webOrigin = await webApp.origin;
const nativeOrigin = await nativeApp.origin;
const authoritativeOrigin = await authoritativeApp.origin;
console.log(
  "fixtures: web=" +
    webOrigin +
    " native=" +
    nativeOrigin +
    " authoritative=" +
    authoritativeOrigin +
    " brand=" +
    imageOrigin,
);

// ---------- 浏览器 ----------
const chrome = await launchChrome();
const page = await openPage(chrome.port);
const brandRequests = [];
const exceptions = [];
const consoleErrors = [];
page.on((message) => {
  if (message.method === "Network.requestWillBeSent") {
    const url = new URL(message.params.request.url);
    if (url.pathname.startsWith("/brand/"))
      brandRequests.push({
        url: message.params.request.url,
        origin: url.origin,
      });
  }
  if (message.method === "Runtime.exceptionThrown")
    exceptions.push(message.params.exceptionDetails.text ?? "exception");
  if (
    message.method === "Runtime.consoleAPICalled" &&
    message.params.type === "error"
  ) {
    consoleErrors.push(
      message.params.args
        .map((arg) => arg.value ?? arg.description ?? arg.type)
        .join(" "),
    );
  }
});

const imageInfo = () =>
  page.evaluate(
    "JSON.stringify(Array.from(document.querySelectorAll('[data-brand-image]')).map((i) => ({ src: i.getAttribute('src'), origin: new URL(i.getAttribute('src'), location.href).origin, nw: i.naturalWidth, nh: i.naturalHeight, complete: i.complete, crossorigin: i.hasAttribute('crossorigin'), alt: i.getAttribute('alt') })))",
  );
const placeholders = () =>
  page.evaluate(
    "JSON.stringify(Array.from(document.querySelectorAll('[data-brand-placeholder]')).map((p) => ({ label: p.getAttribute('aria-label'), text: p.textContent })))",
  );
const waitImages = (timeout = 15000) =>
  page.waitFor(
    "(() => { const imgs = [...document.querySelectorAll('[data-brand-image]')]; return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0); })()",
    { timeout, label: "品牌图解码完成" },
  );

try {
  // ================= A. 页面源 ≠ 图片源 =================
  await page.navigate(webOrigin);
  await waitImages();
  const loaded = JSON.parse(await imageInfo());
  const avatar = loaded.find((i) => i.alt === "安允日记");
  const cover = loaded.find((i) => i.alt === "直播间封面");
  assert.ok(avatar && cover, "两张品牌图都应渲染: " + JSON.stringify(loaded));
  for (const image of [avatar, cover])
    assert.equal(
      image.origin,
      imageOrigin,
      "图片必须来自独立图片源: " + image.src,
    );
  assert.equal(avatar.nw, 2);
  assert.equal(avatar.nh, 2);
  assert.equal(cover.nw, 1);
  assert.equal(cover.nh, 1);
  assert.ok(
    loaded.every((i) => i.crossorigin === false),
    "<img> 不应设置 crossorigin",
  );
  assert.equal(
    JSON.parse(await placeholders()).length,
    0,
    "加载成功时不应出现占位",
  );
  ok(
    "跨域品牌图（avatar + cover）真实解码渲染，src 指向图片源，无 crossorigin",
  );

  // ================= B. 替换图片无需重建 =================
  imageState.avatar = png(5, 7, [30, 180, 30]);
  await page.navigate(webOrigin);
  await waitImages();
  const replaced = JSON.parse(await imageInfo()).find(
    (i) => i.alt === "安允日记",
  );
  assert.equal(replaced.nw, 5);
  assert.equal(replaced.nh, 7);
  assert.equal(
    (await stat(handlerPath)).mtimeMs,
    handlerMtime,
    "替换图片不应触发应用重建",
  );
  ok("替换图片源字节后重新加载即生效（5×7），应用构建产物未变化");

  // ================= C. 缺图降级 =================
  imageState.missing = true;
  imageState.hits["avatar.png"] = 0;
  imageState.hits["cover.jpg"] = 0;
  await page.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.navigate(webOrigin);
  await page.waitFor(
    "document.querySelectorAll('[data-brand-placeholder]').length === 2",
    { timeout: 15000, label: "两张图都降级为占位" },
  );
  const fallbacks = JSON.parse(await placeholders());
  assert.deepEqual(
    fallbacks.map((p) => p.label).sort(),
    ["安允日记", "直播间封面"].sort(),
  );
  assert.equal(
    await page.evaluate(
      "document.querySelectorAll('[data-brand-image]').length",
    ),
    0,
    "失败后不应继续渲染 <img>",
  );
  const hitsAtFallback = { ...imageState.hits };
  await sleep(1500);
  assert.deepEqual(
    imageState.hits,
    hitsAtFallback,
    "占位后不得继续请求（无重试风暴）",
  );
  assert.ok(
    imageState.hits["avatar.png"] <= 2 && imageState.hits["cover.jpg"] <= 2,
    "每张图最多两次请求: " + JSON.stringify(imageState.hits),
  );
  assert.deepEqual(exceptions, [], "不应有未捕获异常");
  ok("缺图时两张图都降级为占位，每张最多请求两次，无未捕获异常");

  // ================= D. Capacitor 形态：配置后端后品牌图跟随 =================
  imageState.missing = false;
  imageState.avatar = png(3, 4, [30, 30, 220]);
  exceptions.length = 0;
  // 在页面脚本执行前模拟原生平台；并清掉可能残留的后端配置。
  const capacitorScript = await page.send(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source:
        "try { globalThis.CapacitorCustomPlatform = { name: 'ios' }; localStorage.removeItem('anyun-backend-v1'); } catch (error) {}",
    },
  );
  await page.navigate(nativeOrigin);
  await page.waitFor("document.querySelector('input[type=url]')", {
    timeout: 15000,
    label: "后端地址 sheet 出现",
  });
  await page.waitFor(
    "document.querySelectorAll('[data-brand-placeholder]').length === 2",
    { timeout: 15000, label: "未配置后端时两张图先降级为占位" },
  );
  assert.equal(
    await page.evaluate(
      "document.querySelectorAll('[data-brand-image]').length",
    ),
    0,
  );
  ok("Capacitor 形态：未配置后端时没有同源 /brand/，品牌图降级为占位");

  imageState.hits["avatar.png"] = 0;
  imageState.hits["cover.jpg"] = 0;
  await page.evaluate(
    "(() => {" +
      " const input = document.querySelector('input[type=url]');" +
      " const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;" +
      " setter.call(input, " +
      JSON.stringify(imageOrigin) +
      ");" +
      " input.dispatchEvent(new Event('input', { bubbles: true }));" +
      " const form = input.closest('form');" +
      " form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));" +
      " return true;" +
      "})()",
  );
  await waitImages(15000);
  const nativeLoaded = JSON.parse(await imageInfo());
  assert.equal(
    nativeLoaded.length,
    2,
    "配置后端后两张图都应渲染: " + JSON.stringify(nativeLoaded),
  );
  for (const image of nativeLoaded)
    assert.equal(
      image.origin,
      imageOrigin,
      "配置后端后品牌图必须走 <backend>/brand/: " + image.src,
    );
  assert.ok(
    imageState.hits["avatar.png"] >= 1 && imageState.hits["cover.jpg"] >= 1,
    "图片源应收到配置后端的请求",
  );
  assert.equal(JSON.parse(await placeholders()).length, 0);
  assert.equal(
    await page.evaluate("localStorage.getItem('anyun-backend-v1')"),
    imageOrigin,
  );
  assert.deepEqual(exceptions, [], "配置后端后不应有未捕获异常");
  ok(
    "Capacitor 形态：配置后端后品牌图切到 <backend>/brand/ 并真实渲染（源变化会重置失败计数）",
  );

  // 离开 Capacitor 模拟：移除注入脚本，后续 Web 用例不能再被识别成原生。
  await page.send("Page.removeScriptToEvaluateOnNewDocument", {
    identifier: capacitorScript.identifier,
  });

  // ================= E. 权威直播源直连（Referer 防盗链） =================
  imageState.hotlinkGuard = true;
  imageState.authoritativeMissing = false;
  imageState.authoritativeAvatar = png(4, 3, [30, 120, 220]);
  imageState.hotlinkHits = 0;
  imageState.authoritativeHits["avatar.png"] = 0;
  imageState.authoritativeHits["cover.jpg"] = 0;
  exceptions.length = 0;
  await page.navigate(authoritativeOrigin);
  await waitImages(15000);
  const liveImages = JSON.parse(await imageInfo());
  const liveAvatar = liveImages.find((i) => i.alt === "安允日记");
  const liveCover = liveImages.find((i) => i.alt === "直播间封面");
  assert.ok(
    liveAvatar && liveCover,
    "权威源两张图都应渲染: " + JSON.stringify(liveImages),
  );
  assert.equal(liveAvatar.src, imageOrigin + "/authoritative/avatar.png");
  assert.equal(liveCover.src, imageOrigin + "/authoritative/cover.jpg");
  assert.equal(liveAvatar.nw, 4);
  assert.equal(liveAvatar.nh, 3);
  const referrerPolicy = await page.evaluate(
    "Array.from(document.querySelectorAll('[data-brand-image]')).find((i) => i.getAttribute('alt') === '安允日记').getAttribute('referrerpolicy')",
  );
  assert.equal(referrerPolicy, "no-referrer");
  assert.equal(
    imageState.hotlinkHits,
    0,
    "带 Referer 的请求应被夹具 403；0 次拒绝说明 no-referrer 生效",
  );
  assert.equal(JSON.parse(await placeholders()).length, 0);
  ok(
    "权威直播源直连：Referer 防盗链夹具下仍真实渲染，<img> 带 referrerpolicy=no-referrer",
  );

  imageState.authoritativeAvatar = png(6, 8, [220, 120, 30]);
  await page.navigate(authoritativeOrigin);
  await waitImages(15000);
  const replacedLive = JSON.parse(await imageInfo()).find(
    (i) => i.alt === "安允日记",
  );
  assert.equal(replacedLive.nw, 6);
  assert.equal(replacedLive.nh, 8);
  assert.equal(imageState.hotlinkHits, 0);
  ok("权威直播源替换图片后重载生效（6×8），无需重建");

  imageState.authoritativeMissing = true;
  imageState.authoritativeHits["avatar.png"] = 0;
  imageState.authoritativeHits["cover.jpg"] = 0;
  await page.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.navigate(authoritativeOrigin);
  await page.waitFor(
    "document.querySelectorAll('[data-brand-placeholder]').length === 2",
    { timeout: 15000, label: "权威源缺图时两张图都降级为占位" },
  );
  const authFallbacks = JSON.parse(await placeholders());
  assert.deepEqual(
    authFallbacks.map((p) => p.label).sort(),
    ["安允日记", "直播间封面"].sort(),
  );
  assert.equal(
    await page.evaluate(
      "document.querySelectorAll('[data-brand-image]').length",
    ),
    0,
  );
  assert.ok(
    imageState.authoritativeHits["avatar.png"] <= 2 &&
      imageState.authoritativeHits["cover.jpg"] <= 2,
    "权威源每张最多两次请求: " + JSON.stringify(imageState.authoritativeHits),
  );
  assert.deepEqual(exceptions, [], "权威源失败不应有未捕获异常");
  ok("权威直播源缺图时两张图都降级为占位，每张最多两次请求");

  // 品牌请求只能落在固定夹具源上，没有外部地址
  const stray = brandRequests.filter(
    (request) =>
      ![imageOrigin, webOrigin, nativeOrigin, authoritativeOrigin].includes(
        request.origin,
      ),
  );
  assert.deepEqual(
    stray,
    [],
    "品牌请求只应发往固定装置: " + JSON.stringify(stray),
  );
  ok("品牌图请求只发生在页面源/图片源之间，无外部地址");

  console.log(
    "brand CORS browser checks passed (" +
      checks +
      "): distinct origins, runtime replacement, fallback, Capacitor backend switch, authoritative live source",
  );
  console.log(
    "console errors observed: " +
      consoleErrors.length +
      " (浏览器网络/分析脚本 404，预期噪声)",
  );
} catch (error) {
  process.exitCode = 1;
  console.error(error && error.stack ? error.stack : String(error));
} finally {
  page.close();
  await chrome.close();
  imageServer.closeAllConnections?.();
  imageServer.close();
  for (const child of appChildren) {
    child.kill("SIGTERM");
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
}
// 固定装置都已关闭；宿主可能残留已排空的管道句柄，显式退出避免测试进程挂住。
// 先等 stdout 排空，确保 PASS/FAIL 行不丢。
await new Promise((resolve) => process.stdout.write("", resolve));
process.exit(process.exitCode ?? 0);
