import { assertQueueBudget } from "./queue-budget.js";
import { attachAudioRenewal } from "./audio-renewal";
import type { Audio as DiaryAudio, PlaybackAudio, Track } from "./types";
import { audioUrl, dateCard } from "./types";
import { brandName } from "./brand-name";
export function setPlayerCatalog(audios: DiaryAudio[]) {
  // Loaded months do not define queue membership.
  // Retain only references required by a pending v1 queue, never the visited catalog.
  let refs: unknown[] = [];
  try {
    if (
      typeof window !== "undefined" &&
      !window.localStorage.getItem(SESSION_KEY)
    )
      refs =
        JSON.parse(window.localStorage.getItem(LEGACY_SESSION_KEY) ?? "{}")
          .queue ?? [];
  } catch {}
  const required = (a: DiaryAudio) =>
    Array.isArray(refs) &&
    refs.some((r: any) =>
      typeof r === "string"
        ? r === a.file || r === a.opus
        : r &&
          (r.file === a.file ||
            r.opus === a.opus ||
            (r.recFile && a.file === r.recFile + "/" + r.clipFile)),
    );
  for (const [id, a] of knownSessionAudios)
    if (!required(a)) knownSessionAudios.delete(id);
  for (const audio of audios)
    if (required(audio)) knownSessionAudios.set(audio.id, audio);
  if (nativeAudio) void nativeAudio.refresh().catch(() => {});
  hydratePlaylistLyrics(audios);
  if (typeof window !== "undefined") initSession();
}

export type SessionSyncEventKind =
  "queue" | "progress" | "progress-now" | "flush";
let sessionSyncHook: ((kind: SessionSyncEventKind) => void) | null = null;
/** Cloud sync wires itself here; player never imports the sync module. */
export function setSessionSyncHook(
  hook: ((kind: SessionSyncEventKind) => void) | null,
) {
  sessionSyncHook = hook;
}
function notifySessionSync(kind: SessionSyncEventKind) {
  try {
    sessionSyncHook?.(kind);
  } catch {
    /* sync is best-effort */
  }
}

/** Fill lyrics for queue entries that were restored from stable cross-device refs. */
function hydratePlaylistLyrics(audios: DiaryAudio[]) {
  if (!audios.length || !player.playlist.length) return;
  let changed = false;
  for (const track of player.playlist) {
    if (track.audio.lyrics && track.audio.lyrics.length > 0) continue;
    const full = audios.find((audio) => audio.id === track.audio.id);
    if (!full || !full.lyrics || full.lyrics.length === 0) continue;
    track.audio = { ...track.audio, ...JSON.parse(JSON.stringify(full)) };
    changed = true;
  }
  if (changed && player.pos >= 0)
    player.track = player.playlist[player.pos] ?? null;
}

/** Hydrate one track on demand (e.g. current old-month track after remote restore). */
export function hydrateTrackAudio(id: string, full: DiaryAudio): boolean {
  if (!full || !full.lyrics || full.lyrics.length === 0) return false;
  let changed = false;
  for (const track of player.playlist) {
    if (track.audio.id !== id) continue;
    if (track.audio.lyrics && track.audio.lyrics.length > 0) continue;
    track.audio = { ...track.audio, ...JSON.parse(JSON.stringify(full)) };
    changed = true;
  }
  if (changed && player.pos >= 0)
    player.track = player.playlist[player.pos] ?? null;
  return changed;
}
import {
  trackKeyOf,
  pickShuffleIndex,
  shuffleAvoidIdx,
  peekShuffleNext,
} from "./playlist-core";
import {
  hasLyrics,
  lyricsFingerprint,
  lyricDisplayIndexAt,
  sameTimeGroupBounds,
} from "./lyrics";
import { SleepAudio } from "./sleep-audio";
import {
  DEFAULT_SLEEP_CUSTOM,
  SLEEP_CUSTOM_VERSION,
  parseSleepCustom,
  sleepCustomSnapshot,
  validateSleepCustom,
  type SleepCustomParameters,
  isSleepMode,
  MIN_SLEEP_SECONDS,
  sleepSeekLimit,
  type SleepMode,
} from "./sleep-curves";
import { nextPlayMode, isPlayMode, type PlayMode } from "./play-mode";

export type { Track };

import { NativeAudio, usesNativeAudio, type NativeState } from "./native-audio";
let nativeAudio: NativeAudio | undefined;
let nativeBootstrapDone = false;
let nativeBootstrapPending = false;
let applyingNativeState = false;
let nativeQueueMapped = false;
let nativeSleepRevision = "";
function nativeConfig() {
  return {
    queue: player.playlist.map((t) => ({
      id: t.nativeQueueId ?? t.queueEntryId,
      audio: JSON.parse(JSON.stringify(t.audio)),
      url: audioUrl(t.audio.opus),
      title: t.audio.title || "（未识别）",
      key: trackKey(t),
      lyrics: t.audio.lyrics ?? [],
      clipDuration: t.audio.duration ?? 0,
      album:
        typeof t.audio.startAt === "number" && Number.isFinite(t.audio.startAt)
          ? `${brandName()} · ${dateCard(t.audio.startAt).md}`
          : brandName(),
    })),
    pos: player.track ? player.pos : -1,
    shuffle: player.mode === "random",
    skipSame: player.shuffleSkipSameTitle,
    repeatOne: player.mode === "repeat-one",
    history: [...player.history],
    redo: [...player.shuffleRedo],
    played: [...player.playedTitles],
    rate: player.playbackRate,
    sleepRevision: nativeSleepRevision,
    sleepUntil: sleep.until,
    sleepStarted: sleep.started,
    sleepMode: sleep.mode,
    sleepCustom: { ...sleep.activeCustom },
    sleepCustomVersion: SLEEP_CUSTOM_VERSION,
    afterTrack: sleep.afterTrack,
  };
}
function applyNativeState(state: NativeState) {
  sleep.supportsCustomSleep = state.supportsCustomSleep === true;
  if (!state.queue.length && player.playlist.length) return;
  applyingNativeState = true;
  try {
    const existing = new Map(player.playlist.map((t) => [t.queueEntryId, t]));
    const counts = new Map<string, number>();
    for (const item of state.queue)
      counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
    const used = new Set(state.queue.map((t) => t.id));
    const tracks = state.queue.map((t, index): Track | undefined => {
      let queueEntryId = t.id;
      if (counts.get(t.id)! > 1) {
        queueEntryId = "legacy-native:" + JSON.stringify([t.id, index]);
        while (used.has(queueEntryId)) queueEntryId += ":";
      }
      used.add(queueEntryId);
      const prior = existing.get(queueEntryId);
      const audio: PlaybackAudio | undefined =
        t.audio ??
        prior?.audio ??
        (typeof t.url === "string" &&
        t.url.startsWith("https://") &&
        typeof t.title === "string"
          ? {
              id: t.id,
              file: t.url,
              opus: t.url,
              title: t.title,
              duration: Number.isFinite(t.clipDuration)
                ? t.clipDuration!
                : null,
              lyrics: t.lyrics ?? [],
              legacyNative: true,
            }
          : undefined);
      return audio ? { queueEntryId, nativeQueueId: t.id, audio } : undefined;
    });
    nativeQueueMapped = tracks.every((t) => !!t);
    if (tracks.every((t): t is Track => !!t)) {
      player.playlist = tracks;
      player.pos = state.pos;
      player.track = tracks[state.pos] ?? null;
    }
    stopRemoteProgressExtrapolation();
    if (Number.isFinite(state.position) && state.position >= 0)
      player.progress = state.position;
    player.history = state.history;
    player.shuffleRedo = state.redo;
    player.playedTitles = state.played;
    player.shuffle = state.shuffle;
    player.shuffleSkipSameTitle = state.skipSame;
    // Native owns its persisted mode; older bridges without repeatOne keep the prior non-random mode.
    if (state.shuffle) player.mode = "random";
    else if (typeof state.repeatOne === "boolean")
      player.mode = state.repeatOne ? "repeat-one" : "sequential";
    else if (player.mode === "random") player.mode = "sequential";
    player.playbackRate = state.rate;
    player.playing = state.playing;
    player.loading = state.loading;
    player.error = state.error;
    nativeSleepRevision = state.sleepRevision ?? "";
    sleep.until = state.sleepUntil;
    sleep.started = state.sleepStarted;
    sleep.afterTrack = state.afterTrack;
    if (isSleepMode(state.sleepMode)) sleep.mode = state.sleepMode;
    sleep.activeCustom =
      state.sleepCustomVersion === SLEEP_CUSTOM_VERSION
        ? sleepCustomSnapshot(state.sleepCustom)
        : { ...DEFAULT_SLEEP_CUSTOM };
    sleep.fired = state.sleepFired;
    if (sleep.until != null && sleep.started != null) {
      sleep.plannedSeconds ||= Math.ceil((sleep.until - sleep.started) / 1000);
      sleep.remaining = Math.max(
        0,
        Math.ceil((sleep.until - Date.now()) / 1000),
      );
      sleep.progress = Math.max(
        0,
        Math.min(
          1,
          (Date.now() - sleep.started) / (sleep.until - sleep.started),
        ),
      );
    } else {
      sleep.remaining = 0;
      sleep.plannedSeconds = 0;
      clearSleepTimer();
    }
  } finally {
    applyingNativeState = false;
  }
}
function syncNativeSleep() {
  nativeSleepRevision = `${Date.now()}-${Math.random()}`;
  syncNative();
}
function syncNative() {
  if (
    usesNativeAudio() &&
    nativeAudio &&
    nativeBootstrapDone &&
    nativeQueueMapped &&
    !nativeBootstrapPending &&
    !applyingNativeState
  )
    void nativeAudio.sync().catch(() => {});
}

