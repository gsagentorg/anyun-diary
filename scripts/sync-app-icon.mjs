#!/usr/bin/env node
// AppIcon 同步：从权威直播头像抓 1024x1024 RGB PNG 到 .cache/brand/avatar.png，
// 再复制到 iOS AppIcon。仓库不再提交 avatar 主图。
//
// 环境：
//   PUBLIC_LIVE_ROOM_ID  直播房间号（首次构建需要；有缓存时可省略）
//   BRAND_AVATAR_URL     直接指定头像 URL（测试/特殊环境；仍会追加 1024 PNG 处理参数）
//   BRAND_ICON_REFRESH=1 强制刷新（抓取失败时仍回退到有效缓存）
//   BRAND_ICON_CACHE     覆盖缓存路径（测试用）
//   ICON_TARGET          覆盖输出图标路径（测试用）
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  fetchAvatarSource,
  iconSourceUrl,
  resolveAvatarSourceUrl,
  validateIconPng,
} from './app-icon-source.mjs';

const target = process.env.ICON_TARGET
  ? process.env.ICON_TARGET
  : fileURLToPath(new URL('../ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', import.meta.url));
const cachePath = process.env.BRAND_ICON_CACHE
  ? process.env.BRAND_ICON_CACHE
  : fileURLToPath(new URL('../.cache/brand/avatar.png', import.meta.url));
const refresh = process.env.BRAND_ICON_REFRESH === '1';

async function writeIfChanged(bytes) {
  const previous = await readFile(target).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (previous && previous.equals(bytes)) {
    console.log('App icon already up to date (' + bytes.length + ' bytes)');
    return;
  }
  await writeFile(target, bytes);
  console.log('App icon written to ' + target + ' (' + bytes.length + ' bytes)');
}

let bytes;
let source;
const direct = process.env.BRAND_AVATAR_URL;
const roomId = process.env.PUBLIC_LIVE_ROOM_ID;

if (direct) {
  const result = await fetchAvatarSource({ url: iconSourceUrl(direct), cachePath, refresh });
  bytes = result.bytes;
  source = result.source;
} else if (roomId) {
  const url = await resolveAvatarSourceUrl({ roomId });
  const result = await fetchAvatarSource({ url, cachePath, refresh });
  bytes = result.bytes;
  source = result.source;
} else {
  // 没有源：只允许用已有缓存（本地离线/乐观路径）。
  try {
    bytes = await readFile(cachePath);
    validateIconPng(bytes);
    source = 'cache';
  } catch {
    console.error('No icon source: set PUBLIC_LIVE_ROOM_ID or BRAND_AVATAR_URL, or provide a valid cache at ' + cachePath);
    process.exit(1);
  }
}

validateIconPng(bytes);
await writeIfChanged(bytes);
console.log('App icon source: ' + source + ' (authoritative avatar, not bundled from a committed copy)');
