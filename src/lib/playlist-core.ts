import type { Audio, Track } from './types';

export function tracksInRange(audios: Audio[], lo?: number, hi?: number): Track[] {
 return audios.filter(a => (lo == null || a.startAt >= lo) && (hi == null || a.startAt < hi))
 .sort((a,b) => a.startAt - b.startAt || a.id.localeCompare(b.id))
 .map((audio,i) => ({ queueEntryId: 'range-' + Date.now() + '-' + i + '-' + Math.random(), audio }));
}

/** yyyy-mm-dd（Asia/Shanghai 当日 0 点）的 epoch 秒 */
export function dayStartOf(dateStr: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const t = Date.parse(`${dateStr}T00:00:00+08:00`) / 1000;
  return Number.isFinite(t) && new Date((t+28800)*1000).toISOString().slice(0,10) === dateStr ? t : null;
}

/** 「from/to 都是合法 yyyy-mm-dd 且 from<=to」 */
export function validRange(from: string, to: string): boolean {
  const a = dayStartOf(from), b = dayStartOf(to);
  return a != null && b != null && a <= b;
}

/** XML 转义 */
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 绝对音频 URL */
export const trackUrl = (t: Track, base: string) =>
  /^https?:\/\//.test(t.audio.opus) ? t.audio.opus : base.replace(/\/$/,'') + '/api/' + t.audio.opus.split('/').map(encodeURIComponent).join('/');

/**
 * XSPF（.xspf）：显式逐曲列表，带 title/duration。
 * 语义无歧义——播放器会当作「曲目列表」，不会误会成 HLS 分片。
 */
export function buildXspf(tracks: Track[], base: string, plName: string): string {
  const items = tracks
    .map((t) => {
      const ms = Math.max(0, Math.round(((t.audio.duration ?? 0)) * 1000));
      return [
        '    <track>',
        `      <location>${esc(trackUrl(t, base))}</location>`,
        `      <title>${esc(t.audio.title || '（未识别）')}</title>`,
        `      <duration>${ms}</duration>`,
        '    </track>',
      ].join('\n');
    })
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<playlist version="1" xmlns="http://xspf.org/ns/0/">',
    `  <title>${esc(plName)}</title>`,
    '  <trackList>',
    items,
    '  </trackList>',
    '</playlist>',
    '',
  ].join('\n');
}

/** PLS（.pls）：INI 式逐曲列表，兼容性最广的老牌格式 */
export function buildPls(tracks: Track[], base: string, plName: string): string {
  const lines = ['[playlist]'];
  tracks.forEach((t, i) => {
    const n = i + 1;
    lines.push(`File${n}=${trackUrl(t, base)}`);
    lines.push(`Title${n}=${t.audio.title || '（未识别）'}`);
    lines.push(`Length${n}=${Math.max(0, Math.round((t.audio.duration ?? 0)))}`);
  });
  lines.push(`NumberOfEntries=${tracks.length}`, 'Version=2');
  return lines.join('\n') + '\n';
}

/** 生成 m3u 文本：绝对 URL 指向 opus 文件（外部播放器用）。
 * base 传站点 origin（如 <your-site-origin>）。
 */
export function buildM3u(tracks: Track[], base: string, plName: string): string {
  const lines = ['#EXTM3U', '#PLAYLIST:' + plName];
  for (const t of tracks) {
    const dur = Math.max(0, Math.round((t.audio.duration ?? 0)));
    lines.push(`#EXTINF:${dur},${t.audio.title || '（未识别）'}`);
    lines.push(trackUrl(t,base));
  }
  return lines.join('\n') + '\n';
}

/** 曲目标识：同名歌曲（含不同场次）视为同一首；无标题的用切片文件名兜底 */
export function trackKeyOf(clip: { title: string; file: string }): string {
  return clip.title ? `T:${clip.title}` : `F:${clip.file}`;
}

/**
 * epoch 秒 → Asia/Shanghai 当天 0 点的 epoch 秒。
 * 注意：直接 floor(epoch/86400)*86400 得到的是 UTC 日界（=北京早上 8 点），会整体偏 8 小时。
 */
export function shDayStart(epoch: number): number {
  return Math.floor((epoch + 8 * 3600) / 86400) * 86400 - 8 * 3600;
}

/**
 * 随机挑下标：已播过的「曲目」（同名歌曲一并算已播）优先不抽；
 * 池抽干时重置（返回 reset=true），仅避开当前项。
 * @param keys 播放列表每项的 trackKey
 * @param playedKeys 已播曲目 key 集合（数组）
 * @param currentPos 当前项下标
 * @param avoidIdx 额外回避的下标集合（如「随机避开同名」命中的项）；池重置时不生效
 * @returns { index, reset } 或 null（列表为空/只有当前一项）
 */
