import assert from "node:assert/strict";
import {
  MAX_PROGRESS_PAYLOAD_BYTES,
  PROGRESS_SLOT,
  QUEUE_SLOT,
  buildProgressPayload,
  buildQueuePayload,
  encodePayload,
  parseProgressPayload,
  parseQueuePayload,
  refsToTracks,
  trackToRef,
} from "../src/lib/slotsync-model.ts";
import { CloudSyncEngine } from "../src/lib/slotsync-engine.ts";

const enc = new TextEncoder();
const bytes = (value) => enc.encode(value);
const nowMs = (value) => bytes(JSON.stringify(value));

const audio = (id, extra = {}) => ({
  id,
  file: id + ".opus",
  opus: id + ".opus",
  title: "Song " + id,
  startAt: 1700000000,
  duration: 120,
  lyrics: [{ t: 0, text: "private lyric line" }],
  monthId: "2023-11",
  ...extra,
});

const track = (id) => ({ queueEntryId: "entry-" + id, audio: audio(id) });

// ---- model: stable refs only, validation, roundtrip ----
{
  const local = {
    playlist: [track("a"), track("b")],
    pos: 1,
    mode: "random",
    skipSame: false,
    dedup: true,
    rate: 1.5,
    history: [0],
    redo: [1],
    played: ["a"],
  };
  const payload = buildQueuePayload(local, "dev-1", 123456);
  assert.equal(payload.v, 1);
  assert.equal(payload.queue.length, 2);
  assert.equal("lyrics" in payload.queue[0], false, "lyrics are not uploaded");
  assert.equal(JSON.stringify(payload).includes("private lyric line"), false);
  assert.equal(payload.cur, 1);
  assert.equal(payload.mode, "random");

  const parsed = parseQueuePayload(bytes(encodePayload(payload)));
  assert.deepEqual(parsed, payload);
  assert.equal(
    parseQueuePayload(bytes(JSON.stringify({ ...payload, v: 2 }))),
    null,
    "unknown version rejected",
  );
  assert.equal(
    parseQueuePayload(bytes(JSON.stringify({ ...payload, cur: 9 }))),
    null,
    "out of range cur rejected",
  );
  assert.equal(
    parseQueuePayload(
      bytes(JSON.stringify({ ...payload, queue: [{ id: "x" }] })),
    ),
    null,
    "invalid ref rejected",
  );
  assert.equal(parseQueuePayload(null), null);
  assert.equal(
    trackToRef({ ...audio("a"), monthId: undefined }),
    null,
    "unstable track rejected",
  );
  assert.throws(
    () =>
      buildQueuePayload(
        {
          ...local,
          playlist: [
            { queueEntryId: "x", audio: { ...audio("z"), startAt: undefined } },
          ],
        },
        "w",
        1,
      ),
    /无法同步/,
  );

  const progress = buildProgressPayload(
    { id: "b", t: 42.25, playing: true },
    payload.updatedAt,
    "dev-1",
    234567,
  );
  assert.deepEqual(
    parseProgressPayload(bytes(encodePayload(progress))),
    progress,
  );
  assert.equal(
    parseProgressPayload(bytes(JSON.stringify({ ...progress, t: -1 }))),
    null,
  );
  assert.equal(
    parseProgressPayload(bytes(JSON.stringify({ ...progress, id: 3 }))),
    null,
  );
  assert.equal(
    parseProgressPayload(new Uint8Array(MAX_PROGRESS_PAYLOAD_BYTES + 1)),
    null,
  );
  assert.equal(
    refsToTracks(payload.queue)[0].audio.lyrics.length,
    0,
    "restored refs have no lyrics until hydrated",
  );
}

