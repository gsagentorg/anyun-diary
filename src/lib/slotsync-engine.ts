import { ConvergedError } from "@slot-sync/slotsyncjs";
import {
  PROGRESS_SLOT,
  QUEUE_SLOT,
  buildProgressPayload,
  buildQueuePayload,
  encodePayload,
  mergeProgressPayload,
  mergeQueuePayload,
  parseProgressPayload,
  parseQueuePayload,
  progressTargetsSameQueue,
  queueContentEquals,
  queueShapeEquals,
  type LocalProgressState,
  type LocalQueueState,
  type ProgressPayload,
  type QueuePayload,
} from "./slotsync-model";

export type CloudSyncPhase = "idle" | "loading" | "ready" | "syncing" | "error";
export type CloudSyncAuth = "anonymous" | "expired" | "authenticated";
export type LocalSyncEventKind =
  "queue" | "progress" | "progress-now" | "flush";

export interface CloudSyncStatus {
  phase: CloudSyncPhase;
  auth: CloudSyncAuth;
  error: string;
  notice: string;
  lastSyncedAt: number | null;
  pending: boolean;
  hasRemoteQueue: boolean;
}

export interface SlotSyncEventSource {
  auth: {
    readonly status: string;
    login(): Promise<void>;
    logout(): Promise<void>;
  };
  get(sid: string): Promise<Uint8Array | null>;
  put(sid: string, value: string | Uint8Array): Promise<void>;
  /** Optimistic read-modify-write added in slotsyncjs 0.1.0-alpha.0; absent in older clients. */
  putConditional?(
    sid: string,
    merge: (
      old: string | Uint8Array | null,
      attempts: number,
    ) => string | Uint8Array | Promise<string | Uint8Array>,
  ): Promise<void>;
  subscribe(
    sid: string,
    listener: (value: Uint8Array | null) => void,
  ): () => void;
  on(event: string, listener: (payload?: unknown) => void): () => void;
}

export interface CloudSyncEngineOptions {
  client: SlotSyncEventSource;
  deviceId: string;
  now?: () => number;
  getQueue: () => LocalQueueState;
  getProgress: () => LocalProgressState;
  getLocalUpdatedAt?: () => number;
  applyQueue: (payload: QueuePayload, progress: ProgressPayload | null) => void;
  applyProgress: (payload: ProgressPayload) => void;
  /** Apply only the remote playback rate (rate-only queue change while active). */
  applyRate?: (rate: number, updatedAt: number) => void;
  loadDirty?: () => { queue: boolean; progress: boolean };
  saveDirty?: (dirty: { queue: boolean; progress: boolean }) => void;
  onChange?: (status: Readonly<CloudSyncStatus>) => void;
  /** Tests disable timers and call flushNow()/tick() explicitly. */
  autoFlush?: boolean;
  debounceMs?: number;
  heartbeatMs?: number;
  writerWindowMs?: number;
  progressDebounceMs?: number;
}

const DEFAULT_DEBOUNCE_MS = 500;
const DEFAULT_PROGRESS_DEBOUNCE_MS = 150;
// 被动端按本机时钟外推进度，心跳只做漂移校正/丢包兑底，不必频繁写。
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_WRITER_WINDOW_MS = 60_000;

function errorText(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const value = error as {
      message?: unknown;
      status?: unknown;
      code?: unknown;
    };
    const message =
      typeof value.message === "string" && value.message
        ? value.message
        : fallback;
    if (typeof value.status === "number" && value.status > 0)
      return message + " (HTTP " + value.status + ")";
    return message;
  }
  return fallback;
}

function isRateLimitedOrQuota(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 413 || status === 429 || status === 507;
}

