import { env } from "$env/dynamic/public";
import { base } from "$app/paths";
import type { SlotSync } from "@slot-sync/slotsyncjs";
import { isNativeApp } from "./backend.svelte";
import { assertQueueBudget } from "./queue-budget.js";
import {
  applySyncedProgress,
  applySyncedRate,
  applySyncedState,
  player,
  readLocalSessionUpdatedAt,
  setSessionSyncHook,
  type SessionSyncEventKind,
} from "./player.svelte.ts";
import {
  CloudSyncEngine,
  type CloudSyncStatus,
  type SlotSyncEventSource,
} from "./slotsync-engine";
import {
  refsToTracks,
  type LocalProgressState,
  type LocalQueueState,
  type ProgressPayload,
  type QueuePayload,
} from "./slotsync-model";

const PENDING_KEY = "anyun-slot-sync-pending-v1";
const DEVICE_KEY = "anyun-slot-sync-device-v1";
const DIRTY_KEY = "anyun-slot-sync-dirty-v1";

export const cloudSync = $state({
  configured: false,
  initialized: false,
  phase: "idle" as CloudSyncStatus["phase"],
  auth: "anonymous" as CloudSyncStatus["auth"],
  error: "",
  notice: "",
  lastSyncedAt: null as number | null,
  pending: false,
  hasRemoteQueue: false,
});

let client: SlotSync | null = null;
let engine: CloudSyncEngine | null = null;

/**
 * SDK 'expired' only means the access token is due for refresh while a refresh token is still
 * held (it treats the last 60s before expiry as expired); requests refresh transparently, so it
 * remains a logged-in session. Real expiry clears tokens → 'anonymous'.
 */
function authStatus(value: string): CloudSyncStatus["auth"] {
  return value === "anonymous" ? "anonymous" : "authenticated";
}

function isSignedIn(client: SlotSync): boolean {
  return client.auth.status !== "anonymous";
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const value = error as { message?: unknown; status?: unknown };
    const message =
      typeof value.message === "string" && value.message
        ? value.message
        : fallback;
    return typeof value.status === "number" && value.status > 0
      ? message + " (HTTP " + value.status + ")"
      : message;
  }
  return fallback;
}

function deviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const created =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : "device-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    window.localStorage.setItem(DEVICE_KEY, created);
    return created;
  } catch {
    return "device-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  }
}

function loadDirty(): { queue: boolean; progress: boolean } {
  try {
    const raw = window.localStorage.getItem(DIRTY_KEY);
    if (!raw) return { queue: false, progress: false };
    const parsed = JSON.parse(raw) as { queue?: unknown; progress?: unknown };
    return {
      queue: parsed?.queue === true,
      progress: parsed?.progress === true,
    };
  } catch {
    return { queue: false, progress: false };
  }
}

function saveDirty(dirty: { queue: boolean; progress: boolean }): void {
  try {
    if (!dirty.queue && !dirty.progress)
      window.localStorage.removeItem(DIRTY_KEY);
    else window.localStorage.setItem(DIRTY_KEY, JSON.stringify(dirty));
  } catch {
    /* optional */
  }
}

function readLocalQueue(): LocalQueueState {
  return {
    playlist: player.playlist,
    pos: player.pos,
    mode: player.mode,
    skipSame: player.shuffleSkipSameTitle,
    dedup: player.dedupByName,
    rate: player.playbackRate,
    history: [...player.history],
    redo: [...player.shuffleRedo],
    played: [...player.playedTitles],
  };
}

function readLocalProgress(): LocalProgressState {
  const track = player.track;
  if (!track) return { id: null, t: 0, playing: false };
  const t =
    Number.isFinite(player.progress) && player.progress > 0
      ? player.progress
      : 0;
  return { id: track.audio.id, t, playing: player.playing === true };
}

function applyQueue(
  payload: QueuePayload,
  progress: ProgressPayload | null,
): void {
  const tracks = refsToTracks(payload.queue);
  assertQueueBudget([], tracks, { replace: true });
  applySyncedState({
    queue: tracks,
    cur: payload.cur,
    t: progress?.t ?? 0,
    playing: progress?.playing === true,
    mode: payload.mode,
    skipSame: payload.skipSame,
    dedup: payload.dedup,
    rate: payload.rate,
    history: payload.history,
    redo: payload.redo,
    played: payload.played,
    updatedAt: payload.updatedAt,
  });
}

function syncStatus(status: Readonly<CloudSyncStatus>): void {
  cloudSync.phase = status.phase;
  cloudSync.auth = status.auth;
  cloudSync.error = status.error;
  cloudSync.notice = status.notice;
  cloudSync.lastSyncedAt = status.lastSyncedAt;
  cloudSync.pending = status.pending;
  cloudSync.hasRemoteQueue = status.hasRemoteQueue;
}