export function pickShuffleIndex(
  keys: string[],
  playedKeys: string[],
  currentPos: number,
  avoidIdx?: Set<number>,
): { index: number; reset: boolean } | null {
  const n = keys.length;
  if (n === 0) return null;
  if (n === 1) return currentPos === 0 ? null : { index: 0, reset: false };

  const played = new Set(playedKeys);
  let candidates: number[] = [];
  let reset = false;

  for (let i = 0; i < n; i++) {
    if (i !== currentPos && !played.has(keys[i]) && !avoidIdx?.has(i)) candidates.push(i);
  }
  if (candidates.length === 0) {
    reset = true;
    for (let i = 0; i < n; i++) {
      if (i !== currentPos) candidates.push(i);
    }
  }
  if (candidates.length === 0) return null;
  return { index: candidates[Math.floor(Math.random() * candidates.length)], reset };
}

/**
 * 「随机避开同名」命中的下标集合：与已播曲目同名的项。
 * 无命中时返回 undefined（调用方据此跳过 avoid 判定）。
 */
export function shuffleAvoidIdx(
  titles: string[],
  keys: string[],
  playedKeys: string[],
): Set<number> | undefined {
  const played = new Set(playedKeys);
  const avoidTitles = new Set(titles.filter((_, i) => played.has(keys[i])));
  if (avoidTitles.size === 0) return undefined;
  const avoid = new Set<number>();
  titles.forEach((t, i) => {
    if (avoidTitles.has(t)) avoid.add(i);
  });
  return avoid.size ? avoid : undefined;
}

/**
 * 随机模式下「下一首」会去哪儿：镜像 step(1) 的取曲路径——先看回退栈顶，
 * 栈空才随机抽（含池抽干重置）。只读，不消耗回退栈。
 * @returns 目标下标（含是否需要重置已播池），无可去处时 null
 */
export function peekShuffleNext(
  keys: string[],
  playedKeys: string[],
  currentPos: number,
  redo: readonly number[],
  avoidIdx?: Set<number>,
): { index: number; reset: boolean } | null {
  const n = keys.length;
  if (n === 0) return null;
  const top = redo.length ? redo[redo.length - 1] : null;
  if (top != null && top >= 0 && top < n && top !== currentPos) return { index: top, reset: false };
  return pickShuffleIndex(keys, playedKeys, currentPos, avoidIdx);
}

/**
 * 随机模式下「上一首」会去哪儿：镜像 step(-1) 的回退路径——只看历史栈顶。
 * 只读，不消耗历史。
 * @returns 目标下标；单曲队列、空历史或栈顶无效/指向当前项时 null
 */
export function peekShufflePrev(
  history: number[],
  currentPos: number,
  size: number,
): number | null {
  if (size < 2) return null;
  const top = history.length ? history[history.length - 1] : null;
  if (top != null && top >= 0 && top < size && top !== currentPos) return top;
  return null;
}

/** 预取用的「下一首计划」（issue #7）。 */
export interface NextPlan {
  index: number;
  /** 抽取时已播池抽干（消费方要按 pickShuffleIndex 的语义重置池） */
  reset: boolean;
  /** 复用随机回退栈顶：step(1) 消费时要弹栈而不是清栈 */
  viaRedo: boolean;
}

/**
 * 暂停预取时就定下「下一首」（随机模式不能到推进时才抽，否则预取的不是真正会播的那首）。
 * 复用 peekShuffleNext 的同一取曲路径（回退栈顶优先，否则按 pickShuffleIndex 预抽），
 * 只多标注 viaRedo 供 step(1) 消费时区分弹栈/清栈。纯函数：不弹栈、不改播放状态。
 */
export function planShuffleNext(
  keys: string[],
  playedKeys: string[],
  currentPos: number,
  redo: readonly number[],
  avoidIdx?: Set<number>,
): NextPlan | null {
  if (currentPos < 0 || currentPos >= keys.length) return null;
  const top = redo.length ? redo[redo.length - 1] : null;
  const peek = peekShuffleNext(keys, playedKeys, currentPos, [...redo], avoidIdx);
  if (!peek) return null;
  const viaRedo = top != null && top >= 0 && top < keys.length && top !== currentPos && peek.index === top;
  return { index: peek.index, reset: peek.reset, viaRedo };
}
