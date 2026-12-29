import type { RequestHandler } from "./$types";
import { env as publicEnv } from "$env/dynamic/public";
import { mapLiveBrandImages } from "$lib/live-brand";

const rawRoomId = (publicEnv as unknown as Record<string, string | undefined>)[
  "PUBLIC_LIVE_ROOM_ID"
];
const ROOM_ID = rawRoomId && /^\d+$/.test(rawRoomId) ? Number(rawRoomId) : 0;
const TTL = 60_000;

type LiveInfo = {
  live: boolean | null;
  title: string | null;
  area: string | null;
  cover: string | null;
  avatar: string | null;
  checkedAt: string;
};

type RoomPayload = {
  code?: number;
  data?: {
    live_status?: number;
    title?: string;
    area_name?: string;
    parent_area_name?: string;
    user_cover?: string;
  };
};

type AnchorPayload = {
  code?: number;
  data?: { info?: { face?: string } };
};

let cache: { at: number; data: LiveInfo } | null = null;

const json = (data: LiveInfo) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const upstreamHeaders = {
  "User-Agent": "Mozilla/5.0",
  Referer: "https://live.bilibili.com/",
};

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export const GET: RequestHandler = async () => {
  if (!ROOM_ID) {
    // 未配置 PUBLIC_LIVE_ROOM_ID：优雅降级
    return json({
      live: null,
      title: null,
      area: null,
      cover: null,
      avatar: null,
      checkedAt: new Date().toISOString(),
    });
  }

  const now = Date.now();
  if (cache && now - cache.at < TTL) return json(cache.data);

  const empty: LiveInfo = {
    live: null,
    title: null,
    area: null,
    cover: null,
    avatar: null,
    checkedAt: new Date().toISOString(),
  };

  // 只取权威图片 URL，不代理字节：房间封面来自 get_info.user_cover，
  // 主播头像来自 get_anchor_in_room.info.face。
  const [room, anchor] = await Promise.all([
    fetchJson<RoomPayload>(
      "https://api.live.bilibili.com/room/v1/Room/get_info?room_id=" + ROOM_ID,
    ),
    fetchJson<AnchorPayload>(
      "https://api.live.bilibili.com/live_user/v1/UserInfo/get_anchor_in_room?roomid=" +
        ROOM_ID,
    ),
  ]);

  const images = mapLiveBrandImages(room, anchor);
  const roomData = room?.code === 0 ? room.data : undefined;
  const data: LiveInfo = roomData
    ? {
        live: roomData.live_status === 1,
        title: roomData.title ?? null,
        area:
          [roomData.parent_area_name, roomData.area_name]
            .filter(Boolean)
            .join(" · ") || null,
        ...images,
        checkedAt: new Date().toISOString(),
      }
    : { ...empty, ...images };

  cache = { at: now, data };
  return json(data);
};