/** 全局单例：当前播放项 + 加载态 + 当前播放列表 */
export const player = $state<{
  error: string;
  track: Track | null;
  loading: boolean;
  playing: boolean; // 真实播放状态（由 audio 事件驱动 + 看门狗纠偏）
  playlist: Track[];
  pos: number; // 当前播放项在 playlist 里的下标
  shuffle: boolean; // 随机播放（= mode === 'random' 的镜像，native 桥与旧快照仍读它）
  mode: PlayMode; // 单一播放模式：随机 / 单曲循环 / 顺序（三态循环切换）
  history: number[]; // 随机模式下已播过的下标（上一首用）
  playedTitles: string[]; // 已播曲目的「曲目标识」（同名歌曲视为同一首，随机不再抽）
  queueOpen: boolean; // 播放队列叠层开关
  playbackRate: number; // 播放倍速（clamp 到 [0.01, 8]）
  mediaEpoch: number; // 媒体元素切换代次（视频画面组件挂载后递增，供底栏重新绑定）
  dedupByName: boolean; // 随机去重：同名不同词是否算重复（true=同名即同曲，不重抽）
  shuffleSkipSameTitle: boolean; // 随机抽歌时是否回避与已播曲目同名的歌（独立于上面的身份判定）
  shuffleRedo: number[]; // 随机模式「下一曲」回退栈：上一曲压入当前曲，下一曲优先弹回（先入后出）
  sessionRestored: boolean; // 本次加载是否从本地快照恢复了播放队列
  progress: number; // 虚拟播放进度（秒）：UI 与跨端同步的唯一真相；媒体只在播放/用户 seek 时落地
  pendingSeek: { id: string; t: number; duration: number | null } | null; // 媒体元数据未到位时待应用的恢复进度（仅展示/首次定位用）
  durationHint: number | null; // 已知时长兑底（目录时长/历史元数据），媒体 duration 不可用时用作展示与定位基准
  lyricsOpen: boolean; // 歌词面板开关
}>({
  error: "",
  track: null,
  loading: false,
  playing: false,
  playlist: [],
  pos: -1,
  shuffle: false,
  mode: "sequential",
  history: [],
  playedTitles: [],
  queueOpen: false,
  playbackRate: 1,
  mediaEpoch: 0,
  dedupByName: true,
  shuffleSkipSameTitle: true,
  shuffleRedo: [],
  sessionRestored: false,
  progress: 0,
  pendingSeek: null,
  durationHint: null,
  lyricsOpen: false,
});

const RATE_KEY = "anyun-rate";
const RATE_MIN = 0.01;
const RATE_MAX = 8;

function clampRate(r: number): number {
  if (!Number.isFinite(r)) return 1;
  return Math.min(RATE_MAX, Math.max(RATE_MIN, r));
}

/** 设置播放倍速：clamp 到 [0.01, 8]，写 state + localStorage('anyun-rate') */
export function setRate(r: number) {
  const v = clampRate(r);
  player.playbackRate = v;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(RATE_KEY, String(v));
    } catch {
      /* 忽略存储失败 */
    }
  }
  scheduleSessionSave();
}

/** 从 localStorage 恢复倍速（非法值回退 1）；仅浏览器环境调用 */
export function initRate() {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(RATE_KEY);
    if (raw != null) player.playbackRate = clampRate(Number(raw));
  } catch {
    /* 忽略读取失败 */
  }
}

const DEDUP_KEY = "anyun-dedup";

/** 从 localStorage 恢复「同名不同词算重复」开关（缺省/非法值一律 true）；仅浏览器环境调用 */
export function initDedup() {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(DEDUP_KEY);
    if (raw === "0" || raw === "false") player.dedupByName = false;
    else if (raw === "1" || raw === "true") player.dedupByName = true;
    const rawSkip = window.localStorage.getItem(SKIP_SAME_KEY);
    if (rawSkip === "0" || rawSkip === "false")
      player.shuffleSkipSameTitle = false;
    else if (rawSkip === "1" || rawSkip === "true")
      player.shuffleSkipSameTitle = true;
  } catch {
    /* 忽略读取失败 */
  }
}

/** 切换「同名不同词算重复」：写 state + localStorage('anyun-dedup')；键基变了 → 清随机历史 */
export function setDedupByName(v: boolean) {
  player.dedupByName = v;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(DEDUP_KEY, v ? "1" : "0");
    } catch {
      /* 忽略存储失败 */
    }
  }
  player.history = [];
  player.shuffleRedo = [];
  player.playedTitles = player.track ? [trackKey(player.track)] : [];
  scheduleSessionSave();
}

const SKIP_SAME_KEY = "anyun-shuffle-skip-same";

/** 切换「随机避开同名」：写 state + localStorage；不影响「同名不同词算重复」的身份判定 */
export function setShuffleSkipSameTitle(v: boolean) {
  player.shuffleSkipSameTitle = v;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SKIP_SAME_KEY, v ? "1" : "0");
    } catch {
      /* 忽略存储失败 */
    }
  }
  scheduleSessionSave();
}

const MODE_KEY = "anyun-play-mode";

/** 从 localStorage 恢复播放模式（缺省/非法值 → 顺序播放）；仅浏览器环境调用 */
export function initMode() {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(MODE_KEY);
    if (isPlayMode(raw)) {
      player.mode = raw;
      player.shuffle = raw === "random";
    }
  } catch {
    /* 忽略读取失败 */
  }
}

/** 直接设置播放模式：重置随机历史（模式换了，旧的抽取状态不再有意义） */
export function setPlayMode(mode: PlayMode) {
  if (!isPlayMode(mode) || player.mode === mode) return;
  player.mode = mode;
  player.shuffle = mode === "random";
  player.history = [];
  player.shuffleRedo = [];
  player.playedTitles = player.track ? [trackKey(player.track)] : [];
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch {
      /* 忽略存储失败 */
    }
  }
  scheduleSessionSave();
}

/** 播放模式三态循环：随机 → 单曲循环 → 顺序 → 随机 */
export function cyclePlayMode(): PlayMode {
  const next = nextPlayMode(player.mode);
  setPlayMode(next);
  return next;
}

/** 曲目标识：同名歌曲（含不同场次）视为同一首；无标题的用切片文件名兜底 */
function trackKey(t: Track): string {
  if (player.dedupByName) return trackKeyOf(t.audio);
  return hasLyrics(t.audio)
    ? `L:${t.audio.title}#${lyricsFingerprint(t.audio)}`
    : trackKeyOf(t.audio);
}

/** 音频单例挂 globalThis：HMR 重载本模块也不会产生第二实例（防叠播） */
const gAudio = globalThis as typeof globalThis & {
  __anyunAudio?: HTMLAudioElement;
  /** 视频轨使用页面上真正的 <video> 元素（由视频画面组件注册），与音频单例互斥。 */
  __anyunVideo?: HTMLVideoElement;
  /** 当前已绑定事件/源的媒体元素。 */
  __anyunBound?: PlayerMedia;
  __anyunBoundEvents?: WeakSet<EventTarget>;
  /** 看门狗去重 + 指向最新模块的纠偏函数（HMR 后仍纠正当前 state） */
  __anyunFixFake?: () => void;
  __anyunWatchdog?: boolean;
  __anyunSessionInit?: boolean;
  __anyunSleepAudio?: SleepAudio;
  __anyunSyncSleep?: () => void;
};

/** 媒体元素：音频与视频共用同一套播放控制（play/pause/currentTime/playbackRate）。 */
export type PlayerMedia = HTMLAudioElement | HTMLVideoElement;

/** 当前轨是否为视频。 */
export function isVideoTrack(t: Track | null | undefined): boolean {
  return !!t && t.audio.kind === "video";
}

/** 视频画面组件挂载时注册 <video>；播放器随后把当前视频轨切到这个元素上。 */
export function registerVideoElement(el: HTMLVideoElement): void {
  gAudio.__anyunVideo = el;
  el.preload = "metadata";
  el.playsInline = true;
  attachAudioRenewal(
    el,
    () => player.track?.queueEntryId ?? "",
    (message) => {
      player.error = message;
      player.loading = false;
    },
  );
  bindMediaEvents(el);
  player.mediaEpoch += 1;
  if (isVideoTrack(player.track)) rebindMediaElement();
}

