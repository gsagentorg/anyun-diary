import assert from "node:assert/strict";
const store = new Map();
const ls = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = {
  localStorage: ls,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  visibilityState: "visible",
};
Object.defineProperty(globalThis, "navigator", {
  value: { mediaSession: { setActionHandler() {}, setPositionState() {} } },
  configurable: true,
});
globalThis.MediaMetadata = class {};

class AudioStub extends EventTarget {
  paused = true;
  currentTime = 0;
  duration = 100;
  src = "";
  load() {
    this.dispatchEvent(new Event("loadedmetadata"));
  }
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }
  pause() {
    if (!this.paused) {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
  }
  removeAttribute() {
    this.src = "";
  }
}
globalThis.Audio = AudioStub;

const { ViteNodeRunner } = await import("vite-node/client");
const original = ViteNodeRunner.prototype.dependencyRequest;
ViteNodeRunner.prototype.dependencyRequest = function (id, fsPath, callstack) {
  if (
    id === "$env/dynamic/public" ||
    String(fsPath).includes("env/dynamic/public")
  )
    return Promise.resolve({ env: {} });
  if (
    String(id).endsWith("/native-audio") ||
    String(fsPath).endsWith("/native-audio.ts")
  ) {
    return Promise.resolve({
      NativeAudio: class {},
      usesNativeAudio: () => false,
    });
  }
  return original.call(this, id, fsPath, callstack);
};

const m = await import("../src/lib/player.svelte.ts");
const {
  buildQueuePayload,
  buildProgressPayload,
  parseQueuePayload,
  refsToTracks,
  encodePayload,
} = await import("../src/lib/slotsync-model.ts");
const enc = new TextEncoder();
const bytes = (v) => enc.encode(typeof v === "string" ? v : JSON.stringify(v));

const fullAudio = (id, lyrics) => ({
  id,
  file: id + ".opus",
  opus: id + ".opus",
  title: "Song " + id,
  startAt: 1700000000,
  duration: 100,
  lyrics: lyrics ? [{ t: 0, text: "lyric " + id }] : [],
  monthId: "2023-11",
});

m.initSession(); // one-time guard, no local snapshot

// Upload payload stores only refs (no lyrics).
const localQueue = [
  m.makeTrack(fullAudio("a", true)),
  m.makeTrack(fullAudio("b", true)),
];
const uploaded = buildQueuePayload(
  {
    playlist: localQueue,
    pos: 1,
    mode: "repeat-one",
    skipSame: false,
    dedup: false,
    rate: 1.5,
    history: [0],
    redo: [],
    played: ["a"],
  },
  "device-A",
  12345,
);
assert.equal(JSON.stringify(uploaded).includes("lyric a"), false);

// Simulate the receiving device: restore stable refs, paused, at progress.
const parsed = parseQueuePayload(bytes(encodePayload(uploaded)));
const tracks = refsToTracks(parsed.queue);
assert.equal(tracks[0].audio.lyrics.length, 0);
m.applySyncedState({
  queue: tracks,
  cur: parsed.cur,
  t: 42,
  mode: parsed.mode,
  skipSame: parsed.skipSame,
  dedup: parsed.dedup,
  rate: parsed.rate,
  history: parsed.history,
  redo: parsed.redo,
  played: parsed.played,
  updatedAt: parsed.updatedAt,
});
assert.equal(m.player.playlist.length, 2);
assert.equal(m.player.pos, 1);
assert.equal(m.player.track.audio.id, "b");
assert.equal(
  m.player.playlist[0].audio.lyrics.length,
  0,
  "lyrics omitted from remote refs",
);
assert.equal(m.player.playing, false, "restore never auto-plays");
assert.equal(m.getAudio().paused, true);
assert.equal(m.player.mode, "repeat-one");
assert.equal(m.player.playbackRate, 1.5);
assert.equal(store.get("anyun-play-mode"), "repeat-one");
assert.equal(store.get("anyun-rate"), "1.5");
assert.equal(
  m.getAudio().currentTime,
  42,
  "seeked to saved position after metadata",
);
const localSnap = JSON.parse(store.get("anyun-session-v2"));
assert.equal(localSnap.t, 42);
assert.equal(
  localSnap.updatedAt,
  12345,
  "local snapshot keeps remote timestamp",
);
assert.equal(m.readLocalSessionUpdatedAt(), 12345);

// Remote progress seeks the matching paused track and keeps remote timestamp.
assert.equal(m.applySyncedProgress("b", 55, 12400), true);
assert.equal(m.getAudio().currentTime, 55);
assert.equal(m.readLocalSessionUpdatedAt(), 12400);
assert.equal(
  m.applySyncedProgress("a", 55, 12500),
  false,
  "other track id ignored",
);

// Catalog hydration fills lyrics without changing queue identity.
const oldId = m.player.playlist[0].queueEntryId;
m.setPlayerCatalog([fullAudio("a", true), fullAudio("b", true)]);
assert.equal(m.player.playlist[0].audio.lyrics.length, 1);
assert.equal(m.player.playlist[0].audio.lyrics[0].text, "lyric a");
assert.equal(m.player.playlist[0].queueEntryId, oldId);

// Local mutations notify cloud sync hooks; remote application does not mark activity.
const events = [];
m.setSessionSyncHook((kind) => events.push(kind));
m.applySyncedState({
  queue: refsToTracks(parsed.queue),
  cur: 0,
  t: 0,
  mode: "sequential",
  skipSame: true,
  dedup: true,
  rate: 1,
  history: [],
  redo: [],
  played: [],
  updatedAt: 13000,
});
assert.deepEqual(
  events,
  [],
  "remote application must not look like local activity",
);

m.adopt([m.makeTrack(fullAudio("c", false))], 0);
assert.ok(events.includes("queue"), "queue mutation notifies sync");
events.length = 0;
const media = m.getAudio();
media.dispatchEvent(new Event("pause"));
media.dispatchEvent(new Event("seeked"));
assert.ok(
  events.includes("progress-now"),
  "pause/seek notify sync immediately",
);
events.length = 0;
m.clearQueue();
assert.ok(events.includes("queue"), "clear queue notifies sync");

// Applying an empty remote queue clears local playback and snapshot.
m.applySyncedState({
  queue: [],
  cur: -1,
  t: 0,
  mode: "sequential",
  skipSame: true,
  dedup: true,
  rate: 1,
  history: [],
  redo: [],
  played: [],
  updatedAt: 14000,
});
assert.equal(m.player.playlist.length, 0);
assert.equal(store.has("anyun-session-v2"), false);

console.log(
  "slotsync session: paused apply, ref roundtrip, progress seek, hydration, hooks passed",
);
process.exit(0);
