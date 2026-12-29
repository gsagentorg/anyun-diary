import assert from "node:assert/strict";
import { attachAudioRenewal } from "../src/lib/audio-renewal.ts";
globalThis.location = { href: "https://example.invalid/" };
class Media extends EventTarget {
  src = "";
  currentTime = 0;
  playbackRate = 1.5;
  volume = 0.4;
  muted = true;
  paused = true;
  error = null;
  plays = 0;
  denied = false;
  getAttribute() {
    return this.src;
  }
  load() {
    this.currentTime = 0;
    queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
  }
  pause() {
    this.paused = true;
  }
  play() {
    if (this.denied)
      return Promise.reject(new DOMException("blocked", "NotAllowedError"));
    this.plays++;
    this.paused = false;
    return Promise.resolve();
  }
}
const key = "/api/audio/" + "a".repeat(64) + ".opus";
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  return Response.json({
    url: "https://example.invalid/object",
    expiresAt: null,
  });
};
const a = new Media(),
  errors = [];
const handle = attachAudioRenewal(
  a,
  () => "one",
  (e) => errors.push(e),
);
a.src = key;
a.load();
await a.play();
assert.equal(calls, 1);
a.pause();
await a.play();
assert.equal(calls, 1, "public URL never renewed on resume");
a.denied = true;
await assert.rejects(a.play(), { name: "NotAllowedError" });
assert.equal(calls, 1, "autoplay denial is not renewal");
let release;
globalThis.fetch = () => new Promise((r) => (release = r));
const b = new Media();
let identity = "old";
attachAudioRenewal(
  b,
  () => identity,
  (e) => errors.push(e),
);
b.src = key;
b.load();
const old = b.play();
identity = "new";
b.src = "/api/audio/" + "b".repeat(64) + ".opus";
b.load();
release(
  Response.json({
    url: "https://example.invalid/old",
    expiresAt: Date.now() + 10000,
  }),
);
await old;
assert(!b.src.includes("/old"));
assert.equal(b.plays, 0, "late resolver never starts replacement entry");
let failures = 0;
globalThis.fetch = async () => {
  failures++;
  return new Response(null, { status: 503 });
};
const c = new Media();
const renewal = attachAudioRenewal(
  c,
  () => "failed",
  () => {},
);
c.src = key;
c.load();
await assert.rejects(renewal.renew());
await assert.rejects(renewal.renew());
await assert.rejects(renewal.renew());
assert.equal(failures, 2, "bounded failed resolution");
assert.deepEqual(errors, []);
console.log(
  "web renewal: public no refresh, autoplay no retry, latest-only stale resolver, two-failure bound passed",
);