export function unregisterVideoElement(): void {
  gAudio.__anyunVideo = undefined;
  player.mediaEpoch += 1;
}

/**
 * 视频轨要换到（或换回）当前媒体的元素：只在媒体已落地或正在播放时切源；
 * 被动恢复（虚拟进度层）不会因为挂载画面组件而触发下载。
 */
function rebindMediaElement(): void {
  const t = player.track;
  if (!t) return;
  const target = currentMedia();
  if (gAudio.__anyunBound === target) return;
  const previous = gAudio.__anyunBound;
  const previous_landed =
    previous !== undefined && !!previous.src && landedTrackId === t.audio.id;
  const wasPlaying = previous ? !previous.paused : player.playing;
  const active = previous_landed || wasPlaying || player.playing;
  const position =
    previous && Number.isFinite(previous.currentTime)
      ? previous.currentTime
      : player.progress;
  const rate = player.playbackRate;
  gAudio.__anyunBound = target;
  if (previous) {
    try {
      previous.pause();
    } catch {
      /* 忽略 */
    }
    previous.removeAttribute?.("src");
  }
  if (!active) {
    // 未落地：保持空源，等用户播放/seek 时由 ensureMediaLanded 落地。
    landedTrackId = null;
    return;
  }
  target.playbackRate = rate;
  target.src = audioUrl(t.audio.opus);
  target.load();
  landedTrackId = t.audio.id;
  target.addEventListener(
    "loadedmetadata",
    () => {
      if (position > 0) {
        try {
          target.currentTime = Math.min(
            position,
            Number.isFinite(target.duration) ? target.duration : position,
          );
        } catch {
          /* 少数 UA 拒绝写进度 */
        }
      }
      if (wasPlaying)
        void target.play().catch(() => {
          player.playing = false;
        });
    },
    { once: true },
  );
}

/** 媒体事件绑定：真实播放状态 → player.playing / 进度快照；同一元素只绑定一次。 */
function bindMediaEvents(el: PlayerMedia): void {
  gAudio.__anyunBoundEvents ??= new WeakSet();
  if (gAudio.__anyunBoundEvents.has(el)) return;
  gAudio.__anyunBoundEvents.add(el);
  el.addEventListener("play", () => {
    gAudio.__anyunSyncSleep?.();
    void gAudio.__anyunSleepAudio?.resume();
    if (el.paused) return;
    stopRemoteProgressExtrapolation();
    player.playing = true;
    setMediaPlaybackState("playing");
    notifySessionSync("progress-now");
  });
  el.addEventListener("pause", () => {
    player.playing = false;
    setMediaPlaybackState("paused");
    notifySessionSync("progress-now");
  });
  el.addEventListener("ended", () => {
    player.playing = false;
    setMediaPlaybackState("paused");
    notifySessionSync("progress-now");
  });
  el.addEventListener("seeked", () => {
    if (!el.paused && Number.isFinite(el.currentTime))
      player.progress = el.currentTime;
    notifySessionSync("progress-now");
  });
  el.addEventListener("timeupdate", () => {
    if (!el.paused && Number.isFinite(el.currentTime))
      player.progress = el.currentTime;
    saveSessionProgress();
  });
  el.addEventListener("loadedmetadata", () => consumePendingSeek(el));
}

/** Apply (and clear) a pending restore seek once the media knows its duration. */
function consumePendingSeek(el: PlayerMedia): void {
  const pending = player.pendingSeek;
  if (!pending) return;
  const cur = player.track;
  if (!cur || cur.audio.id !== pending.id) {
    player.pendingSeek = null;
    return;
  }
  player.pendingSeek = null;
  if (!(pending.t > 0)) return;
  const d = Number.isFinite(el.duration) ? el.duration : 0;
  if (d > 0) player.durationHint = d;
  try {
    el.currentTime =
      d > 0 ? Math.min(pending.t, Math.max(0, d - 0.5)) : pending.t;
  } catch {
    /* 少数 UA 拒绝写进度 */
  }
}

function validDuration(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** Re-bind the fallback duration to the current track (null when unknown). */
function bindTrackDuration(
  audio: { duration: number | null } | null | undefined,
): void {
  player.durationHint = validDuration(audio?.duration);
}

function rememberPendingSeek(
  id: string,
  t: number,
  duration: number | null,
): void {
  const prev = player.pendingSeek;
  const sameTrack = prev?.id === id;
  const picked =
    validDuration(duration) ??
    (sameTrack
      ? (validDuration(prev?.duration) ?? player.durationHint ?? null)
      : null);
  if (picked !== null) player.durationHint = picked;
  player.pendingSeek = {
    id,
    t: Number.isFinite(t) && t > 0 ? t : 0,
    duration: picked,
  };
}

/** 远端正在播放时的本地外推锚点：显示值 = anchorT + (本机经过时间) × 倍速。 */
let remoteProgressAnchor: {
  id: string;
  anchorT: number;
  anchorAt: number;
  rate: number;
} | null = null;
let remoteProgressTimer: ReturnType<typeof setInterval> | null = null;

function stopRemoteProgressExtrapolation(): void {
  remoteProgressAnchor = null;
  if (remoteProgressTimer !== null) {
    clearInterval(remoteProgressTimer);
    remoteProgressTimer = null;
  }
}

/** 按本机时钟推进外推到 player.progress；不写快照、不触发同步事件（不是本地活动）。 */
function tickRemoteProgress(now = Date.now()): void {
  const anchor = remoteProgressAnchor;
  if (!anchor) return;
  const cur = player.track;
  if (!cur || cur.audio.id !== anchor.id) {
    stopRemoteProgressExtrapolation();
    return;
  }
  const elapsed = Math.max(0, now - anchor.anchorAt) / 1000;
  // 倍速会随 queue 同步，外推不能停在锚点创建时的旧值：变化时以当前位置重设锚点（位置连续，不跳变）。
  const liveRate =
    Number.isFinite(player.playbackRate) && player.playbackRate > 0
      ? player.playbackRate
      : 1;
  if (liveRate !== anchor.rate) {
    anchor.anchorT = anchor.anchorT + elapsed * anchor.rate;
    anchor.anchorAt = now;
    anchor.rate = liveRate;
  }
  const value = anchor.anchorT + ((now - anchor.anchorAt) / 1000) * anchor.rate;
  const limit =
    validDuration(player.durationHint) ?? validDuration(cur.audio.duration);
  if (limit !== null && value >= limit) {
    player.progress = limit;
    stopRemoteProgressExtrapolation();
    return;
  }
  player.progress = value;
}

/** 测试用：按给定本机时钟推进外推，不依赖真实定时器。 */
export function __tickRemoteProgressForTest(now: number): void {
  tickRemoteProgress(now);
}

function startRemoteProgressExtrapolation(
  id: string,
  t: number,
  playing: boolean,
): void {
  if (!playing) {
    stopRemoteProgressExtrapolation();
    return;
  }
  const rate =
    Number.isFinite(player.playbackRate) && player.playbackRate > 0
      ? player.playbackRate
      : 1;
  remoteProgressAnchor = { id, anchorT: t, anchorAt: Date.now(), rate };
  if (remoteProgressTimer === null && typeof setInterval === "function") {
    remoteProgressTimer = setInterval(() => tickRemoteProgress(), 250);
  }
}

/** Seek the current track: always updates the virtual progress; only touches media when landed. */
export function seekCurrentTo(t: number): boolean {
  const cur = player.track;
  if (!cur || !Number.isFinite(t) || t < 0) return false;
  stopRemoteProgressExtrapolation();
  const a = getAudio();
  const d = Number.isFinite(a.duration) ? a.duration : 0;
  const landed = landedTrackId === cur.audio.id && !!a.src;
  player.progress = t;
  if (landed && (d > 0 || usesNativeAudio())) {
    if (d > 0) player.durationHint = d;
    try {
      a.currentTime = d > 0 ? Math.min(t, Math.max(0, d - 0.5)) : t;
    } catch {
      /* 少数 UA 拒绝写进度 */
    }
    player.pendingSeek = null;
    return true;
  }
  const prev = player.pendingSeek;
  const sameTrack = prev?.id === cur.audio.id;
  const picked =
    validDuration(cur.audio.duration) ??
    (sameTrack
      ? (validDuration(prev?.duration) ?? player.durationHint ?? null)
      : null);
  if (picked !== null) player.durationHint = picked;
  player.pendingSeek = { id: cur.audio.id, t, duration: picked };
  return false;
}

/** Media element currently holds the landed track (src+load done). */
let landedTrackId: string | null = null;

/** Detach any loaded source so passive restore never downloads or plays media. */
function releaseMediaSource(): void {
  for (const el of [gAudio.__anyunAudio, gAudio.__anyunVideo]) {
    if (!el) continue;
    try {
      el.pause();
    } catch {
      /* ignore */
    }
    try {
      el.removeAttribute("src");
      el.load();
    } catch {
      /* ignore */
    }
  }
  landedTrackId = null;
}

/** Make sure media is loaded for the current track at virtual progress (no autoplay). */
export function ensureMediaLanded(): void {
  const t = player.track;
  if (!t) return;
  const a = currentMedia();
  if (landedTrackId === t.audio.id && a.src) {
    // Already landed; align media to virtual progress if paused and stale.
    if (a.paused) {
      const d = Number.isFinite(a.duration) ? a.duration : 0;
      if (d > 0 && Math.abs(a.currentTime - player.progress) > 0.25) {
        try {
          a.currentTime = Math.min(player.progress, Math.max(0, d - 0.5));
        } catch {
          /* ignore */
        }
      }
    }
    return;
  }
  bindTrackDuration(t.audio);
  if (gAudio.__anyunBound && gAudio.__anyunBound !== a) {
    try {
      gAudio.__anyunBound.pause();
    } catch {
      /* 忽略 */
    }
  }
  gAudio.__anyunBound = a;
  a.pause();
  a.src = audioUrl(t.audio.opus);
  const target =
    Number.isFinite(player.progress) && player.progress > 0
      ? player.progress
      : 0;
  const picked = validDuration(t.audio.duration) ?? player.durationHint;
  player.pendingSeek = { id: t.audio.id, t: target, duration: picked };
  landedTrackId = t.audio.id;
  a.load();
}

/** User-initiated play/pause toggle. Loads media on demand at the virtual progress. */
export function togglePlayback(): void {
  const t = player.track;
  if (!t) return;
  const a = getAudio();
  if (a.paused) {
    stopRemoteProgressExtrapolation(); // 本地开始播放：由媒体接管进度
    // 被动恢复后媒体未落地，点击起播会先加载：立即给出加载反馈（事件到达后由 play/canplay 清除）。
    player.loading = true;
    ensureMediaLanded();
    a.play().catch((e) => {
      if (player.track?.queueEntryId !== t.queueEntryId) return;
      player.loading = false;
      player.playing = false;
      player.error =
        e?.name === "NotAllowedError"
          ? "队列已就绪，点击播放"
          : e?.message || "播放未能开始，请点击播放重试";
    });
  } else {
    a.pause();
  }
}

/** 当前该用哪个媒体元素：视频轨且画面组件已挂载 → <video>，否则音频单例。 */
function currentMedia(): PlayerMedia {
  void player.mediaEpoch; // 画面组件注册/注销后重新求值
  const t = player.track;
  if (isVideoTrack(t) && gAudio.__anyunVideo) return gAudio.__anyunVideo;
  return ensureAudio();
}

function ensureAudio(): HTMLAudioElement {
  if (usesNativeAudio()) {
    nativeAudio ??= new NativeAudio(
      nativeConfig,
      applyNativeState,
      (message, loading = false) => {
        player.error = message;
        player.loading = loading;
      },
    );
    return nativeAudio as unknown as HTMLAudioElement;
  }
  if (!gAudio.__anyunAudio) {
    const a = new Audio();
    a.preload = "metadata";
    attachAudioRenewal(
      a,
      () => player.track?.queueEntryId ?? "",
      (message) => {
        player.error = message;
        player.loading = false;
      },
    );
    a.playbackRate = player.playbackRate; // 创建时即应用当前倍速
    // 一次性绑定：audio 的真实播放状态 → player.playing（M4 状态真实）
    bindMediaEvents(a);
    gAudio.__anyunAudio = a;
  }
  return gAudio.__anyunAudio;
}

/** 假播放纠偏：状态说在播、音频却 paused（移动端切后台被系统抢占/被其它媒体打断）→ 立即改回未播放 */
function fixFakePlaying() {
  const a = gAudio.__anyunBound;
  if (!a || !player.track || !player.playing) return;
  if (a.paused) player.playing = false;
}
gAudio.__anyunFixFake = fixFakePlaying;

if (
  typeof window !== "undefined" &&
  !usesNativeAudio() &&
  !gAudio.__anyunWatchdog
) {
  gAudio.__anyunWatchdog = true;
  // 声明为媒体播放会话：支持的平台据此改善锁屏控件与混音处理（不支持则忽略）
  try {
    const as = (navigator as unknown as { audioSession?: { type: string } })
      .audioSession;
    if (as) as.type = "playback";
  } catch {
    /* 忽略 */
  }
  // 看门狗：每秒对账一次；回前台立刻对账（OS 抢占无法阻止，只保证状态诚实）
  setInterval(() => gAudio.__anyunFixFake?.(), 1000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      gAudio.__anyunFixFake?.();
      gAudio.__anyunSyncSleep?.();
      void gAudio.__anyunSleepAudio?.resume();
      // 回前台时刷新系统浮层状态，避免卡片停留在过期状态
      const a = gAudio.__anyunAudio;
      if (!player.track) setMediaPlaybackState("none");
      else setMediaPlaybackState(a && !a.paused ? "playing" : "paused");
    } else {
      writeSessionSnapshot(); // 切后台兜底保存
      notifySessionSync("flush");
    }
  });
}

