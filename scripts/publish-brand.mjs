#!/usr/bin/env node
// 品牌图发布：把权威头像缓存（.cache/brand/avatar.png）与仓库封面 assets/brand/cover.jpg
// 上传到「当前配置的存储」（local / blob / s3），键为 brand/<file>，与运行时同源 /brand/<file>
// 路由、S3/BLOB 适配器共用同一条白名单。默认源下发布前自动 best-effort 同步头像缓存（见 run）。
// 复用既有发布纪律：只写内容变化的键，写后复读摘要校验；校验失败即中止，不自动重试。
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configuredStore } from "../src/lib/server/storage.mjs";
import { loadDotEnv } from "./load-env.mjs";
import { BRAND_CONTENT_TYPES, brandKey } from "../src/lib/server/brand.mjs";

const MAGIC = {
  "avatar.png": Buffer.from("89504e470d0a1a0a", "hex"),
  "cover.jpg": Buffer.from("ffd8ff", "hex"),
};

export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validImage(file, bytes) {
  const magic = MAGIC[file];
  return (
    Boolean(bytes?.length) && bytes.subarray(0, magic.length).equals(magic)
  );
}

export async function publishBrand(store, files) {
  const results = [];
  for (const file of Object.keys(BRAND_CONTENT_TYPES)) {
    const bytes = files[file];
    if (!validImage(file, bytes))
      throw Error("Invalid brand image bytes: " + file);
    const key = brandKey(file),
      existing = await store.read(key);
    if (existing.status === 404)
      await store.write(key, bytes, BRAND_CONTENT_TYPES[file]);
    else if (!existing.ok) throw Error("Brand object unavailable: " + file);
    else {
      const current = Buffer.from(await existing.arrayBuffer());
      if (digest(current) !== digest(bytes))
        await store.write(key, bytes, BRAND_CONTENT_TYPES[file]);
    }
    const check = await store.read(key);
    if (
      !check.ok ||
      digest(Buffer.from(await check.arrayBuffer())) !== digest(bytes)
    )
      throw Error("Brand verification failed: " + file);
    results.push({ key, bytes: bytes.length, digest: digest(bytes) });
  }
  return results;
}

export async function run(args = process.argv.slice(2), env = process.env) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  let dir = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--dir" || !args[i + 1] || args[i + 1].startsWith("--"))
      throw Error("Usage: [--dir DIRECTORY]");
    dir = args[++i];
  }
  const sources = dir
    ? {
        "avatar.png": join(dir, "avatar.png"),
        "cover.jpg": join(dir, "cover.jpg"),
      }
    : {
        "avatar.png": join(root, ".cache", "brand", "avatar.png"),
        "cover.jpg": join(root, "assets", "brand", "cover.jpg"),
      };
  // 默认源下先 best-effort 同步权威头像缓存：强制刷新抓取，失败时 sync-app-icon 自身回退到
  // 已有缓存（乐观缓存）。其退出码不阻塞发布；缺缓存的错误交由下面的 readFile 抛出（由文件/存储层 raise）。
  if (!dir)
    spawnSync(process.execPath, [join(root, "scripts", "sync-app-icon.mjs")], {
      stdio: "inherit",
      env: { ...env, BRAND_ICON_REFRESH: "1" },
    });
  const store = configuredStore(env),
    files = {};
  for (const file of Object.keys(BRAND_CONTENT_TYPES)) {
    files[file] = await readFile(sources[file]);
  }
  console.log(JSON.stringify({ brand: await publishBrand(store, files) }));
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  loadDotEnv();
  run().catch((error) => {
    const message = error instanceof Error ? error.message : "";
    console.error(
      message.startsWith("Missing ") ||
        message.startsWith("Invalid brand image")
        ? "Brand publish failed: " + message
        : "Brand publish failed; storage objects are unchanged unless the failure happened after a write (re-read brand/<file> before retrying).",
    );
    process.exitCode = 1;
  });
}
