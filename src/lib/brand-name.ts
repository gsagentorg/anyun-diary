/**
 * 品牌名（页面标题 / 占位首字 / 系统媒体浮层文案）。
 *
 * 只从 `PUBLIC_BRAND_NAME` 读取；未配置即空字符串，由部署方负责配置，
 * 不在代码里保留任何默认品牌文案。
 */
import { env } from "$env/dynamic/public";

export function brandName(): string {
  const value = (env as unknown as Record<string, string | undefined>)
    ?.PUBLIC_BRAND_NAME;
  return typeof value === "string" ? value.trim() : "";
}

/** 品牌图加载失败的占位首字：优先 `PUBLIC_BRAND_INITIAL`，否则取品牌名首字；均空则不显示文字。 */
export function brandInitial(): string {
  const explicit = (env as unknown as Record<string, string | undefined>)
    ?.PUBLIC_BRAND_INITIAL;
  const value = typeof explicit === "string" ? explicit.trim() : "";
  return value || brandName().slice(0, 1);
}