export class CloudSyncEngine {
  private readonly options: CloudSyncEngineOptions;
  private readonly now: () => number;
  private started = false;
  private starting = false;
  private applying = false;
  private unsubscribers: Array<() => void> = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private queueDirty = false;
  private progressDirty = false;
  private queueRevision = 0;
  private progressRevision = 0;
  private lastActivityAt = 0;
  private lastProgressSentAt = 0;
  /** Last time a heartbeat/checkpoint was attempted (write OR converge); throttles retries. */
  private lastHeartbeatAt = 0;
  private lastQueueUpdatedAt = 0;
  private remoteQueue: QueuePayload | null = null;
  private remoteProgress: ProgressPayload | null = null;
  private lastAppliedRemoteQueueUpdatedAt = 0;
  private lastAppliedRemoteProgressUpdatedAt = 0;
  /** Remote payload that won a conditional-write conflict; applied after the write settles. */
  private convergedQueue: QueuePayload | null = null;
  private convergedProgress: ProgressPayload | null = null;
  private status: CloudSyncStatus = {
    phase: "idle",
    auth: "anonymous",
    error: "",
    notice: "",
    lastSyncedAt: null,
    pending: false,
    hasRemoteQueue: false,
  };

  constructor(options: CloudSyncEngineOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    const dirty = options.loadDirty?.();
    if (dirty) {
      this.queueDirty = dirty.queue === true;
      this.progressDirty = dirty.progress === true;
    }
  }

  getStatus(): Readonly<CloudSyncStatus> {
    return this.status;
  }

  isStarted(): boolean {
    return this.started;
  }

  private authStatus(): CloudSyncAuth {
    const raw = this.options.client.auth.status;
    // The SDK reports 'expired' whenever an access token is due for refresh while a refresh
    // token exists (it treats the last 60s before expiry as expired). Requests refresh
    // transparently, so 'expired' must stay syncable — gating writes on 'authenticated' here
    // would stop every request (and therefore the refresh) once the token nears expiry.
    // Real expiry arrives as the SDK's auth-expired event, which clears tokens → 'anonymous'.
    return raw === "anonymous" ? "anonymous" : "authenticated";
  }

