/**
 * AppIcon 权威源抓取/缓存测试（无网络：本地 HTTP 夹具）。
 * 覆盖：原图 URL 规范（去 CDN 处理参数）、sharp 放大为 1024、有效缓存不联网、
 * refresh 失败回退缓存、无效输入拒绝、通过 room API 映射主播头像。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import {
  fetchAvatarSource,
  iconSourceUrl,
  resolveAvatarSourceUrl,
  validateIconPng,
} from "./app-icon-source.mjs";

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
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}
function png(size, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = 1 + size * 3;
  const raw = Buffer.alloc(size * row);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const offset = y * row + 1 + x * 3;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const icon = png(1024, [20, 80, 160]);
validateIconPng(icon);

// iconSourceUrl 取原图（去掉 @... 处理参数），缩放交给 sharp。
assert.equal(
  iconSourceUrl("https://i0.hdslb.com/bfs/face/a.jpg"),
  "https://i0.hdslb.com/bfs/face/a.jpg",
);
assert.equal(
  iconSourceUrl("//i0.hdslb.com/bfs/face/a.jpg"),
  "https://i0.hdslb.com/bfs/face/a.jpg",
);
assert.equal(
  iconSourceUrl("https://i0.hdslb.com/bfs/face/a.jpg@128w_128h_1c.png"),
  "https://i0.hdslb.com/bfs/face/a.jpg",
);

// 夹具默认返回 512 原图，模拟 B 站头像源；fetchAvatarSource 应放大为 1024。
let payload = png(512, [20, 80, 160]);
let status = 200;
const server = http.createServer((req, res) => {
  res.writeHead(status, {
    "content-type": "image/png",
    "cache-control": "no-store",
  });
  res.end(payload);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const dir = await mkdtemp(join(tmpdir(), "app-icon-test-"));
const cachePath = join(dir, "avatar.png");

try {
  const first = await fetchAvatarSource({
    url: origin + "/face.jpg",
    cachePath,
  });
  assert.equal(first.source, "network");
  validateIconPng(first.bytes); // 512 原图应被 sharp 放大为合法 1024x1024 RGB PNG
  assert.deepEqual(await readFile(cachePath), first.bytes);

  const second = await fetchAvatarSource({
    url: origin + "/face.jpg",
    cachePath,
    fetchImpl: () => {
      throw new Error("cache must short-circuit the network");
    },
  });
  assert.equal(second.source, "cache");
  assert.deepEqual(second.bytes, first.bytes);

  status = 500;
  const refreshFailed = await fetchAvatarSource({
    url: origin + "/face.jpg",
    cachePath,
    refresh: true,
  });
  assert.equal(refreshFailed.source, "cache-fallback");
  assert.deepEqual(refreshFailed.bytes, first.bytes);

  await rm(cachePath, { force: true });
  status = 200;
  payload = Buffer.from("not an image");
  // sharp 无法解码无效输入会抛错（文案随 libvips 版本变化，只断言拒绝、不匹配具体信息）。
  await assert.rejects(
    fetchAvatarSource({ url: origin + "/face.jpg", cachePath }),
  );

  await rm(cachePath, { force: true });
  status = 500;
  await assert.rejects(
    fetchAvatarSource({ url: origin + "/face.jpg", cachePath }),
    /HTTP 500/,
  );

  const mapped = await resolveAvatarSourceUrl({
    roomId: "123",
    fetchImpl: async (url) => {
      assert.match(url, /roomid=123/);
      return new Response(
        JSON.stringify({
          data: { info: { face: "https://i1.hdslb.com/bfs/face/b.jpg" } },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(mapped, "https://i1.hdslb.com/bfs/face/b.jpg");

  console.log(
    "app icon source tests passed: original URL, sharp resize, optimistic cache, refresh fallback, invalid input rejection, room mapping",
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
