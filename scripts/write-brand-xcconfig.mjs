/**
 * 把 `PUBLIC_BRAND_NAME` 写入 `ios/brand.xcconfig`，供 Info.plist 的
 * `CFBundleDisplayName` 展开（见 ios/debug.xcconfig 的 #include?）。
 *
 * 品牌名只来自环境变量；未配置时写空值，不保留任何默认品牌文案。
 * 用法：node scripts/write-brand-xcconfig.mjs [--env-file PATH]
 */
import { writeFile } from "node:fs/promises";

const arg = process.argv.indexOf("--env-file");
if (arg !== -1 && process.argv[arg + 1])
  process.loadEnvFile(process.argv[arg + 1]);
else {
  try {
    process.loadEnvFile(new URL("../.env", import.meta.url).pathname);
  } catch {
    /* 没有 .env 时按进程环境变量处理 */
  }
}

const brand = (process.env.PUBLIC_BRAND_NAME ?? "").trim();
const target = new URL("../ios/brand.xcconfig", import.meta.url);
await writeFile(target, `BRAND_DISPLAY_NAME = ${brand}\n`);
console.log(`ios/brand.xcconfig: BRAND_DISPLAY_NAME = ${brand || "(empty)"}`);