function redirectUri(): string {
  const path = base ? (base.endsWith("/") ? base : base + "/") : "/";
  return window.location.origin + path;
}

/** Start the optional SlotSync integration. Called once from Player's onMount. */
export async function initCloudSync(): Promise<void> {
  if (cloudSync.initialized || typeof window === "undefined") return;
  if (isNativeApp()) return;
  cloudSync.initialized = true;

  const gatewayUrl = (env?.PUBLIC_SLOTSYNC_GATEWAY_URL ?? "").trim();
  if (!gatewayUrl) return;
  const cid = (env?.PUBLIC_SLOTSYNC_CID ?? "").trim() || "anyun-diary";

  try {
    const sdk = await import("@slot-sync/slotsyncjs");
    client = sdk.createSlotSync({
      gatewayUrl,
      cid,
      redirectUri: redirectUri(),
    });
  } catch (error) {
    cloudSync.configured = true;
    cloudSync.auth = "anonymous";
    cloudSync.error = errorMessage(error, "同步组件加载失败");
    return;
  }

  cloudSync.configured = true;
  cloudSync.auth = authStatus(client.auth.status);

  engine = new CloudSyncEngine({
    client: client as unknown as SlotSyncEventSource,
    deviceId: deviceId(),
    getQueue: readLocalQueue,
    getProgress: readLocalProgress,
    getLocalUpdatedAt: readLocalSessionUpdatedAt,
    applyQueue,
    applyProgress: (progress) => {
      applySyncedProgress(
        progress.id,
        progress.t,
        progress.updatedAt,
        progress.playing,
      );
    },
    applyRate: (rate, updatedAt) => {
      applySyncedRate(rate, updatedAt);
    },
    loadDirty,
    saveDirty,
    onChange: syncStatus,
  });
  setSessionSyncHook((kind: SessionSyncEventKind) =>
    engine?.handleLocalEvent(kind),
  );

  let pending = false;
  try {
    pending = window.sessionStorage.getItem(PENDING_KEY) === "1";
  } catch {
    /* optional */
  }

  if (pending) {
    try {
      // On the OAuth callback the SDK constructor is already exchanging the code;
      // login() awaits that callback instead of starting another redirect.
      await client.auth.login();
      cloudSync.error = "";
      cloudSync.notice = "同步已开启";
    } catch (error) {
      cloudSync.error = errorMessage(error, "同步登录回调失败");
    }
    try {
      window.sessionStorage.removeItem(PENDING_KEY);
    } catch {
      /* optional */
    }
    cloudSync.auth = authStatus(client.auth.status);
  }

  if (isSignedIn(client)) {
    await engine.start();
    syncStatus(engine.getStatus());
  }
}

export function isCloudSyncBusy(): boolean {
  return cloudSync.phase === "loading" || cloudSync.phase === "syncing";
}

/** Start OAuth PKCE login. Redirects the page; returns only on refresh/success. */
export async function cloudLogin(): Promise<void> {
  if (!client || !engine) return;
  try {
    window.sessionStorage.setItem(PENDING_KEY, "1");
  } catch {
    /* optional */
  }
  cloudSync.error = "";
  try {
    await client.auth.login();
    try {
      window.sessionStorage.removeItem(PENDING_KEY);
    } catch {
      /* optional */
    }
    cloudSync.auth = authStatus(client.auth.status);
    if (isSignedIn(client) && !engine.isStarted()) {
      await engine.start();
      syncStatus(engine.getStatus());
    }
  } catch (error) {
    try {
      window.sessionStorage.removeItem(PENDING_KEY);
    } catch {
      /* optional */
    }
    cloudSync.error = errorMessage(error, "登录同步失败");
  }
}

export async function cloudLogout(): Promise<void> {
  if (!client || !engine) return;
  engine.stop();
  try {
    await client.auth.logout();
  } catch {
    /* local token already cleared by SDK */
  }
  cloudSync.auth = authStatus(client.auth.status);
  cloudSync.phase = "idle";
  cloudSync.error = "";
  cloudSync.notice = "已退出同步，本地播放状态保留";
  cloudSync.pending = false;
  cloudSync.hasRemoteQueue = false;
}

export async function cloudPushNow(): Promise<void> {
  if (!engine) return;
  await engine.pushNow();
  syncStatus(engine.getStatus());
}

export async function cloudRestoreNow(): Promise<void> {
  if (!engine) return;
  await engine.restoreNow();
  syncStatus(engine.getStatus());
}
