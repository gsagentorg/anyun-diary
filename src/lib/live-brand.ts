/**
 * 直播品牌图 URL 映射（纯函数，便于单测）。
 *
 * /api/live 只返回权威图片 URL（B 站房间封面、主播头像），不代理图片字节；
 * 浏览器 <img> 直连。B 站 CDN 有 Referer 防盗链，页面侧用
 * referrerpolicy="no-referrer" 解决，不依赖服务端代理。
 *
 * 接口字段可能是协议相对地址（//i0.hdslb.com/...），这里统一规范成 https。
 */
export interface LiveBrandImages {
  cover: string | null;
  avatar: string | null;
}

export function normalizeLiveImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  const absolute = raw.startsWith("//") ? "https:" + raw : raw;
  let url: URL;
  try {
    url = new URL(absolute);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.href;
}

type RoomPayload = { data?: { user_cover?: unknown } } | null | undefined;
type AnchorPayload =
  { data?: { info?: { face?: unknown } } } | null | undefined;

export function mapLiveBrandImages(
  room: unknown,
  anchor: unknown,
): LiveBrandImages {
  const roomData = (room as RoomPayload)?.data;
  const anchorInfo = (anchor as AnchorPayload)?.data?.info;
  return {
    cover: normalizeLiveImageUrl(roomData?.user_cover),
    avatar: normalizeLiveImageUrl(anchorInfo?.face),
  };
}
