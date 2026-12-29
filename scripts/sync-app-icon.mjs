#!/usr/bin/env node
// AppIcon 同步：从权威直播头像抓原图，构建期用 sharp 归一为 1024x1024 RGB PNG 写入
// .cache/brand/avatar.png，再复制到 iOS AppIcon。仓库不再提交 avatar 主图。
//
// 环境（脚本会先加载仓库根 .env 中尚未设置的变量，纯 node 脚本不经 vite 注入）：
//   PUBLIC_LIVE_ROOM_ID  直播房间号（首次构建需要；有缓存时可省略）
//   BRAND_AVATAR_URL     直接指定头像 URL（测试/特殊环境；取原图后由 sharp 缩放）
//   BRAND_ICON_REFRESH=1 强制刷新（抓取失败时仍回退到有效缓存）
//   BRAND_ICON_CACHE     覆盖缓存路径（测试用）
//   ICON_TARGET          覆盖输出图标路径（测试用）
import { readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchAvatarSource,
  iconSourceUrl,
  resolveAvatarSourceUrl,
  validateIconPng,
} from "./app-icon-source.mjs";

// 加载仓库根 .env：仅补充 process.env 中尚未设置的键，已 export 的优先。
function loadDotEnv() {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
  let text;
  try {
    text = readFileSync(envPath, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

const target = process.env.ICON_TARGET
  ? process.env.ICON_TARGET
  : fileURLToPath(
      new URL(
        "../ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png",
        import.meta.url,
      ),
    );
const cachePath = process.env.BRAND_ICON_CACHE
  ? process.env.BRAND_ICON_CACHE
  : fileURLToPath(new URL("../.cache/brand/avatar.png", import.meta.url));
const refresh = process.env.BRAND_ICON_REFRESH === "1";

async function writeIfChanged(bytes) {
  const previous = await readFile(target).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (previous && previous.equals(bytes)) {
    console.log("App icon already up to date (" + bytes.length + " bytes)");
    return;
  }
  await writeFile(target, bytes);
  console.log(
    "App icon written to " + target + " (" + bytes.length + " bytes)",
  );
}

let bytes;
let source;
const direct = process.env.BRAND_AVATAR_URL;
const roomId = process.env.PUBLIC_LIVE_ROOM_ID;

if (direct) {
  const result = await fetchAvatarSource({
    url: iconSourceUrl(direct),
    cachePath,
    refresh,
  });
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
    source = "cache";
  } catch {
    console.error(
      "No icon source: set PUBLIC_LIVE_ROOM_ID or BRAND_AVATAR_URL, or provide a valid cache at " +
        cachePath,
    );
    process.exit(1);
  }
}

validateIconPng(bytes);
await writeIfChanged(bytes);
console.log(
  "App icon source: " +
    source +
    " (authoritative avatar, not bundled from a committed copy)",
);