function playCurrent() {
  player.error = "";
  const t = player.playlist[player.pos];
  stopRemoteProgressExtrapolation();
  if (!t) {
    player.track = null;
    player.pendingSeek = null;
    player.progress = 0;
    return;
  }
  player.track = t;
  player.pendingSeek = null;
  player.progress = 0;
  bindTrackDuration(t.audio);
  player.loading = true;
  const a = getAudio(); // Resume a suspended gain graph within the track-selection gesture.
  if (gAudio.__anyunBound && gAudio.__anyunBound !== a) {
    try {
      gAudio.__anyunBound.pause();
    } catch {
      /* 忽略 */
    }
  }
  gAudio.__anyunBound = a;
  a.src = audioUrl(t.audio.opus);
  landedTrackId = t.audio.id;
  a.load();
  a.play().catch((e) => {
    if (player.track?.queueEntryId !== t.queueEntryId) return;
    player.loading = false;
    player.playing = false;
    player.error =
      e?.name === "NotAllowedError"
        ? "队列已就绪，点击播放"
        : "播放未能开始，请点击播放重试";
  });
  updateMediaSession(t);
  scheduleSessionSave();
}

/* ---------- Media Session：让系统媒体浮层（Windows/手机锁屏）显示歌名并可上/下一首 ---------- */

let mediaHandlersBound = false;

/** 系统媒体浮层的 metadata：有歌词时「歌名」处放当前歌词、「作者」处放歌名；无歌词保持原样 */
function buildMetadata(t: Track, lyricText: string | null): MediaMetadata {
  const md =
    typeof t.audio.startAt === "number" && Number.isFinite(t.audio.startAt)
      ? dateCard(t.audio.startAt).md
      : "";
  const name = t.audio.title || "（未识别）";
  // owner 2026-11-01：iOS 对每次元数据更新都会重取 artwork 造成封面闪烁 → 不再提供专辑图
  return new MediaMetadata({
    title: lyricText ?? name,
    artist: lyricText != null ? name : brandName(),
    album: md ? `${brandName()} · ${md}` : brandName(),
  });
}

// 歌词 → 系统浮层的去重缓存：同一曲目同一行不重复构造 MediaMetadata
let mdLineIdx = -1;
let mdClipFile = "";

function updateMediaSession(t: Track) {
  if (usesNativeAudio()) return;
  if (typeof navigator === "undefined" || !("mediaSession" in navigator))
    return;
  const ms = navigator.mediaSession;
  mdLineIdx = -1;
  mdClipFile = "";
  ms.metadata = buildMetadata(t, null);
  if (!mediaHandlersBound) {
    mediaHandlersBound = true;
    ms.setActionHandler("play", () => {
      getAudio()
        .play()
        .catch((e) => console.warn("[media] 系统播放按钮被浏览器拒绝：", e));
    });
    ms.setActionHandler("pause", () => getAudio().pause());
    ms.setActionHandler("previoustrack", () => step(-1));
    ms.setActionHandler("nexttrack", () => step(1));
    ms.setActionHandler("seekbackward", (d) => {
      const a = getAudio();
      a.currentTime = Math.max(0, a.currentTime - (d?.seekOffset ?? 10));
    });
    ms.setActionHandler("seekforward", (d) => {
      const a = getAudio();
      a.currentTime = Math.min(
        a.duration || 0,
        a.currentTime + (d?.seekOffset ?? 10),
      );
    });
  }
}

/** 播放进度变化时把当前歌词行同步到系统媒体浮层（仅在有歌词的曲目上生效） */
export function syncLyricMetadata(t: Track | null, pos: number) {
  if (usesNativeAudio()) return;
  if (typeof navigator === "undefined" || !("mediaSession" in navigator))
    return;
  if (!t || !hasLyrics(t.audio) || !Number.isFinite(pos)) return;
  const idx = lyricDisplayIndexAt(t.audio.lyrics, pos, t.audio.duration ?? 0);
  // 同刻多行（含尾部超界折叠行）只推第一行（owner 2026-11-07：元数据无动画延迟概念）
  const group = sameTimeGroupBounds(t.audio.lyrics, idx, t.audio.duration ?? 0);
  const metaIdx = group ? group[0] : -1;
  if (metaIdx === mdLineIdx && mdClipFile === t.audio.opus) return;
  mdLineIdx = metaIdx;
  mdClipFile = t.audio.opus;
  navigator.mediaSession.metadata = buildMetadata(
    t,
    metaIdx < 0 ? null : t.audio.lyrics![metaIdx].text,
  );
}

