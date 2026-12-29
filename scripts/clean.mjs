#!/usr/bin/env node
// 清理构建产物与本地缓存（含 AppIcon 的 .cache/brand 头像缓存）。
// 只删除固定 allowlist；--root 仅供测试在临时目录验证，不会删除源文件/依赖。
import { rm, stat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = [
  "build",
  "cap",
  ".svelte-kit",
  ".cache",
  ".publish-cache",
  "static/native-lyrics.json",
];

function parseRoot(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") {
      const value = argv[++i];
      if (!value) throw new Error("Usage: clean.mjs [--root DIRECTORY]");
      return resolve(value);
    }
  }
  return resolve(process.env.CLEAN_ROOT || repoRoot);
}

const root = parseRoot(process.argv.slice(2));
const info = await stat(root).catch(() => null);
if (!info || !info.isDirectory())
  throw new Error("Clean root is not a directory: " + root);
if (root === resolve("/"))
  throw new Error("Refusing to clean the filesystem root");

for (const target of TARGETS) {
  const path = resolve(root, target);
  if (path !== root && !path.startsWith(root + sep))
    throw new Error("Refusing to clean outside root: " + path);
  await rm(path, { recursive: true, force: true });
  console.log("removed " + target);
}
console.log("clean complete: " + root);
