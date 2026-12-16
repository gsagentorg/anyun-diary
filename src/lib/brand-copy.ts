/**
 * 页面可见文案（副标题 / 直播间状态条），全部由部署方通过 `PUBLIC_*` 环境变量配置。
 *
 * 未配置一律返回空字符串，调用方据空值隐藏对应元素；代码里不保留任何默认品牌文案。
 */
import { env } from '$env/dynamic/public';

function read(key: string): string {
  const value = (env as unknown as Record<string, string | undefined>)?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** 顶栏品牌副标题。 */
export function brandTagline(): string {
  return read('PUBLIC_BRAND_TAGLINE');
}

/** 直播间状态条文案与无障碍标签。 */
export function liveCopy() {
  return {
    sectionLabel: read('PUBLIC_LIVE_SECTION_LABEL'),
    liveLabel: read('PUBLIC_LIVE_BADGE_LIVE'),
    offlineLabel: read('PUBLIC_LIVE_BADGE_OFFLINE'),
    linkLabel: read('PUBLIC_LIVE_LINK_LABEL'),
    coverAlt: read('PUBLIC_LIVE_COVER_ALT'),
    recentPrefix: read('PUBLIC_LIVE_RECENT_PREFIX'),
  };
}