/** 同步系统浮层播放状态：不设的 UA 只能靠猜，iOS/macOS 锁屏控件可能因此卡在过期状态 */
export function setMediaPlaybackState(s: "none" | "paused" | "playing") {
  if (usesNativeAudio()) return;
  if (typeof navigator === "undefined" || !("mediaSession" in navigator))
    return;
  try {
    navigator.mediaSession.playbackState = s;
  } catch {
    /* 忽略 */
  }
}

/** 播放进度上报给系统浮层（timeupdate 里调用）；倍速跟实际值，防进度漂移 */
export function reportPlaybackState(duration: number, position: number) {
  if (usesNativeAudio()) return;
  if (typeof navigator === "undefined" || !("mediaSession" in navigator))
    return;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position))
    return;
  try {
    navigator.mediaSession.setPositionState({
      duration,
      position: Math.min(position, duration),
      playbackRate: player.playbackRate > 0 ? player.playbackRate : 1,
    });
  } catch {
    /* 浏览器拒绝非法值时忽略 */
  }
}

function allowQueueChange(list: Track[], replace = false) {
  try {
    assertQueueBudget(player.playlist, list, { replace });
    return true;
  } catch (e) {
    player.error = e instanceof Error ? e.message : "队列超过安全预算";
    return false;
  }
}
/** 采纳一个播放列表并从第 i 项开始播放 */
export function adopt(list: Track[], i: number) {
  if (!list[i] || !allowQueueChange(list, true)) return;
  nativeQueueMapped = true;
  player.playlist = list;
  player.pos = i;
  player.history = [];
  player.shuffleRedo = [];
  player.playedTitles = [trackKey(list[i])];
  playCurrent();
}

/** 按时间生成结果的插入语义：空闲（无当前曲）或空队列 → 整队替换并从首项播放；正在播 → append 队尾不动当前。返回插入数 */
export function insertRange(tracks: Track[]): number {
  if (tracks.length === 0) return 0;
  prependTracks(tracks);
  return tracks.length;
}

/** 把一组曲目插到队列最前面并切到 list[i]（默认第一首）；既有队列整体后移保留，随机回退栈同步平移 */
export function prependAt(list: Track[], i = 0) {
  if (!list[i] || !allowQueueChange(list)) return;
  list = list.map((t) => makeTrack(t.audio));
  const n = list.length;
  player.history = player.history.map((h) => h + n);
  player.shuffleRedo = player.shuffleRedo.map((h) => h + n);
  const hadCur = player.pos >= 0;
  const curPos = player.pos;
  player.playlist = [...list, ...player.playlist];
  if (hadCur) {
    player.pos = curPos + n;
    recordVisit(); // 原当前曲以新下标入历史，上一曲可回
  }
  player.pos = i;
  playCurrent();
}

/** 定位播放队列中第 i 项（记录历史与已播曲目，供随机模式去重/回退） */
export function playAt(i: number) {
  stepTo(i);
}

/** 移除队列中指定行：移除项在当前项之前 pos--；等于当前项则顺延播放下一首/停止 */
export function removeAt(index: number) {
  if (index < 0 || index >= player.playlist.length) return;
  player.playlist = player.playlist.filter((_, i) => i !== index);
  player.history = player.history
    .filter((h) => h !== index)
    .map((h) => (h > index ? h - 1 : h));
  player.shuffleRedo = player.shuffleRedo
    .filter((h) => h !== index)
    .map((h) => (h > index ? h - 1 : h));
  if (index < player.pos) {
    player.pos -= 1;
  } else if (index === player.pos) {
    if (player.pos >= player.playlist.length) {
      player.pos = -1;
      player.track = null;
      getAudio().pause();
    } else {
      playCurrent();
    }
  }
  scheduleSessionSave();
}

/** 手动调序：把队列中 from 项移动到 to 位置；越界或相同位置直接返回 */
export function moveTrack(from: number, to: number) {
  const n = player.playlist.length;
  if (from < 0 || to < 0 || from >= n || to >= n || from === to) return;
  const old = [...player.playlist];
  const removed = player.playlist.splice(from, 1)[0];
  player.playlist.splice(to, 0, removed);
  if (from === player.pos) {
    player.pos = to;
  } else if (from < player.pos && to >= player.pos) {
    player.pos -= 1;
  } else if (from > player.pos && to <= player.pos) {
    player.pos += 1;
  }
  const remap = (h: number) =>
    player.playlist.findIndex((t) => t.queueEntryId === old[h]?.queueEntryId);
  player.history = player.history.map(remap).filter((h) => h >= 0);
  player.shuffleRedo = player.shuffleRedo.map(remap).filter((h) => h >= 0);
  scheduleSessionSave();
}

/**
 * 清空播放列表：停止当前播放并复位播放器状态 —— 当前曲目、进度、播放态、
 * 媒体会话（metadata/playbackState）、随机历史与会话快照一并清掉。
 */
export function clearQueue() {
  const native = usesNativeAudio();
  const a = getAudio();
  a.pause();
  if (!native) {
    try {
      a.currentTime = 0;
    } catch {
      /* 某些 UA 在无 src 时拒绝写 currentTime */
    }
    a.removeAttribute("src");
    a.load();
  }

  player.playlist = [];
  player.pos = -1;
  player.track = null;
  player.playing = false;
  player.loading = false;
  player.history = [];
  player.playedTitles = [];
  player.shuffleRedo = [];
  player.sessionRestored = false;
  player.progress = 0;
  player.pendingSeek = null;
  player.durationHint = null;
  landedTrackId = null;
  stopRemoteProgressExtrapolation();
  nativeQueueMapped = true;

  setMediaPlaybackState("none");
  if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = null;
    } catch {
      /* 忽略不支持清空 metadata 的 UA */
    }
  }

  if (sessionSaveTimer) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(SESSION_KEY);
    } catch {
      /* 隐私模式：静默 */
    }
  }
  // 原生壳：把空队列推给原生侧，否则后台播放在 App 内还会继续。
  // 显式清空必须无条件送达：常规 syncNative 的守卫（bootstrap 未完成 / 队列未映射 /
  // 正在 applyNativeState）任一为假，空队列就到不了原生，原生继续持有曲目，
  // 下一次 publish 会把队列重新带回 UI（真机 #25 症状：只暂停+归零，没清掉）。
  if (native) flushNativeClear();
  notifySessionSync("queue");
}

/**
 * 显式清空专用：payload 在此刻（Web 状态已清空）冻结后交给 adapter。
 * 不能走 sync() 的「派发时再读状态」——pause/seek 的旧快照可能先把队列写回 UI，
 * 于是派发时读到的又是满队列，空 configure 永远发不出去。
 */
function flushNativeClear() {
  ensureAudio();
  if (!nativeAudio) return;
  const config = nativeConfig();
  void nativeAudio.clear(config).then(
    () => console.info("[clear] native queue cleared"),
    (error) => console.warn("[clear] native clear failed", error),
  );
}

/** 切到随机/关闭随机（保留为旧调用点的薄封装；UI 已改用三态循环） */
export function toggleShuffle() {
  setPlayMode(player.mode === "random" ? "sequential" : "random");
}

/** 把当前曲记入随机历史与已播（切走前调用） */
function recordVisit() {
  if (player.pos < 0) return;
  player.history.push(player.pos);
  const cur = player.playlist[player.pos];
  if (cur) {
    const k = trackKey(cur);
    if (!player.playedTitles.includes(k)) player.playedTitles.push(k);
  }
}

/** 在当前列表里随机挑一首：已播过的「曲目」不抽；开「随机避开同名」时同名已播歌一并回避；全播过则重置池 */
export function playRandom() {
  if (usesNativeAudio()) {
    ensureAudio();
    void nativeAudio!.command("random").catch(() => {});
    return;
  }
  if (player.playlist.length === 0) return;
  const keys = player.playlist.map(trackKey);
  const avoid = player.shuffleSkipSameTitle
    ? shuffleAvoidIdx(
        player.playlist.map((t) => t.audio.title),
        keys,
        player.playedTitles,
      )
    : undefined;
  const pick = pickShuffleIndex(keys, player.playedTitles, player.pos, avoid);
  if (!pick) return;
  if (pick.reset) player.playedTitles = [];
  player.shuffleRedo = []; // 主动随机开新曲：旧的「下一曲回退栈」作废
  stepTo(pick.index);
}

/** 「下一首」是否还有去处：随机模式按 step(1) 的取曲路径判（不看队尾），其余按队列顺序。
 * 与随机抽曲共用 pickShuffleIndex / 回退栈，避免按钮态与实际行为脱节。 */