  private emit(patch: Partial<CloudSyncStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
      auth: this.authStatus(),
      pending: this.queueDirty || this.progressDirty,
      hasRemoteQueue: this.remoteQueue !== null,
    };
    this.options.onChange?.(this.status);
  }

  private setError(message: string, notice = ""): void {
    this.emit({ phase: "error", error: message, notice });
  }

  private clearError(): void {
    if (this.status.error || this.status.notice)
      this.emit({ error: "", notice: "" });
  }

  private persistDirty(): void {
    this.options.saveDirty?.({
      queue: this.queueDirty,
      progress: this.progressDirty,
    });
    this.emit({});
  }

  private isLocallyPlaying(): boolean {
    try {
      return this.options.getProgress().playing === true;
    } catch {
      return false;
    }
  }

  private isWriterActive(now = this.now()): boolean {
    if (this.isLocallyPlaying()) return true;
    return (
      this.lastActivityAt > 0 &&
      now - this.lastActivityAt <
        (this.options.writerWindowMs ?? DEFAULT_WRITER_WINDOW_MS)
    );
  }

  /**
   * Inbound guard: keep local state only while actually playing or with unsynced local edits.
   * The interaction window must NOT block inbound updates — a device that just paused stays
   * "active" for 60s but is no longer the writer, so it must still follow the other device.
   */
  private shouldKeepLocalState(): boolean {
    return this.isLocallyPlaying() || this.queueDirty || this.progressDirty;
  }

  private attachEvents(): void {
    const listen = (event: string, handler: (payload?: unknown) => void) => {
      try {
        const off = this.options.client.on(event, handler);
        if (typeof off === "function") this.unsubscribers.push(off);
      } catch {
        // Older clients may not expose a particular event; ignore.
      }
    };
    listen("online", () => {
      if (!this.started || this.authStatus() !== "authenticated") return;
      if (this.isWriterActive() && (this.queueDirty || this.progressDirty)) {
        this.scheduleFlush(0);
      }
      this.clearError();
    });
    listen("offline", () => {
      if (this.started) this.emit({ notice: "当前离线，稍后会自动重试同步" });
    });
    listen("auth-expired", () => {
      if (this.started) {
        this.teardownSubscriptions();
        this.stopTimers();
        this.started = false;
        this.starting = false;
        this.emit({
          phase: "idle",
          auth: this.authStatus(),
          error: "登录已过期，请重新登录以继续同步",
        });
      }
    });
    listen("cid-deleted", () => {
      if (this.started)
        this.emit({
          error: "云端同步空间已被删除，请重新登录授权",
          notice: "",
        });
    });
    listen("scope-denied", () => {
      if (this.started)
        this.emit({ error: "当前登录未获得同步权限，请重新授权", notice: "" });
    });
  }

  private teardownSubscriptions(): void {
    for (const off of this.unsubscribers.splice(0)) {
      try {
        off();
      } catch {
        // Ignore cleanup failures.
      }
    }
  }

  private subscribe(): void {
    this.unsubscribers.push(
      this.options.client.subscribe(QUEUE_SLOT, (bytes) =>
        this.handleRemoteQueue(bytes),
      ),
    );
    this.unsubscribers.push(
      this.options.client.subscribe(PROGRESS_SLOT, (bytes) =>
        this.handleRemoteProgress(bytes),
      ),
    );
  }

  /** Begin reading cloud state, then follow both slots. Safe to call again after login. */
  async start(): Promise<void> {
    if (this.started || this.authStatus() !== "authenticated") return;
    this.started = true;
    this.starting = true;
    this.lastAppliedRemoteQueueUpdatedAt = 0;
    this.remoteQueue = null;
    this.remoteProgress = null;
    this.emit({ phase: "loading", error: "", notice: "" });
    this.attachEvents();
    // Subscribe before reading so a background refresh can never update the SDK
    // cache silently between get() and subscribing (stale-while-revalidate race).
    this.subscribe();

    let queueBytes: Uint8Array | null = null;
    let progressBytes: Uint8Array | null = null;
    try {
      [queueBytes, progressBytes] = await Promise.all([
        this.options.client.get(QUEUE_SLOT),
        this.options.client.get(PROGRESS_SLOT),
      ]);
    } catch (error) {
      this.setError(errorText(error, "读取云端状态失败"));
    }

    if (!this.started) {
      this.starting = false;
      return;
    }

    // A subscription callback may already have delivered a fresher value while the
    // cache read was in flight; prefer it over the possibly stale cached bytes.
    const deliveredQueue = this.remoteQueue;
    const deliveredProgress = this.remoteProgress;
    const remoteQueue = deliveredQueue ?? parseQueuePayload(queueBytes);
    const remoteProgress =
      deliveredProgress ?? parseProgressPayload(progressBytes);
    if (!deliveredQueue && queueBytes && !remoteQueue)
      this.emit({ notice: "云端队列状态无法解析，已忽略" });
    if (!deliveredProgress && progressBytes && !remoteProgress)
      this.emit({ notice: "云端进度状态无法解析，已忽略" });
    this.remoteQueue = remoteQueue;
    this.remoteProgress = remoteProgress;
    this.starting = false;

    if (remoteQueue) {
      this.lastQueueUpdatedAt = remoteQueue.updatedAt;
      const local = this.options.getQueue();
      const localUpdatedAt = this.options.getLocalUpdatedAt?.() ?? 0;
      const localDirty = this.queueDirty || this.progressDirty;
      // Re-upload a queue only when it actually differs from the cloud copy. Local snapshot
      // timestamps are just wall-clock saves; they must not bump the queue version, otherwise
      // the other device's `queueUpdatedAt` drifts and every progress write converges forever.
      const localPayload =
        local.playlist.length > 0
          ? buildQueuePayload(
              local,
              this.options.deviceId,
              remoteQueue.updatedAt,
            )
          : null;
      const sameQueue =
        localPayload !== null && queueContentEquals(localPayload, remoteQueue);
      const localWins =
        (localDirty && !sameQueue) ||
        (!sameQueue && localUpdatedAt > remoteQueue.updatedAt);
      if (localWins) {
        this.lastActivityAt = this.now();
        this.queueDirty = true;
        this.progressDirty = true;
        this.persistDirty();
        await this.flushNow({ force: true });
      } else {
        // Same queue locally: adopt the remote version id so progress writes target it.
        this.applyRemoteQueue(remoteQueue, this.progressForQueue(remoteQueue));
        if (this.queueDirty || this.progressDirty) {
          this.queueDirty = false;
          this.progressDirty = false;
          this.persistDirty();
        }
      }
    } else if (this.options.getQueue().playlist.length > 0) {
      // First device with local state and an empty cloud namespace: upload it.
      this.lastActivityAt = this.now();
      this.queueDirty = true;
      this.progressDirty = true;
      this.persistDirty();
      await this.flushNow({ force: true });
    }

    if (!this.started) return;
    this.startTimers();
    this.emit({ phase: "ready" });
  }

  private startTimers(): void {
    if (this.options.autoFlush === false) return;
    if (this.heartbeatTimer === null) {
      this.heartbeatTimer = setInterval(() => this.tick(), 1000);
    }
  }

  private stopTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.starting = false;
    this.stopTimers();
    this.teardownSubscriptions();
    this.remoteQueue = null;
    this.remoteProgress = null;
    this.emit({ phase: "idle" });
  }

  private progressForQueue(queue: QueuePayload): ProgressPayload | null {
    const progress = this.remoteProgress;
    if (!progress) return null;
    if (progress.queueUpdatedAt !== queue.updatedAt) return null;
    const currentId =
      queue.cur >= 0 ? (queue.queue[queue.cur]?.id ?? null) : null;
    if (progress.id !== currentId) return null;
    return progress;
  }

  private applyRemoteQueue(
    queue: QueuePayload,
    progress: ProgressPayload | null,
  ): void {
    this.applying = true;
    try {
      // Re-applying the same cloud revision is not a sync: keep the displayed time stable.
      const unchanged =
        queue.updatedAt === this.lastAppliedRemoteQueueUpdatedAt &&
        progress === null;
      this.options.applyQueue(queue, progress);
      this.lastAppliedRemoteQueueUpdatedAt = queue.updatedAt;
      this.lastQueueUpdatedAt = queue.updatedAt;
      this.lastActivityAt = 0;
      this.queueDirty = false;
      this.progressDirty = false;
      this.persistDirty();
      this.clearError();
      if (!unchanged) this.emit({ lastSyncedAt: this.now() });
    } catch (error) {
      this.setError(errorText(error, "应用云端状态失败"));
    } finally {
      this.applying = false;
    }
  }

  /** Adopt only the remote playback rate (rate-only queue change while this device is active). */
  private adoptRemoteRate(queue: QueuePayload): void {
    if (queue.rate === this.options.getQueue().rate) return;
    try {
      this.options.applyRate?.(queue.rate, queue.updatedAt);
    } catch (error) {
      this.setError(errorText(error, "应用云端播放倍速失败"));
    }
  }

  private applyRemoteProgress(progress: ProgressPayload): void {
    // Duplicate delivery of the revision we already applied must not bump the timestamp.
    if (progress.updatedAt === this.lastAppliedRemoteProgressUpdatedAt) return;
    this.applying = true;
    try {
      this.options.applyProgress(progress);
      this.lastAppliedRemoteProgressUpdatedAt = progress.updatedAt;
      this.lastActivityAt = 0;
      this.clearError();
      this.emit({ lastSyncedAt: this.now() });
    } catch (error) {
      this.setError(errorText(error, "应用云端播放进度失败"));
    } finally {
      this.applying = false;
    }
  }

  private handleRemoteQueue(bytes: Uint8Array | null): void {
    if (!this.started) return;
    const payload = parseQueuePayload(bytes);
    if (!payload) {
      if (bytes) this.emit({ notice: "云端队列状态无法解析" });
      return;
    }
    this.remoteQueue = payload;
    if (this.starting) return;
    if (payload.writer === this.options.deviceId) {
      this.lastQueueUpdatedAt = Math.max(
        this.lastQueueUpdatedAt,
        payload.updatedAt,
      );
      this.lastAppliedRemoteQueueUpdatedAt = Math.max(
        this.lastAppliedRemoteQueueUpdatedAt,
        payload.updatedAt,
      );
      return;
    }
    // A write in flight or queued local change means our queue is the intended one.
    if (this.shouldKeepLocalState()) {
      // But if the cloud queue holds the same content (e.g. another device re-saved the same
      // queue), adopt its version id silently so progress writes keep matching it.
      const local = this.options.getQueue();
      const localPayload =
        local.playlist.length > 0
          ? buildQueuePayload(local, this.options.deviceId, payload.updatedAt)
          : null;
      if (
        localPayload &&
        queueContentEquals(localPayload, payload) &&
        !this.queueDirty
      ) {
        this.lastQueueUpdatedAt = Math.max(
          this.lastQueueUpdatedAt,
          payload.updatedAt,
        );
        this.lastAppliedRemoteQueueUpdatedAt = Math.max(
          this.lastAppliedRemoteQueueUpdatedAt,
          payload.updatedAt,
        );
        this.remoteQueue = payload;
        return;
      }
      if (
        localPayload &&
        queueShapeEquals(localPayload, payload) &&
        !this.queueDirty
      ) {
        // Only the playback rate differs (e.g. the follower changed speed while this
        // device is playing): adopt the rate and the remote revision silently so
        // progress writes keep matching the cloud queue version.
        this.adoptRemoteRate(payload);
        this.lastQueueUpdatedAt = Math.max(
          this.lastQueueUpdatedAt,
          payload.updatedAt,
        );
        this.lastAppliedRemoteQueueUpdatedAt = Math.max(
          this.lastAppliedRemoteQueueUpdatedAt,
          payload.updatedAt,
        );
        this.remoteQueue = payload;
        return;
      }
      this.emit({ notice: "其他设备已更新播放状态，可点「从云端恢复」应用" });
      return;
    }
    if (payload.updatedAt === this.lastAppliedRemoteQueueUpdatedAt) return;
    const p = this.progressForQueue(payload);
    this.applyRemoteQueue(payload, p);
  }

  private handleRemoteProgress(bytes: Uint8Array | null): void {
    if (!this.started) return;
    const payload = parseProgressPayload(bytes);
    if (!payload) {
      if (bytes) this.emit({ notice: "云端播放进度无法解析" });
      return;
    }
    this.remoteProgress = payload;
    if (this.starting) return;
    if (payload.writer === this.options.deviceId) return;
    if (this.shouldKeepLocalState()) return;
    const queue = this.remoteQueue;
    if (!queue || payload.queueUpdatedAt !== queue.updatedAt) return;
    const local = this.options.getQueue();
    const currentId =
      local.pos >= 0 ? (local.playlist[local.pos]?.audio.id ?? null) : null;
    if (payload.id !== currentId) return;
    this.applyRemoteProgress(payload);
  }

  /** Called from player hooks. Mirrors local mutations into the cloud state. */
  handleLocalEvent(kind: LocalSyncEventKind): void {
    if (
      !this.started ||
      this.applying ||
      this.authStatus() !== "authenticated"
    ) {
      return;
    }
    if (kind === "flush") {
      // Flushing must not make a read-only device look like an active writer.
      void this.flushNow({ force: false });
      return;
    }
    const now = this.now();
    if (kind === "queue") {
      this.lastActivityAt = now;
      this.queueDirty = true;
      this.queueRevision += 1;
      this.progressDirty = true;
      this.progressRevision += 1;
      this.persistDirty();
      this.scheduleFlush(this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
      return;
    }
    if (kind === "progress-now") {
      this.lastActivityAt = now;
      this.progressDirty = true;
      this.progressRevision += 1;
      this.persistDirty();
      this.scheduleFlush(
        this.options.progressDebounceMs ?? DEFAULT_PROGRESS_DEBOUNCE_MS,
      );
      return;
    }
    // Throttled checkpoint from timeupdate: only an actually playing device counts as writer.
    if (!this.isWriterActive(now)) return;
    const heartbeat = this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    if (
      now - Math.max(this.lastHeartbeatAt, this.lastProgressSentAt) <
      heartbeat
    )
      return;
    this.lastHeartbeatAt = now;
    this.lastActivityAt = now;
    this.progressDirty = true;
    this.progressRevision += 1;
    this.persistDirty();
    this.scheduleFlush(0);
  }

  /** 1s timer entry point: emits a heartbeat while this device is actually playing. */
  tick(): void {
    if (!this.started || this.applying || this.authStatus() !== "authenticated")
      return;
    if (!this.isWriterActive()) return;
    if (!this.isLocallyPlaying()) return;
    const heartbeat = this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const now = this.now();
    if (
      now - Math.max(this.lastHeartbeatAt, this.lastProgressSentAt) <
      heartbeat
    )
      return;
    this.lastHeartbeatAt = now;
    this.lastActivityAt = now;
    this.progressDirty = true;
    this.progressRevision += 1;
    this.persistDirty();
    this.scheduleFlush(0);
  }

  private scheduleFlush(delayMs: number): void {
    if (!this.started || this.options.autoFlush === false) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(
      () => {
        this.debounceTimer = null;
        void this.flushNow({ force: false });
      },
      Math.max(0, delayMs),
    );
  }

  private async doFlush(force: boolean): Promise<void> {
    if (!this.started || this.authStatus() !== "authenticated") return;
    const now = this.now();
    if (!force && !this.isWriterActive(now)) return;
    try {
      this.emit({ phase: "syncing", error: "" });
      let queueUpdatedAt = this.lastQueueUpdatedAt;
      const localQueue = this.options.getQueue();
      const queueChanged = this.queueDirty || force;
      const needInitialQueue =
        this.lastQueueUpdatedAt === 0 && localQueue.playlist.length > 0;
      let wroteQueue = false;
      let wroteProgress = false;
      this.convergedQueue = null;
      this.convergedProgress = null;
      if (
        queueChanged ||
        needInitialQueue ||
        (this.progressDirty &&
          this.lastQueueUpdatedAt === 0 &&
          localQueue.playlist.length > 0)
      ) {
        const rev = this.queueRevision;
        const payload = buildQueuePayload(
          localQueue,
          this.options.deviceId,
          Math.max(now, this.lastQueueUpdatedAt + 1),
        );
        const result = await this.putMerged(QUEUE_SLOT, payload, (remote) =>
          mergeQueuePayload(payload, remote),
        );
        if (result.wrote) {
          this.lastQueueUpdatedAt = payload.updatedAt;
          queueUpdatedAt = payload.updatedAt;
          this.remoteQueue = payload;
          wroteQueue = true;
          if (rev === this.queueRevision) this.queueDirty = false;
        } else if (result.remote) {
          // Another device's queue won the race; adopt its revision for the progress write.
          const remote = result.remote;
          this.lastQueueUpdatedAt = Math.max(
            this.lastQueueUpdatedAt,
            remote.updatedAt,
          );
          queueUpdatedAt = remote.updatedAt;
          this.remoteQueue = remote;
          this.convergedQueue = remote;
          if (rev === this.queueRevision) this.queueDirty = false;
        }
        this.persistDirty();
      }
      // If the queue write converged on another device's payload, this device is not the writer:
      // adopt the remote queue/progress instead of pushing our own (possibly stale) progress.
      if (
        !this.convergedQueue &&
        (this.progressDirty || force || wroteQueue || needInitialQueue)
      ) {
        if (queueUpdatedAt > 0) {
          const rev = this.progressRevision;
          const progress = buildProgressPayload(
            this.options.getProgress(),
            queueUpdatedAt,
            this.options.deviceId,
            Math.max(this.now(), queueUpdatedAt, this.lastProgressSentAt + 1),
          );
          const result = await this.putMerged(
            PROGRESS_SLOT,
            progress,
            (remote) => mergeProgressPayload(progress, remote),
          );
          if (result.wrote) {
            this.lastProgressSentAt = this.now();
            this.remoteProgress = progress;
            wroteProgress = true;
          } else if (result.remote) {
            this.remoteProgress = result.remote;
            this.convergedProgress = result.remote;
          }
          if (rev === this.progressRevision) this.progressDirty = false;
          this.persistDirty();
        }
      }
      const convergedQueue = this.convergedQueue;
      const convergedProgress = this.convergedProgress;
      this.convergedQueue = null;
      this.convergedProgress = null;
      if (convergedQueue) {
        this.remoteQueue = convergedQueue;
        this.applyRemoteQueue(
          convergedQueue,
          this.progressForQueue(convergedQueue),
        );
      } else if (convergedProgress && this.remoteQueue) {
        const matching = this.progressForQueue(this.remoteQueue);
        if (matching) this.applyRemoteProgress(matching);
      }
      const syncedNow =
        wroteQueue ||
        wroteProgress ||
        convergedQueue !== null ||
        convergedProgress !== null;
      if (syncedNow)
        this.emit({
          phase: "ready",
          lastSyncedAt: this.now(),
          error: "",
          notice: "",
        });
      else this.emit({ phase: "ready", error: "", notice: "" });
    } catch (error) {
      const message = isRateLimitedOrQuota(error)
        ? errorText(error, "云端同步被限流或超出配额，稍后重试")
        : errorText(error, "同步写入失败");
      this.setError(message);
    }
  }

  /**
   * Report a conditional write. Uses the SDK's optimistic read-modify-write when available so a
   * concurrent writer's payload is merged instead of blindly overwritten; falls back to a plain
   * put when the client has no `putConditional`.
   */
  private async putMerged<T extends QueuePayload | ProgressPayload>(
    sid: string,
    local: T,
    decide: (remote: T | null) => { write: T } | { converge: T | null },
  ): Promise<{ wrote: boolean; remote: T | null }> {
    const client = this.options.client;
    if (typeof client.putConditional !== "function") {
      await client.put(sid, encodePayload(local));
      return { wrote: true, remote: null };
    }
    let converged: T | null = null;
    let wrote = false;
    let decodedRemote: T | null = null;
    await client.putConditional(sid, (old) => {
      const bytes =
        old instanceof Uint8Array
          ? old
          : old === null
            ? null
            : new TextEncoder().encode(old);
      const remote =
        sid === QUEUE_SLOT
          ? (parseQueuePayload(bytes) as T | null)
          : (parseProgressPayload(bytes) as T | null);
      decodedRemote = remote;
      const decision = decide(remote);
      if ("write" in decision) {
        wrote = true;
        return encodePayload(decision.write);
      }
      // A later retry may decide to converge after an earlier attempt decided to write.
      wrote = false;
      converged = decision.converge;
      throw new ConvergedError();
    });
    return { wrote, remote: wrote ? null : (converged ?? decodedRemote) };
  }

  /** Writes dirty queue/progress state. Returns a promise that settles after this attempt. */
  flushNow({ force = false }: { force?: boolean } = {}): Promise<void> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const run = this.flushChain.then(
      () => this.doFlush(force),
      () => this.doFlush(force),
    );
    this.flushChain = run.catch(() => {});
    return run;
  }

  /** Explicit user action: upload current local state even if this device has been idle. */
  async pushNow(): Promise<void> {
    if (!this.started || this.authStatus() !== "authenticated") return;
    this.lastActivityAt = this.now();
    this.queueDirty = true;
    this.progressDirty = true;
    this.queueRevision += 1;
    this.progressRevision += 1;
    this.persistDirty();
    await this.flushNow({ force: true });
  }

  /** Explicit user action: read the latest cloud state and apply it paused. */
  async restoreNow(): Promise<void> {
    if (!this.started || this.authStatus() !== "authenticated") return;
    this.emit({ phase: "loading", error: "", notice: "" });
    try {
      const [queueBytes, progressBytes] = await Promise.all([
        this.options.client.get(QUEUE_SLOT),
        this.options.client.get(PROGRESS_SLOT),
      ]);
      const queue = parseQueuePayload(queueBytes);
      const progress = parseProgressPayload(progressBytes);
      if (!queue) {
        this.emit({ phase: "ready", notice: "云端还没有可恢复的播放状态" });
        return;
      }
      this.remoteQueue = queue;
      this.remoteProgress = progress;
      const matching = this.progressForQueue(queue);
      this.applying = true;
      try {
        this.options.applyQueue(queue, matching);
        this.lastAppliedRemoteQueueUpdatedAt = queue.updatedAt;
        this.lastQueueUpdatedAt = queue.updatedAt;
        this.lastActivityAt = 0;
        this.queueDirty = false;
        this.progressDirty = false;
        this.persistDirty();
        this.emit({
          phase: "ready",
          notice: "已从云端恢复（保持暂停）",
          error: "",
          lastSyncedAt: this.now(),
        });
      } finally {
        this.applying = false;
      }
    } catch (error) {
      this.setError(errorText(error, "从云端恢复失败"));
    }
  }
}
