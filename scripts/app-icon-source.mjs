/**
 * AppIcon 权威源：从直播头像取原图，构建期用 sharp 归一为 1024x1024 RGB PNG，维护本地缓存。
 *
 * 设计：
 * - 仓库不再提交 avatar 主图；首次构建从权威源抓取原图，缩放后写入 .cache/brand/avatar.png（gitignore）。
 * - 本地构建优先用缓存（不联网、可离线）；缓存缺失才抓取；显式刷新失败时回退到
 *   已有缓存（optimistic），避免网络抖动打断本地构建。
 * - B 站头像源图常为 512x512，CDN 的 @1024w 处理参数不会把小图放大（实测仍返回 512），
 *   因此不依赖 CDN 缩放，改由 sharp 本地 resize 到 1024x1024 并 flatten 去 alpha 输出 RGB PNG。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import sharp from "sharp";

const PNG_MAGIC = "89504e470d0a1a0a";
const MAX_BYTES = 8 * 1024 * 1024;
const ICON_SIZE = 1024;

/**
 * 规范直播头像 URL：补全协议、去掉 CDN 的 @... 处理后缀取原图。
 * 返回原始整图地址，缩放由 fetchAvatarSource 用 sharp 完成。
 */
export function iconSourceUrl(faceUrl) {
  const raw = typeof faceUrl === "string" ? faceUrl.trim() : "";
  if (!raw) throw new Error("Missing authoritative avatar URL");
  const absolute = raw.startsWith("//") ? "https:" + raw : raw;
  const url = new URL(absolute);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Avatar URL must be http(s)");
  // 去掉已有的 @... 处理参数，取原尺寸整图。
  return url.href.replace(/@[^/]*$/, "");
}

/** 用 sharp 把任意原图归一为 ICON_SIZE 见方的 8-bit RGB PNG（居中缩放裁切、去 alpha）。 */
async function toIconPng(input) {
  return sharp(input)
    .flatten({ background: "#ffffff" })
    .resize(ICON_SIZE, ICON_SIZE, { fit: "cover", position: "centre" })
    .png()
    .toBuffer();
}

/** 校验 AppIcon 源：PNG、1024x1024、8-bit RGB、无 tRNS。 */
export function validateIconPng(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || bytes.length > MAX_BYTES)
    throw new Error("App icon source is not a valid PNG size");
  if (bytes.subarray(0, 8).toString("hex") !== PNG_MAGIC)
    throw new Error("App icon source is not a PNG");
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  if (width !== 1024 || height !== 1024)
    throw new Error(
      "App icon source must be 1024x1024, got " + width + "x" + height,
    );
  if (bitDepth !== 8 || colorType !== 2)
    throw new Error("App icon source must be 8-bit RGB PNG (no alpha)");
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (offset + length + 12 > bytes.length) break;
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "tRNS")
      throw new Error("App icon source must not contain a tRNS (alpha) chunk");
    offset += length + 12;
  }
  return true;
}

async function readValidCache(cachePath) {
  try {
    const bytes = await readFile(cachePath);
    validateIconPng(bytes);
    return bytes;
  } catch {
    return null;
  }
}

async function fetchBytes(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { "user-agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok)
    throw new Error("App icon source fetch failed: HTTP " + response.status);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * 取图标源并写缓存。
 * - 缓存有效且未要求 refresh：直接返回 cache（本地构建不联网）。
 * - 缓存缺失或 refresh：抓取；抓取失败但有有效缓存时回退（optimistic）。
 */
export async function fetchAvatarSource({
  url,
  cachePath,
  refresh = false,
  fetchImpl = fetch,
  log = () => {},
}) {
  const cached = await readValidCache(cachePath);
  if (cached && !refresh) return { bytes: cached, source: "cache" };
  try {
    const raw = await fetchBytes(url, fetchImpl);
    const bytes = await toIconPng(raw);
    validateIconPng(bytes);
    await mkdir(dirname(cachePath), { recursive: true });
    const tmp = cachePath + "." + process.pid + ".tmp";
    await writeFile(tmp, bytes);
    await rename(tmp, cachePath);
    return { bytes, source: "network" };
  } catch (error) {
    if (cached) {
      log(
        "App icon source refresh failed; using cached copy: " + error.message,
      );
      return { bytes: cached, source: "cache-fallback" };
    }
    throw error;
  }
}

/** 通过直播房间号解析主播头像 URL，再转成 1024 PNG 处理 URL。 */
export async function resolveAvatarSourceUrl({ roomId, fetchImpl = fetch }) {
  const id = String(roomId || "").trim();
  if (!/^\d+$/.test(id))
    throw new Error(
      "PUBLIC_LIVE_ROOM_ID (digits) is required to fetch the app icon",
    );
  const endpoint =
    "https://api.live.bilibili.com/live_user/v1/UserInfo/get_anchor_in_room?roomid=" +
    encodeURIComponent(id);
  const response = await fetchImpl(endpoint, {
    headers: { "user-agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok)
    throw new Error("Anchor API failed: HTTP " + response.status);
  const payload = await response.json();
  const face =
    payload && payload.data && payload.data.info
      ? payload.data.info.face
      : null;
  if (!face) throw new Error("Anchor API returned no face URL");
  return iconSourceUrl(face);
}