export function hasNextTrack(): boolean {
  const n = player.playlist.length;
  if (player.mode === "random") {
    if (n < 2) return false; // 单曲队列没有「另一首」可换
    const keys = player.playlist.map(trackKey);
    const avoid = player.shuffleSkipSameTitle
      ? shuffleAvoidIdx(
          player.playlist.map((t) => t.audio.title),
          keys,
          player.playedTitles,
        )
      : undefined;
    return (
      peekShuffleNext(
        keys,
        player.playedTitles,
        player.pos,
        player.shuffleRedo,
        avoid,
      ) != null
    );
  }
  const cur = player.pos >= 0 ? player.pos : 0;
  return cur < n - 1;
}

/** 跳到列表内第 i 项（记录历史与已播曲目，供随机模式去重/回退） */
function stepTo(i: number) {
  if (i < 0 || i >= player.playlist.length || i === player.pos) return;
  recordVisit();
  player.shuffleRedo = []; // 手动定位 = 新方向，回退栈作废
  player.pos = i;
  playCurrent();
}

export function playAudio(audio: DiaryAudio) {
  const hit = player.playlist.findIndex((t) => t.audio.id === audio.id);
  if (hit >= 0) {
    if (hit !== player.pos) recordVisit();
    player.pos = hit;
    playCurrent();
    return;
  }
  const candidate = makeTrack(audio);
  if (!allowQueueChange([candidate])) return;
  const at = player.pos < 0 ? 0 : player.pos + 1;
  recordVisit();
  player.history = player.history.map((h) => (h >= at ? h + 1 : h));
  player.shuffleRedo = player.shuffleRedo.map((h) => (h >= at ? h + 1 : h));
  player.playlist = [
    ...player.playlist.slice(0, at),
    candidate,
    ...player.playlist.slice(at),
  ];
  player.pos = at;
  playCurrent();
}
let entrySequence = 0;
export function makeTrack(audio: PlaybackAudio): Track {
  return {
    queueEntryId:
      String(Date.now()) + "-" + ++entrySequence + "-" + Math.random(),
    audio,
  };
}
export function prependTracks(list: Track[] | DiaryAudio[], i = 0) {
  prependAt(
    list.map((t) => makeTrack("audio" in t ? t.audio : t)),
    i,
  );
}

/** 在当前播放列表中上/下一首；随机模式：上一曲压栈当前曲并弹历史，下一曲优先按栈弹回（先入后出），栈空才随机。
 * 单曲循环 / 顺序：手动上/下一首仍按队列顺序走（循环只影响「自然播完」）。 */
export function step(delta: number) {
  if (usesNativeAudio()) {
    ensureAudio();
    void nativeAudio!.command(delta > 0 ? "next" : "previous").catch(() => {});
    return;
  }
  if (player.mode === "random") {
    if (delta > 0) {
      const nxt = player.shuffleRedo.pop();
      if (
        nxt != null &&
        nxt >= 0 &&
        nxt < player.playlist.length &&
        nxt !== player.pos
      ) {
        recordVisit(); // 跳回的曲也记历史：再按上一曲仍可返回
        player.pos = nxt;
        playCurrent();
        return;
      }
      playRandom();
    } else {
      if (player.pos >= 0) player.shuffleRedo.push(player.pos);
      const prev = player.history.pop();
      if (prev != null) {
        player.pos = prev;
        playCurrent();
      }
    }
    return;
  }
  const pos = player.pos + delta;
  if (pos >= 0 && pos < player.playlist.length) {
    player.pos = pos;
    playCurrent();
  }
}

/* ---------- 会话快照：刷新后恢复队列/进度（保持暂停，绝不自动出声） ---------- */

const SESSION_KEY = "anyun-session-v2";
const LEGACY_SESSION_KEY = "anyun-session-v1";
const knownSessionAudios = new Map<string, DiaryAudio>();
let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
let lastProgressSave = 0;

type SessionSnapshot = {
  v: 2;
  queue: Track[];
  cur: number; // 当前项下标（-1 = 无当前项）
  t: number; // 当前曲目进度（秒）
  shuffle: boolean;
  /** 三态播放模式；旧快照只有 shuffle 布尔值 */
  mode?: PlayMode;
  skipSame: boolean;
  dedup: boolean;
  rate: number;
  history?: number[];
  redo?: number[];
  played?: string[];
  /** Wall-clock time of this snapshot; used to choose local vs cloud at login. */
  updatedAt?: number;
};

function collectSnapshot(updatedAt = Date.now()): SessionSnapshot | null {
  if (player.playlist.length === 0) return null;
  return {
    v: 2,
    queue: JSON.parse(JSON.stringify(player.playlist)),
    cur: player.pos,
    t: Number.isFinite(player.progress) ? player.progress : 0,
    shuffle: player.mode === "random",
    mode: player.mode,
    skipSame: player.shuffleSkipSameTitle,
    dedup: player.dedupByName,
    rate: player.playbackRate,
    history: [...player.history],
    redo: [...player.shuffleRedo],
    played: [...player.playedTitles],
    updatedAt,
  };
}

function writeSessionSnapshot(updatedAt?: number) {
  if (typeof window === "undefined" || nativeBootstrapPending) return;
  const snap = collectSnapshot(updatedAt);
  try {
    if (snap) window.localStorage.setItem(SESSION_KEY, JSON.stringify(snap));
    else window.localStorage.removeItem(SESSION_KEY);
  } catch {
    /* 配额/隐私模式：静默 */
  }
}

/** Timestamp of the last local session snapshot (0 when absent/legacy). */
export function readLocalSessionUpdatedAt(): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { updatedAt?: unknown };
    return typeof parsed?.updatedAt === "number" &&
      Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : 0;
  } catch {
    return 0;
  }
}

/** 变更后去抖保存（队列/开关类变更调用） */
export function scheduleSessionSave() {
  syncNative();
  notifySessionSync("queue");
  if (typeof window === "undefined") return;
  if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(writeSessionSnapshot, 300);
}

/** 进度节流保存：≥5s 一次；切后台/关页由监听兜底 */
export function saveSessionProgress() {
  const now = Date.now();
  if (now - lastProgressSave < 5000) return;
  lastProgressSave = now;
  writeSessionSnapshot();
  notifySessionSync("progress");
}

function validSnapshotTrack(t: unknown): t is Track {
  const x = t as Track;
  return (
    !!x &&
    typeof x.queueEntryId === "string" &&
    !!x.audio &&
    typeof x.audio.id === "string" &&
    typeof x.audio.opus === "string" &&
    ((typeof x.audio.monthId === "string" &&
      Number.isFinite(x.audio.startAt)) ||
      (x.audio.legacyNative === true &&
        x.audio.startAt == null &&
        x.audio.monthId == null &&
        x.audio.opus.startsWith("https://")))
  );
}

/** Missing or ambiguous references defer the entire migration; v1 is never modified. */
function migrateLegacySession(): SessionSnapshot | null {
  const raw = window.localStorage.getItem(LEGACY_SESSION_KEY);
  if (!raw || player.playlist.length) return null;
  const old = JSON.parse(raw);
  if (old?.v !== 1 || !Array.isArray(old.queue) || !Number.isInteger(old.cur))
    return null;
  const queue: Track[] = [];
  for (const ref of old.queue) {
    const matches = [...knownSessionAudios.values()].filter((audio) => {
      if (typeof ref === "string")
        return audio.file === ref || audio.opus === ref;
      if (!ref || typeof ref !== "object") return false;
      const legacy = audio as DiaryAudio & {
        recFile?: string;
        clipFile?: string;
      };
      if (typeof ref.recFile === "string" && typeof ref.clipFile === "string") {
        return (
          (legacy.recFile === ref.recFile &&
            (legacy.clipFile ?? audio.file) === ref.clipFile) ||
          audio.file === ref.recFile + "/" + ref.clipFile
        );
      }
      return (
        (typeof ref.file === "string" && audio.file === ref.file) ||
        (typeof ref.opus === "string" && audio.opus === ref.opus)
      );
    });
    if (matches.length !== 1) return null;
    queue.push(makeTrack(JSON.parse(JSON.stringify(matches[0]))));
  }
  const snap: SessionSnapshot = { ...old, v: 2, queue };
  window.localStorage.setItem(SESSION_KEY, JSON.stringify(snap));
  knownSessionAudios.clear();
  return snap;
}

/** 测试专用：重置 initSession 的一次性守卫（生产代码勿调） */
export function __resetSessionGuardForTest() {
  gAudio.__anyunSessionInit = false;
}

