/**
 * AppIcon 权威源：从直播头像 URL 取 1024x1024 RGB PNG，并维护本地构建缓存。
 *
 * 设计：
 * - 仓库不再提交 avatar 主图；首次构建从权威源抓取，写入 .cache/brand/avatar.png（gitignore）。
 * - 本地构建优先用缓存（不联网、可离线）；缓存缺失才抓取；显式刷新失败时回退到
 *   已有缓存（optimistic），避免网络抖动打断本地构建。
 * - B 站 CDN 支持 @1024w_1024h_1c.png 处理参数，直接返回 1024x1024 RGB PNG；
 *   源是 JPEG 无 alpha，因此输出也无需再去 alpha。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const PNG_MAGIC = '89504e470d0a1a0a';
const MAX_BYTES = 8 * 1024 * 1024;
const ICON_TRANSFORM = '@1024w_1024h_1c.png';

/** 把直播头像 URL 规范成 1024x1024 PNG 的 CDN 处理 URL。 */
export function iconSourceUrl(faceUrl) {
  const raw = typeof faceUrl === 'string' ? faceUrl.trim() : '';
  if (!raw) throw new Error('Missing authoritative avatar URL');
  const absolute = raw.startsWith('//') ? 'https:' + raw : raw;
  const url = new URL(absolute);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Avatar URL must be http(s)');
  // 已有 @... 处理参数时替换，避免叠加。
  const base = absolute.replace(/@[^/]*$/, '');
  return base + ICON_TRANSFORM;
}

/** 校验 AppIcon 源：PNG、1024x1024、8-bit RGB、无 tRNS。 */
export function validateIconPng(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || bytes.length > MAX_BYTES) throw new Error('App icon source is not a valid PNG size');
  if (bytes.subarray(0, 8).toString('hex') !== PNG_MAGIC) throw new Error('App icon source is not a PNG');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  if (width !== 1024 || height !== 1024) throw new Error('App icon source must be 1024x1024, got ' + width + 'x' + height);
  if (bitDepth !== 8 || colorType !== 2) throw new Error('App icon source must be 8-bit RGB PNG (no alpha)');
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    if (offset + length + 12 > bytes.length) break;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'tRNS') throw new Error('App icon source must not contain a tRNS (alpha) chunk');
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
    headers: { 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('App icon source fetch failed: HTTP ' + response.status);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * 取图标源并写缓存。
 * - 缓存有效且未要求 refresh：直接返回 cache（本地构建不联网）。
 * - 缓存缺失或 refresh：抓取；抓取失败但有有效缓存时回退（optimistic）。
 */
export async function fetchAvatarSource({ url, cachePath, refresh = false, fetchImpl = fetch, log = () => {} }) {
  const cached = await readValidCache(cachePath);
  if (cached && !refresh) return { bytes: cached, source: 'cache' };
  try {
    const bytes = await fetchBytes(url, fetchImpl);
    validateIconPng(bytes);
    await mkdir(dirname(cachePath), { recursive: true });
    const tmp = cachePath + '.' + process.pid + '.tmp';
    await writeFile(tmp, bytes);
    await rename(tmp, cachePath);
    return { bytes, source: 'network' };
  } catch (error) {
    if (cached) {
      log('App icon source refresh failed; using cached copy: ' + error.message);
      return { bytes: cached, source: 'cache-fallback' };
    }
    throw error;
  }
}

/** 通过直播房间号解析主播头像 URL，再转成 1024 PNG 处理 URL。 */
export async function resolveAvatarSourceUrl({ roomId, fetchImpl = fetch }) {
  const id = String(roomId || '').trim();
  if (!/^\d+$/.test(id)) throw new Error('PUBLIC_LIVE_ROOM_ID (digits) is required to fetch the app icon');
  const endpoint = 'https://api.live.bilibili.com/live_user/v1/UserInfo/get_anchor_in_room?roomid=' + encodeURIComponent(id);
  const response = await fetchImpl(endpoint, {
    headers: { 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Anchor API failed: HTTP ' + response.status);
  const payload = await response.json();
  const face = payload && payload.data && payload.data.info ? payload.data.info.face : null;
  if (!face) throw new Error('Anchor API returned no face URL');
  return iconSourceUrl(face);
}
