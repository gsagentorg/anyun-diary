import type { PlaybackAudio, Track } from "./types";
import { isPlayMode, type PlayMode } from "./play-mode";

export const QUEUE_SLOT = "queue";
export const PROGRESS_SLOT = "progress";
export const SYNC_STATE_VERSION = 1;
export const MAX_QUEUE_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_PROGRESS_PAYLOAD_BYTES = 4096;
const MAX_QUEUE_TRACKS = 20000;

/** Stable catalog fields only: lyrics and volatile queue-entry ids stay local. */
export interface SyncTrackRef {
  id: string;
  file: string;
  opus: string;
  title: string;
  startAt: number;
  duration: number | null;
  monthId: string;
  kind?: "audio" | "video";
}

export interface QueuePayload {
  v: 1;
  updatedAt: number;
  writer: string;
  queue: SyncTrackRef[];
  cur: number;
  mode: PlayMode;
  skipSame: boolean;
  dedup: boolean;
  rate: number;
  history: number[];
  redo: number[];
  played: string[];
}

export interface ProgressPayload {
  v: 1;
  updatedAt: number;
  writer: string;
  queueUpdatedAt: number;
  id: string | null;
  t: number;
  playing: boolean;
}

export interface LocalQueueState {
  playlist: Track[];
  pos: number;
  mode: PlayMode;
  skipSame: boolean;
  dedup: boolean;
  rate: number;
  history: number[];
  redo: number[];
  played: string[];
}

export interface LocalProgressState {
  id: string | null;
  t: number;
  playing: boolean;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Null means the track cannot be represented by a stable cross-device reference. */
export function trackToRef(
  audio: PlaybackAudio | null | undefined,
): SyncTrackRef | null {
  if (!audio || typeof audio.id !== "string" || !audio.id) return null;
  if (typeof audio.opus !== "string" || !audio.opus) return null;
  if (typeof audio.monthId !== "string" || !audio.monthId) return null;
  if (!isFiniteNumber(audio.startAt)) return null;
  const ref: SyncTrackRef = {
    id: audio.id,
    file:
      typeof audio.file === "string" && audio.file ? audio.file : audio.opus,
    opus: audio.opus,
    title: typeof audio.title === "string" ? audio.title : "",
    startAt: audio.startAt,
    duration: isFiniteNumber(audio.duration) ? audio.duration : null,
    monthId: audio.monthId,
  };
  if (audio.kind === "video") ref.kind = "video";
  return ref;
}

let entrySequence = 0;
function nextQueueEntryId(): string {
  entrySequence += 1;
  return (
    "sync-" +
    Date.now() +
    "-" +
    entrySequence +
    "-" +
    Math.random().toString(36).slice(2)
  );
}

export function refToTrack(ref: SyncTrackRef): Track {
  const audio: PlaybackAudio = {
    id: ref.id,
    file: ref.file,
    opus: ref.opus,
    title: ref.title,
    startAt: ref.startAt,
    duration: ref.duration,
    lyrics: [],
    monthId: ref.monthId,
  };
  if (ref.kind === "video") audio.kind = "video";
  return { queueEntryId: nextQueueEntryId(), audio };
}

export function refsToTracks(queue: SyncTrackRef[]): Track[] {
  return queue.map(refToTrack);
}

function normalizeIndices(value: unknown, length: number): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is number =>
      Number.isInteger(item) && item >= 0 && item < length,
  );
}

export function buildQueuePayload(
  state: LocalQueueState,
  writer: string,
  updatedAt: number,
): QueuePayload {
  const queue: SyncTrackRef[] = [];
  for (const track of state.playlist) {
    const ref = trackToRef(track.audio);
    if (!ref)
      throw new Error("队列中存在无法同步的曲目（缺少稳定的 catalog 引用）");
    queue.push(ref);
  }
  if (queue.length > MAX_QUEUE_TRACKS) throw new Error("队列过长，无法同步");
  const cur =
    Number.isInteger(state.pos) && state.pos >= 0 && state.pos < queue.length
      ? state.pos
      : -1;
  const rate = isFiniteNumber(state.rate) && state.rate > 0 ? state.rate : 1;
  return {
    v: SYNC_STATE_VERSION,
    updatedAt,
    writer,
    queue,
    cur,
    mode: isPlayMode(state.mode) ? state.mode : "sequential",
    skipSame: state.skipSame !== false,
    dedup: state.dedup !== false,
    rate,
    history: normalizeIndices(state.history, queue.length),
    redo: normalizeIndices(state.redo, queue.length),
    played: Array.isArray(state.played)
      ? state.played.filter((item): item is string => typeof item === "string")
      : [],
  };
}