/** 启动恢复：读快照 → 重建队列 → 预载当前曲到进度处（保持暂停）；仅浏览器调用一次 */
export function initSession() {
  if (typeof window === "undefined" || gAudio.__anyunSessionInit) return;
  if (usesNativeAudio() && !nativeBootstrapDone) {
    nativeBootstrapDone = true;
    nativeBootstrapPending = true;
    ensureAudio();
    void nativeAudio!.ready
      .then((state) => {
        nativeBootstrapPending = false;
        if (state.queue.length || player.playlist.length) {
          player.sessionRestored = true;
          gAudio.__anyunSessionInit = true;
          // Native restoration hydrates lyrics itself. Startup only reads native state:
          // refresh metadata for queues persisted by an earlier native build, but native
          // state owns playback and valid sleep timers; do not overwrite it on startup.
        } else initSession();
      })
      .catch(() => {});
    return;
  }
  if (
    typeof window === "undefined" ||
    nativeBootstrapPending ||
    gAudio.__anyunSessionInit
  )
    return;
  let snap: SessionSnapshot | null = null;
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (raw) {
      const p = JSON.parse(raw) as SessionSnapshot;
      if (
        p &&
        p.v === 2 &&
        Array.isArray(p.queue) &&
        p.queue.every(validSnapshotTrack) &&
        typeof p.cur === "number"
      ) {
        snap = p;
      }
    }
  } catch {
    snap = null; // 坏数据整条丢弃
  }

  if (!snap) {
    try {
      // Any existing v2 wins, even if a newer client wrote an unknown schema.
      if (window.localStorage.getItem(SESSION_KEY)) {
        gAudio.__anyunSessionInit = true;
        return;
      }
      snap = migrateLegacySession();
      if (
        !snap &&
        window.localStorage.getItem(LEGACY_SESSION_KEY) &&
        !player.playlist.length
      )
        return;
    } catch {
      return;
    }
  }
  gAudio.__anyunSessionInit = true;

  if (snap) {
    const tracks = snap.queue;
    if (tracks.length > 0) {
      const origFile =
        snap.cur >= 0 && snap.cur < snap.queue.length
          ? snap.queue[snap.cur]
          : null;
      const cur = origFile ? snap.cur : -1;
      player.playlist = tracks;
      const indices = (value: unknown) =>
        Array.isArray(value)
          ? value.filter(
              (i): i is number =>
                Number.isInteger(i) && i >= 0 && i < tracks.length,
            )
          : [];
      player.history = indices(snap.history);
      player.shuffleRedo = indices(snap.redo);
      player.playedTitles = Array.isArray(snap.played)
        ? snap.played.filter((x) => typeof x === "string")
        : [];
      player.track = tracks[cur] ?? null;
      player.pos = cur;
      player.mode = isPlayMode(snap.mode)
        ? snap.mode
        : snap.shuffle
          ? "random"
          : "sequential";
      player.shuffle = player.mode === "random";
      player.shuffleSkipSameTitle = snap.skipSame !== false;
      player.dedupByName = snap.dedup !== false;
      if (Number.isFinite(snap.rate) && snap.rate > 0)
        player.playbackRate = clampRate(snap.rate);
      player.sessionRestored = true;
      if (cur >= 0) {
        player.track = tracks[cur];
        bindTrackDuration(tracks[cur].audio);
        // 虚拟进度层：只恢复进度显示，不加载媒体（用户点播放时才落地）。
        player.progress = Number.isFinite(snap.t) && snap.t > 0 ? snap.t : 0;
        player.playing = false;
        player.loading = false;
        landedTrackId = null;
        releaseMediaSource();
        setMediaPlaybackState("paused");
      } else {
        player.progress = 0;
      }
      // Queue snapshots are independent of catalog loading.
    } else {
      try {
        window.localStorage.removeItem(SESSION_KEY);
      } catch {
        /* 忽略 */
      }
    }
  }

  // 关页兜底（pagehide 是移动端唯一可靠的卸载点；visibilitychange 在看门狗块里）
  window.addEventListener("pagehide", () => {
    writeSessionSnapshot();
    notifySessionSync("flush");
  });
}

/** Cross-device state applied from SlotSync (always paused; never auto-plays). */
export interface SyncedPlaybackState {
  queue: Track[];
  cur: number;
  t: number;
  /** 远端当前是否为播放态；true 时本地按本机时钟外推进度显示。 */
  playing?: boolean;
  mode: PlayMode;
  skipSame: boolean;
  dedup: boolean;
  rate: number;
  history: number[];
  redo: number[];
  played: string[];
  updatedAt: number;
}

export function applySyncedState(state: SyncedPlaybackState): void {
  if (!state || !Array.isArray(state.queue)) throw new Error("无效的同步状态");
  if (sessionSaveTimer) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
  }
  if (state.queue.length === 0) {
    clearQueue();
    return;
  }
  const tracks = state.queue;
  const cur =
    Number.isInteger(state.cur) && state.cur >= 0 && state.cur < tracks.length
      ? state.cur
      : -1;
  player.playlist = tracks;
  player.pos = cur;
  player.track = tracks[cur] ?? null;
  const indices = (value: unknown) =>
    Array.isArray(value)
      ? value.filter(
          (i): i is number =>
            Number.isInteger(i) && i >= 0 && i < tracks.length,
        )
      : [];
  player.history = indices(state.history);
  player.shuffleRedo = indices(state.redo);
  player.playedTitles = Array.isArray(state.played)
    ? state.played.filter((x) => typeof x === "string")
    : [];
  player.mode = isPlayMode(state.mode) ? state.mode : "sequential";
  player.shuffle = player.mode === "random";
  player.shuffleSkipSameTitle = state.skipSame !== false;
  player.dedupByName = state.dedup !== false;
  if (Number.isFinite(state.rate) && state.rate > 0)
    player.playbackRate = clampRate(state.rate);
  player.sessionRestored = true;
  player.loading = false;
  player.playing = false;
  player.error = "";

  try {
    window.localStorage.setItem(MODE_KEY, player.mode);
    window.localStorage.setItem(RATE_KEY, String(player.playbackRate));
    window.localStorage.setItem(DEDUP_KEY, player.dedupByName ? "1" : "0");
    window.localStorage.setItem(
      SKIP_SAME_KEY,
      player.shuffleSkipSameTitle ? "1" : "0",
    );
  } catch {
    /* optional */
  }

  if (cur >= 0) {
    bindTrackDuration(tracks[cur].audio);
    // 虚拟进度层：应用远端状态只更新虚拟进度，不加载/不 seek 媒体，避免被动端产生媒体事件回写云端。
    const t = Number.isFinite(state.t) && state.t > 0 ? state.t : 0;
    player.progress = t;
    player.pendingSeek = null;
    player.playing = false;
    player.loading = false;
    landedTrackId = null;
    releaseMediaSource();
    setMediaPlaybackState("paused");
    // 远端在播：展示值按本机时钟继续上涨，不依赖心跳推送。
    startRemoteProgressExtrapolation(
      tracks[cur].audio.id,
      t,
      state.playing === true,
    );
  } else {
    stopRemoteProgressExtrapolation();
    player.progress = 0;
    player.pendingSeek = null;
    player.durationHint = null;
    landedTrackId = null;
    releaseMediaSource();
    setMediaPlaybackState("none");
  }
  writeSessionSnapshot(state.updatedAt);
}

/** Apply a remote playback-rate change to the current queue (virtual only, no sync hook). */
export function applySyncedRate(rate: number, updatedAt: number): boolean {
  if (!Number.isFinite(rate) || rate <= 0) return false;
  const v = clampRate(rate);
  if (player.playbackRate === v) return true;
  player.playbackRate = v;
  try {
    window.localStorage.setItem(RATE_KEY, String(v));
  } catch {
    /* optional */
  }
  writeSessionSnapshot(updatedAt);
  return true;
}

/** Apply a remote progress reading to the current (already matching) track (virtual only). */
export function applySyncedProgress(
  id: string | null,
  t: number,
  updatedAt: number,
  playing = false,
): boolean {
  if (sessionSaveTimer) {
    clearTimeout(sessionSaveTimer);
    sessionSaveTimer = null;
  }
  const current = player.track;
  if (!id || !current || current.audio.id !== id) return false;
  if (!Number.isFinite(t) || t < 0) return false;
  if (player.playing) return false; // never yank a locally playing device
  player.progress = t;
  startRemoteProgressExtrapolation(id, t, playing);
  writeSessionSnapshot(updatedAt);
  return true;
}

/** 停掉当前曲并清空当前项（不清队列）：URL 范围接管等场景用 */
export function stopCurrent() {
  const a = gAudio.__anyunBound ?? getAudio();
  stopRemoteProgressExtrapolation();
  a.pause();
  a.removeAttribute("src");
  player.track = null;
  player.pos = -1;
  a.load();
  player.progress = 0;
  player.pendingSeek = null;
  player.durationHint = null;
  landedTrackId = null;
  player.loading = false;
  setMediaPlaybackState("none");
  scheduleSessionSave();
}

/** 当前媒体元素（视频轨且画面已挂载时返回 <video>）。 */
export function getAudio(): PlayerMedia {
  // UI/MediaSession callers reach this within a play gesture, before audio.play().
  void gAudio.__anyunSleepAudio?.resume();
  return currentMedia();
}