// ---- engine fixture ----
class FakeClient {
  constructor() {
    this.store = new Map();
    this.puts = [];
    this.failPut = null;
    this.subs = new Map();
    this.events = new Map();
    this.auth = {
      status: "authenticated",
      login: async () => {},
      logout: async () => {
        this.auth.status = "anonymous";
      },
    };
  }
  async get(sid) {
    return this.store.get(sid) ?? null;
  }
  async put(sid, value) {
    if (this.failPut) throw this.failPut;
    const valueBytes = typeof value === "string" ? bytes(value) : value;
    this.store.set(sid, valueBytes);
    this.puts.push({
      sid,
      payload: JSON.parse(new TextDecoder().decode(valueBytes)),
    });
    this.dispatch(sid, valueBytes);
  }
  subscribe(sid, listener) {
    let set = this.subs.get(sid);
    if (!set) {
      set = new Set();
      this.subs.set(sid, set);
    }
    set.add(listener);
    const initial = this.afterSubscribe?.[sid];
    if (initial) {
      delete this.afterSubscribe[sid];
      listener(initial);
    }
    return () => set.delete(listener);
  }
  dispatch(sid, value) {
    for (const listener of [...(this.subs.get(sid) ?? [])]) listener(value);
  }
  on(event, listener) {
    let set = this.events.get(event);
    if (!set) {
      set = new Set();
      this.events.set(event, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }
  emit(event, payload) {
    for (const listener of [...(this.events.get(event) ?? [])])
      listener(payload);
  }
}

function setup(initial) {
  const client = new FakeClient();
  let clock = 100000;
  const local = {
    playlist: [track("local")],
    pos: 0,
    mode: "sequential",
    skipSame: true,
    dedup: true,
    rate: 1,
    history: [],
    redo: [],
    played: [],
  };
  let progress = { id: "local", t: 12, playing: false };
  const applied = [];
  const progressApplied = [];
  const dirtySaved = [];
  if (initial.remoteQueue)
    client.store.set(QUEUE_SLOT, bytes(encodePayload(initial.remoteQueue)));
  if (initial.remoteProgress)
    client.store.set(
      PROGRESS_SLOT,
      bytes(encodePayload(initial.remoteProgress)),
    );
  if (initial.localQueue) local.playlist = initial.localQueue;
  if (initial.localPos !== undefined) local.pos = initial.localPos;
  if (initial.localProgress) progress = initial.localProgress;
  let localUpdatedAt = initial.localUpdatedAt ?? 0;
  let dirty = initial.dirty ?? { queue: false, progress: false };
  const engine = new CloudSyncEngine({
    client,
    deviceId: "device-A",
    now: () => clock,
    autoFlush: false,
    getQueue: () => local,
    getProgress: () => progress,
    getLocalUpdatedAt: () => localUpdatedAt,
    loadDirty: () => dirty,
    saveDirty: (value) => {
      dirty = { ...value };
      dirtySaved.push({ ...value });
    },
    applyQueue: (queue, p) => {
      applied.push({ queue, progress: p });
      local.playlist = refsToTracks(queue.queue);
      local.pos = queue.cur;
      local.mode = queue.mode;
      local.history = [...queue.history];
      local.redo = [...queue.redo];
      local.played = [...queue.played];
      progress = {
        id: queue.cur >= 0 ? (queue.queue[queue.cur]?.id ?? null) : null,
        t: p?.t ?? 0,
        playing: false,
      };
    },
    applyProgress: (p) => {
      progressApplied.push(p);
      progress = { ...progress, t: p.t, playing: false };
    },
  });
  return {
    client,
    local,
    get progress() {
      return progress;
    },
    set progress(value) {
      progress = value;
    },
    applied,
    progressApplied,
    dirtySaved,
    get dirty() {
      return dirty;
    },
    setLocalUpdatedAt: (value) => {
      localUpdatedAt = value;
    },
    advance: (ms) => {
      clock += ms;
    },
    engine,
  };
}

function remoteQueue(updatedAt, ids = ["r1", "r2"], cur = 1) {
  return buildQueuePayload(
    {
      playlist: ids.map(track),
      pos: cur,
      mode: "random",
      skipSame: true,
      dedup: true,
      rate: 1.25,
      history: [0],
      redo: [],
      played: ["r1"],
    },
    "device-B",
    updatedAt,
  );
}

// ---- remote wins at startup and restores paused progress ----
{
  const queue = remoteQueue(5000);
  const progress = buildProgressPayload(
    { id: "r2", t: 33.5, playing: true },
    5000,
    "device-B",
    5100,
  );
  const t = setup({
    remoteQueue: queue,
    remoteProgress: progress,
    localUpdatedAt: 1000,
    localProgress: { id: "local", t: 12, playing: false },
  });
  await t.engine.start();
  assert.equal(t.engine.getStatus().phase, "ready");
  assert.equal(t.applied.length, 1, "startup applied remote queue");
  assert.equal(t.applied[0].queue.cur, 1);
  assert.equal(t.applied[0].progress.t, 33.5);
  assert.equal(t.progress.t, 33.5);
  assert.equal(t.progress.playing, false, "restore stays paused");
  assert.equal(t.client.puts.length, 0, "applying remote must not write back");
  assert.equal(t.engine.getStatus().hasRemoteQueue, true);
  assert.equal(t.engine.getStatus().pending, false);

  // A read-only device that never interacted must not write on pagehide/flush.
  t.engine.handleLocalEvent("flush");
  await t.engine.flushNow();
  assert.equal(
    t.client.puts.length,
    0,
    "read-only pagehide does not overwrite remote",
  );

  // Explicit upload writes stable refs + matching queueUpdatedAt.
  t.local.playlist = [...t.local.playlist, track("r3")];
  t.local.pos = 2;
  t.progress = { id: "r3", t: 7, playing: true };
  await t.engine.pushNow();
  assert.equal(t.client.puts.length, 2);
  const qPut = t.client.puts.find((p) => p.sid === QUEUE_SLOT);
  const pPut = t.client.puts.find((p) => p.sid === PROGRESS_SLOT);
  assert.equal(qPut.payload.writer, "device-A");
  assert.equal(qPut.payload.queue.length, 3);
  assert.equal("lyrics" in qPut.payload.queue[0], false);
  assert.equal(pPut.payload.queueUpdatedAt, qPut.payload.updatedAt);
  assert.equal(pPut.payload.id, "r3");
  assert.equal(t.engine.getStatus().pending, false);
}

// ---- local newer than remote at startup pushes local ----
{
  const queue = remoteQueue(5000);
  const t = setup({
    remoteQueue: queue,
    localQueue: [track("mine")],
    localUpdatedAt: 9000,
  });
  await t.engine.start();
  assert.equal(t.applied.length, 0, "local newer state is not overwritten");
  assert.equal(t.client.puts.length, 2, "local state uploaded");
  assert.equal(t.client.puts[0].payload.queue[0].id, "mine");
}

// ---- subscription delivery during startup beats stale cached bytes ----
{
  const stale = remoteQueue(5000, ["stale"], 0);
  const fresh = remoteQueue(6000, ["fresh1", "fresh2"], 1);
  const t = setup({ remoteQueue: stale });
  t.client.afterSubscribe = { [QUEUE_SLOT]: bytes(encodePayload(fresh)) };
  await t.engine.start();
  assert.equal(t.applied.length, 1);
  assert.equal(
    t.local.playlist[0].audio.id,
    "fresh1",
    "delivered subscription value wins over cached get",
  );
  assert.equal(t.local.pos, 1);
}

// ---- local event marks dirty, flushes; active device ignores remote updates ----
{
  const queue = remoteQueue(5000);
  const t = setup({ remoteQueue: queue });
  await t.engine.start();
  assert.equal(t.applied.length, 1);
  const before = t.applied.length;
  t.local.playlist = [track("r1"), track("r2"), track("r3")];
  t.local.pos = 2;
  t.progress = { id: "r3", t: 20, playing: false };
  t.engine.handleLocalEvent("queue");
  assert.equal(t.engine.getStatus().pending, true);
  await t.engine.flushNow();
  assert.equal(t.client.puts.length, 2);
  const latestQueue = t.client.puts
    .filter((p) => p.sid === QUEUE_SLOT)
    .at(-1).payload;
  const latestProgress = t.client.puts
    .filter((p) => p.sid === PROGRESS_SLOT)
    .at(-1).payload;
  assert.equal(latestQueue.queue.length, 3);
  assert.equal(latestProgress.queueUpdatedAt, latestQueue.updatedAt);
  const putsBefore = t.client.puts.length;
  assert.equal(t.applied.length, before, "own put echo is ignored");

  // Remote queue change while this device is active: do not apply.
  const other = remoteQueue(20000, ["x1"], 0);
  t.client.dispatch(QUEUE_SLOT, bytes(encodePayload(other)));
  assert.equal(t.applied.length, before, "active device keeps its state");
  assert.match(t.engine.getStatus().notice, /其他设备/);

  // After going idle, the next remote notification applies.
  t.advance(61000);
  const other2 = remoteQueue(20001, ["x1", "x2"], 1);
  t.client.dispatch(QUEUE_SLOT, bytes(encodePayload(other2)));
  assert.equal(t.applied.length, before + 1, "idle device follows remote");
  assert.equal(t.progress.id, "x2");
  assert.equal(t.progress.playing, false);
  assert.equal(
    t.client.puts.length,
    putsBefore,
    "applying remote stays read-only",
  );
}

// ---- inactive device with stale dirty state must not write on flush ----
{
  const queue = remoteQueue(5000);
  const t = setup({ remoteQueue: queue });
  await t.engine.start();
  t.local.playlist = [...t.local.playlist, track("stale")];
  t.engine.handleLocalEvent("queue");
  t.advance(61000);
  t.engine.handleLocalEvent("flush");
  await t.engine.flushNow();
  assert.equal(
    t.client.puts.length,
    0,
    "inactive pagehide must not overwrite newer remote state",
  );
  await t.engine.pushNow();
  assert.equal(
    t.client.puts.length,
    2,
    "explicit upload still writes local state",
  );
}

// ---- remote progress requires matching queue revision + current track ----
{
  const queue = remoteQueue(5000);
  const t = setup({ remoteQueue: queue });
  await t.engine.start();
  const p1 = buildProgressPayload(
    { id: "r1", t: 10, playing: true },
    5000,
    "device-B",
    5200,
  );
  t.client.dispatch(PROGRESS_SLOT, bytes(encodePayload(p1)));
  assert.equal(
    t.progressApplied.length,
    0,
    "progress for a non-current track is ignored",
  );
  const p2 = buildProgressPayload(
    { id: "r2", t: 44, playing: true },
    4999,
    "device-B",
    5300,
  );
  t.client.dispatch(PROGRESS_SLOT, bytes(encodePayload(p2)));
  assert.equal(
    t.progressApplied.length,
    0,
    "stale queueUpdatedAt progress is ignored",
  );
  const p3 = buildProgressPayload(
    { id: "r2", t: 45, playing: true },
    5000,
    "device-B",
    5400,
  );
  t.client.dispatch(PROGRESS_SLOT, bytes(encodePayload(p3)));
  assert.equal(t.progressApplied.length, 1);
  assert.equal(t.progress.t, 45);

  // While this device is playing, remote progress is ignored.
  t.progress = { ...t.progress, playing: true };
  t.engine.handleLocalEvent("progress-now");
  const p4 = buildProgressPayload(
    { id: "r2", t: 90, playing: true },
    5000,
    "device-B",
    5500,
  );
  t.client.dispatch(PROGRESS_SLOT, bytes(encodePayload(p4)));
  assert.equal(t.progressApplied.length, 1, "local playback is not yanked");
}

// ---- heartbeat tick while playing ----
{
  const queue = remoteQueue(5000);
  const t = setup({
    remoteQueue: queue,
    localProgress: { id: "r2", t: 1, playing: true },
  });
  await t.engine.start();
  t.progress = { id: "r2", t: 10, playing: true };
  t.engine.handleLocalEvent("progress-now");
  await t.engine.flushNow();
  const count = t.client.puts.length;
  t.advance(29000);
  t.engine.tick();
  assert.equal(t.engine.getStatus().pending, false, "heartbeat throttles");
  t.advance(2000);
  t.engine.tick();
  assert.equal(
    t.engine.getStatus().pending,
    true,
    "heartbeat writes after interval",
  );
  await t.engine.flushNow();
  assert.equal(t.client.puts.length, count + 1);
  assert.equal(t.client.puts.at(-1).sid, PROGRESS_SLOT);
}

// ---- dirty persistence and failure keeps pending ----
{
  const queue = remoteQueue(5000);
  const t = setup({
    remoteQueue: queue,
    localQueue: [track("pending")],
    dirty: { queue: true, progress: true },
    localUpdatedAt: 1000,
  });
  t.client.failPut = Object.assign(new Error("offline"), {
    code: "network_error",
    status: 503,
  });
  await t.engine.start();
  assert.equal(
    t.applied.length,
    0,
    "pending local changes are not overwritten",
  );
  assert.equal(t.engine.getStatus().pending, true);
  assert.match(t.engine.getStatus().error, /offline/);
  t.client.failPut = null;
  await t.engine.flushNow({ force: true });
  assert.equal(t.engine.getStatus().pending, false);
  assert.equal(t.client.puts.length, 2);
  assert.ok(t.dirtySaved.length > 0);
}

console.log(
  "slotsync: payload model, remote-first restore, single-writer, progress match, heartbeat, retry passed",
);
process.exit(0);
