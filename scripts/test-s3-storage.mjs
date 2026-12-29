import assert from "node:assert/strict";
import { s3Store, configuredStore } from "../src/lib/server/storage.mjs";
import { s3Options } from "../src/lib/server/s3-store.mjs";
import {
  publishMonths,
  rollbackRelease,
  digest,
} from "../src/lib/server/publisher.mjs";
import { monthId, monthBounds } from "../src/lib/server/months.mjs";
const env = {
  S3_REGION: "YOUR-REGION-HERE",
  S3_BUCKET: "YOUR-BUCKET-HERE",
  S3_ACCESS_KEY_ID: "YOUR-KEY-HERE",
  S3_SECRET_ACCESS_KEY: "YOUR-SECRET-HERE",
  S3_ENDPOINT: "https://example.invalid",
  S3_FORCE_PATH_STYLE: "true",
  S3_PREFIX: "fixture/data/",
};
assert.equal(s3Options(env).clientOptions.forcePathStyle, true);
assert.equal(s3Options(env).clientOptions.endpoint, env.S3_ENDPOINT);
for (const prefix of ["../escape", "/root", "a//b", "a/./b", "a%2fb"])
  assert.throws(() => s3Options({ ...env, S3_PREFIX: prefix }), /PREFIX/);
assert.throws(() => configuredStore({ CATALOG_STORAGE: "s3" }), /S3_REGION/);
assert.throws(() => configuredStore({}), /CATALOG_STORAGE/);
assert.ok(configuredStore({ CATALOG_STORAGE: "local" }), "local resolves");
assert.throws(
  () => configuredStore({ CATALOG_STORAGE: "nope" }),
  /Unsupported CATALOG_STORAGE/,
);
assert.throws(
  () => configuredStore({ CATALOG_STORAGE: "blob" }),
  /BLOB_BASE_URL/,
);
const objects = new Map(),
  calls = [];
let failure;
const client = {
  async send(command, options) {
    calls.push({ command, options });
    const i = command.input;
    if (failure) throw { $metadata: { httpStatusCode: failure } };
    if (command.constructor.name === "PutObjectCommand") {
      objects.set(i.Key, Buffer.from(i.Body));
      return {};
    }
    if (command.constructor.name === "DeleteObjectCommand") {
      objects.delete(i.Key);
      return {};
    }
    if (!objects.has(i.Key))
      throw { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } };
    let bytes = objects.get(i.Key);
    let ContentRange;
    if (i.Range) {
      bytes = bytes.subarray(1, 3);
      ContentRange = "bytes 1-2/" + objects.get(i.Key).length;
    }
    return {
      Body: {
        async transformToByteArray() {
          return bytes;
        },
      },
      ContentType: "audio/ogg",
      ContentLength: bytes.length,
      ContentRange,
      CacheControl: "immutable",
      ETag: '"fixture"',
      AcceptRanges: "bytes",
    };
  },
};
const store = s3Store(env, client),
  key = "audio/" + digest("OggSfixture") + ".opus";
await store.write(key, Buffer.from([0, 255, 1, 2]), "audio/ogg");
assert.equal(calls.at(-1).command.input.Bucket, env.S3_BUCKET);
assert.equal(calls.at(-1).command.input.Key, "fixture/data/" + key);
assert.match(calls.at(-1).command.input.CacheControl, /immutable/);
assert.deepEqual(
  Buffer.from(await (await store.read(key)).arrayBuffer()),
  Buffer.from([0, 255, 1, 2]),
);
const ranged = await store.read(key, { range: "bytes=1-2" });
assert.equal(ranged.status, 206);
assert.equal(ranged.headers.get("content-range"), "bytes 1-2/4");
assert.deepEqual([...new Uint8Array(await ranged.arrayBuffer())], [255, 1]);
const controller = new AbortController();
await store.read(key, { signal: controller.signal });
assert.equal(calls.at(-1).options.abortSignal, controller.signal);
controller.abort();
await assert.rejects(store.read(key, { signal: controller.signal }), {
  name: "AbortError",
});
await store.remove(key);
assert.equal((await store.read(key)).status, 404);
failure = 403;
await assert.rejects(
  store.read(key),
  /S3 read failed \(audio\/[a-f0-9]{64}\.opus, HTTP 403\)/,
);
failure = 503;
await assert.rejects(
  store.read(key),
  /S3 read failed \(audio\/[a-f0-9]{64}\.opus, HTTP 503\)/,
);
failure = undefined;
await store.write(key, "OggSfixture", "audio/ogg");
const now = Date.now() / 1000,
  id = monthId(now);
const row = {
  id: "fixture",
  file: "fixture",
  opus: key,
  title: "Fixture",
  startAt: monthBounds(id).startAt + 1,
  monthId: id,
  duration: 1,
  lyrics: [],
};
const first = await publishMonths([row], store, { now });
const pointer = Buffer.from(objects.get("fixture/data/current.json"));
assert.match(
  calls
    .filter(
      (c) =>
        c.command.constructor.name === "PutObjectCommand" &&
        c.command.input.Key.endsWith("current.json"),
    )
    .at(-1).command.input.CacheControl,
  /no-cache/,
);
const writes = () =>
  calls.filter((c) => c.command.constructor.name === "PutObjectCommand").length;
const n = writes();
await publishMonths([row], store, { now });
assert.equal(writes(), n);
const failing = {
  ...store,
  async write(k, b, t) {
    if (k.startsWith("releases/")) throw Error("mock upload failed");
    await store.write(k, b, t);
  },
};
await assert.rejects(
  publishMonths([{ ...row, title: "Changed" }], failing, { now }),
  /upload failed/,
);
assert.deepEqual(objects.get("fixture/data/current.json"), pointer);
const second = await publishMonths([{ ...row, title: "Changed" }], store, {
  now,
});
assert.notEqual(first.revision, second.revision);
await rollbackRelease(store, first.revision);
assert.deepEqual(objects.get("fixture/data/current.json"), pointer);
console.log(
  "S3 SDK mock: config/prefix, binary/range, abort, 404/403/5xx, metadata/cache, reuse, atomic failure, rollback passed",
);
assert.equal(
  s3Options({ ...env, S3_SESSION_TOKEN: "YOUR-TOKEN-HERE" }).clientOptions
    .credentials.sessionToken,
  "YOUR-TOKEN-HERE",
);
assert.throws(
  () => s3Options({ ...env, S3_ENDPOINT: "not-a-url" }),
  /ENDPOINT/,
);
const interrupted = new AbortController(),
  pending = s3Store(env, {
    async send(c, { abortSignal }) {
      return new Promise((resolve, reject) =>
        abortSignal.addEventListener(
          "abort",
          () => reject(abortSignal.reason),
          { once: true },
        ),
      );
    },
  }).read(key, { signal: interrupted.signal });
interrupted.abort();
await assert.rejects(pending, { name: "AbortError" });
// Only blocks written by this run are read back, so the corruption must land on a
// changed month entry.
const corrupt = {
  ...store,
  async read(k, o) {
    if (k.startsWith("months/")) return new Response("{}");
    return store.read(k, o);
  },
};
await assert.rejects(
  publishMonths([{ ...row, title: "Corrupt" }], corrupt, { now }),
);
assert.deepEqual(objects.get("fixture/data/current.json"), pointer);