/** 睡眠定时器：墙钟截止时间跨切歌/暂停不重置；Web 只记忆下一次计划；原生恢复运行快照及墙钟截止时间。 */
export const sleep = $state<{
  until: number | null;
  started: number | null;
  afterTrack: boolean;
  remaining: number;
  progress: number;
  plannedSeconds: number; // 本次定时原始总时长：曲线手柄按它换算剩余比例
  fired: boolean;
  preset: SleepMode;
  mode: SleepMode; // 本次已启动的方式，和下一次选择分开
  custom: SleepCustomParameters; // Editable next-start plan only.
  activeCustom: SleepCustomParameters; // Detached running snapshot.
  supportsCustomSleep: boolean | null;
  notice: string | null;
}>({
  until: null,
  started: null,
  afterTrack: false,
  remaining: 0,
  progress: 0,
  plannedSeconds: 0,
  fired: false,
  preset: "gentle",
  mode: "gentle",
  custom: { ...DEFAULT_SLEEP_CUSTOM },
  activeCustom: { ...DEFAULT_SLEEP_CUSTOM },
  supportsCustomSleep: null,
  notice: null,
});

const SLEEP_CUSTOM_KEY = "anyun-sleep-custom-v1";
const SLEEP_PRESET_KEY = "anyun-sleep-preset-v1";
export function initSleep() {
  if (typeof window === "undefined") return;
  try {
    const value = window.localStorage.getItem(SLEEP_PRESET_KEY);
    if (isSleepMode(value)) sleep.preset = value;
  } catch {
    /* Storage is optional. */
  }
  try {
    sleep.custom = parseSleepCustom(
      window.localStorage.getItem(SLEEP_CUSTOM_KEY),
    );
  } catch {
    sleep.custom = { ...DEFAULT_SLEEP_CUSTOM };
  }
}
export function setSleepPreset(mode: SleepMode) {
  if (!isSleepMode(mode)) return;
  sleep.preset = mode;
  try {
    window.localStorage.setItem(SLEEP_PRESET_KEY, mode);
  } catch {
    /* SSR/storage denied */
  }
}
/** Missing capability means old shell (or bootstrap pending), never assume support. */
export function canStartCustomSleep() {
  return !usesNativeAudio() || sleep.supportsCustomSleep === true;
}
export function setSleepCustom(value: unknown) {
  const parameters = validateSleepCustom(value);
  if (!parameters) return false;
  sleep.custom = parameters;
  try {
    window.localStorage.setItem(
      SLEEP_CUSTOM_KEY,
      JSON.stringify({ version: SLEEP_CUSTOM_VERSION, parameters }),
    );
  } catch {
    /* Optional storage. */
  }
  return true;
}
export function resetSleepCustom() {
  setSleepCustom({ ...DEFAULT_SLEEP_CUSTOM });
}
function sleepAudio() {
  return (gAudio.__anyunSleepAudio ??= new SleepAudio(ensureAudio()));
}

/** Public for deterministic clock tests and foreground recovery. */
export function syncSleep(now = Date.now(), reschedule = true) {
  if (usesNativeAudio()) {
    if (sleep.until != null && sleep.started != null) {
      sleep.remaining = Math.max(0, Math.ceil((sleep.until - now) / 1000));
      sleep.progress = Math.max(
        0,
        Math.min(1, (now - sleep.started) / (sleep.until - sleep.started)),
      );
    }
    return;
  }
  if (sleep.until == null || sleep.started == null) return;
  sleep.progress = Math.max(
    0,
    Math.min(1, (now - sleep.started) / (sleep.until - sleep.started)),
  );
  sleep.remaining = Math.max(0, Math.ceil((sleep.until - now) / 1000));
  if (now >= sleep.until) {
    stopForSleep();
    return;
  }
  if (sleep.mode !== "off") {
    sleepAudio().tick(sleep.mode, sleep.progress, sleep.activeCustom);
    if (reschedule)
      sleepAudio().schedule(
        sleep.mode,
        sleep.started,
        sleep.until,
        now,
        sleep.activeCustom,
      );
  }
}
gAudio.__anyunSyncSleep = () => syncSleep();

let sleepTimer: ReturnType<typeof setInterval> | null = null;
let sleepRun = 0;

function clearSleepTimer() {
  if (sleepTimer) {
    clearInterval(sleepTimer);
    sleepTimer = null;
  }
}

/** Click handler calls prepare before yielding, preserving the audio user gesture. */
export function startSleep(minutes: number | null, afterTrack = false) {
  if (
    !afterTrack &&
    (minutes == null ||
      !Number.isFinite(minutes) ||
      minutes <= 0 ||
      minutes > 600)
  )
    return;
  if (!afterTrack && sleep.preset === "custom" && !canStartCustomSleep()) {
    sleep.notice =
      "当前 App 壳尚未确认支持自定义睡眠曲线，请更新原生 App；原有预设仍可使用。";
    return; // Preserve any existing timer; never silently substitute gentle.
  }
  cancelSleep();
  sleep.fired = false;
  sleep.notice = null;
  if (afterTrack) {
    sleep.afterTrack = true;
    syncNativeSleep();
    return;
  }
  sleep.mode = sleep.preset;
  sleep.activeCustom = sleepCustomSnapshot(sleep.custom);
  sleep.progress = 0;
  sleep.started = Date.now();
  sleep.plannedSeconds = Math.ceil(minutes! * 60);
  sleep.until = sleep.started + sleep.plannedSeconds * 1000;
  sleep.remaining = sleep.plannedSeconds;
  const run = sleepRun;
  if (!usesNativeAudio() && sleep.mode !== "off") {
    sleep.notice = "正在启用渐弱音频引擎…";
    void sleepAudio()
      .prepare()
      .then((notice) => {
        if (sleepRun !== run || sleep.until == null) return;
        sleep.notice = notice;
        syncSleep();
      });
  }
  syncNativeSleep();
  sleepTimer = setInterval(() => syncSleep(Date.now(), false), 100);
}

/**
 * 曲线手柄拖拽：只拉伸时间轴，保持 started / preset / mode 语义不变。
 * remainingSeconds 是「从现在起」的剩余秒数；重排 WebAudio 自动化并刷新 tick。
 */
export function adjustSleepEnd(remainingSeconds: number) {
  if (sleep.until == null || sleep.started == null) return;
  if (!Number.isFinite(remainingSeconds)) return;
  const seconds = Math.max(MIN_SLEEP_SECONDS, Math.round(remainingSeconds));
  const now = Date.now();
  sleep.fired = false;
  sleep.until = now + seconds * 1000;
  sleep.remaining = seconds;
  syncSleep(now, true);
  syncNativeSleep();
}

/** Seek the curve phase while preserving the selected total duration. */
export function seekSleepProgress(progress: number) {
  if (sleep.until == null || !Number.isFinite(progress)) return;
  const duration = sleep.plannedSeconds * 1000;
  if (!(duration > 0)) return;
  // 拖动最多只能到剩 1 分钟：手一滑不应该直接把整晚的音乐停掉。
  const t = Math.max(
    0,
    Math.min(sleepSeekLimit(sleep.plannedSeconds), progress),
  );
  const now = Date.now();
  sleep.started = now - t * duration;
  sleep.until = sleep.started + duration;
  syncSleep(now, true);
  syncNativeSleep();
}

/** 取消睡眠定时 */
export function cancelSleep() {
  ++sleepRun;
  clearSleepTimer();
  gAudio.__anyunSleepAudio?.restore();
  sleep.until = null;
  sleep.started = null;
  sleep.afterTrack = false;
  sleep.remaining = 0;
  sleep.plannedSeconds = 0;
  sleep.notice = null;
  syncNativeSleep();
}

function stopForSleep() {
  ++sleepRun;
  const a = getAudio();
  a.pause(); // Pause BEFORE restoring gain, so expiry never emits a loud fragment.
  clearSleepTimer();
  gAudio.__anyunSleepAudio?.restore(true);
  sleep.until = null;
  sleep.started = null;
  sleep.afterTrack = false;
  sleep.remaining = 0;
  sleep.plannedSeconds = 0;
  sleep.fired = true;
  setMediaPlaybackState("paused");
}

if (import.meta.hot)
  import.meta.hot.dispose(() => {
    nativeAudio?.dispose();
    if (!usesNativeAudio()) cancelSleep();
  });

/** 曲目自然结束时调用：睡眠定时（播完即停）优先于自动下一首 */
export function onTrackEnded() {
  if (sleep.until != null && Date.now() >= sleep.until) {
    stopForSleep();
    return;
  }
  if (sleep.afterTrack) {
    stopForSleep();
    return;
  }
  if (player.mode === "repeat-one" && player.track) {
    // 自然播完的单曲循环：回到开头重播（手动上/下一首不受影响）
    if (usesNativeAudio()) return; // 原生侧按 repeatOne 标志自行重播
    const a = getAudio();
    try {
      a.currentTime = 0;
    } catch {
      /* 少数 UA 在 ended 后拒绝写进度；play() 仍会从头开始 */
    }
    a.play().catch(() => {});
    return;
  }
  step(1);
}