function parseRef(raw: unknown): SyncTrackRef | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.file !== "string" || !value.file) return null;
  if (typeof value.opus !== "string" || !value.opus) return null;
  if (typeof value.title !== "string") return null;
  if (!isFiniteNumber(value.startAt)) return null;
  if (typeof value.monthId !== "string" || !value.monthId) return null;
  if (value.duration !== null && !isFiniteNumber(value.duration)) return null;
  if (
    value.kind !== undefined &&
    value.kind !== "audio" &&
    value.kind !== "video"
  )
    return null;
  const ref: SyncTrackRef = {
    id: value.id,
    file: value.file,
    opus: value.opus,
    title: value.title,
    startAt: value.startAt,
    duration: value.duration === null ? null : value.duration,
    monthId: value.monthId,
  };
  if (value.kind === "video") ref.kind = "video";
  return ref;
}

function decodeJson(
  bytes: Uint8Array | null | undefined,
  maxBytes: number,
): unknown {
  if (!bytes) return null;
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** Returns null for absent, malformed, oversized, or future-version payloads. */
export function parseQueuePayload(
  bytes: Uint8Array | null | undefined,
): QueuePayload | null {
  const raw = decodeJson(bytes, MAX_QUEUE_PAYLOAD_BYTES);
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.v !== SYNC_STATE_VERSION) return null;
  if (!isFiniteNumber(value.updatedAt) || value.updatedAt <= 0) return null;
  if (!Array.isArray(value.queue) || value.queue.length > MAX_QUEUE_TRACKS)
    return null;
  const queue: SyncTrackRef[] = [];
  for (const item of value.queue) {
    const ref = parseRef(item);
    if (!ref) return null;
    queue.push(ref);
  }
  if (!Number.isInteger(value.cur)) return null;
  const cur = value.cur as number;
  if (queue.length === 0) {
    if (cur !== -1) return null;
  } else if (cur < -1 || cur >= queue.length) {
    return null;
  }
  const mode = isPlayMode(value.mode) ? value.mode : "sequential";
  const rate = isFiniteNumber(value.rate) && value.rate > 0 ? value.rate : 1;
  return {
    v: SYNC_STATE_VERSION,
    updatedAt: value.updatedAt,
    writer: typeof value.writer === "string" ? value.writer : "",
    queue,
    cur,
    mode,
    skipSame: value.skipSame !== false,
    dedup: value.dedup !== false,
    rate,
    history: normalizeIndices(value.history, queue.length),
    redo: normalizeIndices(value.redo, queue.length),
    played: Array.isArray(value.played)
      ? value.played.filter((item): item is string => typeof item === "string")
      : [],
  };
}

export function buildProgressPayload(
  local: LocalProgressState,
  queueUpdatedAt: number,
  writer: string,
  updatedAt: number,
): ProgressPayload {
  return {
    v: SYNC_STATE_VERSION,
    updatedAt,
    writer,
    queueUpdatedAt:
      isFiniteNumber(queueUpdatedAt) && queueUpdatedAt > 0 ? queueUpdatedAt : 0,
    id: typeof local.id === "string" && local.id ? local.id : null,
    t: isFiniteNumber(local.t) && local.t > 0 ? local.t : 0,
    playing: local.playing === true,
  };
}

export function parseProgressPayload(
  bytes: Uint8Array | null | undefined,
): ProgressPayload | null {
  const raw = decodeJson(bytes, MAX_PROGRESS_PAYLOAD_BYTES);
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.v !== SYNC_STATE_VERSION) return null;
  if (!isFiniteNumber(value.updatedAt) || value.updatedAt <= 0) return null;
  if (!isFiniteNumber(value.queueUpdatedAt) || value.queueUpdatedAt < 0)
    return null;
  if (value.id !== null && (typeof value.id !== "string" || !value.id))
    return null;
  if (!isFiniteNumber(value.t) || value.t < 0) return null;
  if (typeof value.playing !== "boolean") return null;
  return {
    v: SYNC_STATE_VERSION,
    updatedAt: value.updatedAt,
    writer: typeof value.writer === "string" ? value.writer : "",
    queueUpdatedAt: value.queueUpdatedAt,
    id: value.id,
    t: value.t,
    playing: value.playing,
  };
}

export function encodePayload(payload: QueuePayload | ProgressPayload): string {
  return JSON.stringify(payload);
}
