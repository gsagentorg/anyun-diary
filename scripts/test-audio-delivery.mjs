import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  audioKey,
  publicAudioUrl,
  resolveAudioDelivery,
  audioResponse,
} from "../src/lib/server/audio-delivery.mjs";
const key = "audio/" + "a".repeat(64) + ".opus",
  env = {
    CATALOG_STORAGE: "s3",
    S3_REGION: "YOUR-REGION-HERE",
    S3_BUCKET: "YOUR-BUCKET-HERE",
    S3_ACCESS_KEY_ID: "YOUR-KEY-HERE",
    S3_SECRET_ACCESS_KEY: "YOUR-SECRET-HERE",
    S3_PREFIX: "fixture",
  };
for (const bad of [
  "../secret",
  "https://example.invalid/audio/x",
  "audio/%2f.opus",
  "months/x",
  key + "?x",
  "audio/" + "A".repeat(64) + ".opus",
])
  assert.throws(() => audioKey(bad));
for (const bad of [
  "http://example.invalid",
  "https://user@example.invalid",
  "https://example.invalid/?x",
  "https://example.invalid/%2e%2e",
])
  assert.throws(() => publicAudioUrl(bad, key));
assert.equal(
  (
    await resolveAudioDelivery(
      { ...env, S3_AUDIO_PUBLIC_BASE: "https://example.invalid/prefix" },
      key,
    )
  ).url,
  "https://example.invalid/prefix/fixture/" + key,
);
let clock = 100000,
  calls = 0;
const signS3 = async (client, command, options) => {
  assert.equal(command.input.Key, "fixture/" + key);
  assert.equal(command.input.Bucket, env.S3_BUCKET);
  assert.equal(command.input.Range, undefined);
  calls++;
  return (
    "https://example.invalid/" +
    key +
    "?expiry=" +
    options.signingDate.getTime()
  );
};
const options = { now: () => clock, signS3, s3Client: {} };
const first = await resolveAudioDelivery(env, key, options);
clock += 901000;
const second = await resolveAudioDelivery(env, key, options);
assert.notEqual(first.url, second.url);
assert(first.expiresAt < clock);
assert.equal(calls, 2);
assert.equal(
  (
    await resolveAudioDelivery(
      { CATALOG_STORAGE: "blob", BLOB_BASE_URL: "https://example.invalid" },
      key,
    )
  ).expiresAt,
  null,
);
let issued = 0;
const blobSdk = {
  async issueSignedToken(o) {
    issued++;
    assert.equal(o.pathname, key);
    assert.deepEqual(o.operations, ["get"]);
    return {
      clientSigningToken: "fixture-secret",
      delegationToken: "fixture",
      validUntil: o.validUntil,
    };
  },
  async presignUrl(d, o) {
    assert.equal(o.pathname, key);
    assert.equal(o.access, "private");
    return {
      presignedUrl:
        "https://example.invalid/" + key + "?expiry=" + o.validUntil,
    };
  },
};
const blobEnv = { CATALOG_STORAGE: "blob", BLOB_ACCESS: "private" };
const b1 = await resolveAudioDelivery(blobEnv, key, {
  now: () => clock,
  blobSdk,
});
clock += 901000;
assert.notEqual(
  b1.url,
  (await resolveAudioDelivery(blobEnv, key, { now: () => clock, blobSdk })).url,
);
assert.equal(issued, 2);
await assert.rejects(
  resolveAudioDelivery(blobEnv, key, { blobSdk: {} }),
  /does not support/,
);
let reads = 0;
const store = {
  read: async () => {
    reads++;
    return new Response("0123456789");
  },
};
for (const e of [env, blobEnv]) {
  const r = await audioResponse(
    e,
    key,
    new Request("https://example.invalid"),
    { store, resolve: async () => ({ url: "https://example.invalid/" + key }) },
  );
  assert.equal(r.status, 307);
  assert.equal(await r.text(), "");
  assert.match(r.headers.get("cache-control"), /no-store/);
}
assert.equal(reads, 0);
for (const [range, status, body] of [
  ["bytes=2-4", 206, "234"],
  ["bytes=-2", 206, "89"],
  ["bytes=9-", 206, "9"],
  ["bytes=100-", 416, ""],
  ["bytes=-0", 416, ""],
  ["bytes=8-2", 416, ""],
  ["bytes=0-1,4-5", 416, ""],
]) {
  const r = await audioResponse(
    { CATALOG_STORAGE: "local" },
    key,
    new Request("https://example.invalid", { headers: { range } }),
    { store },
  );
  assert.equal(r.status, status);
  assert.equal(await r.text(), body);
  if (status === 416)
    assert.equal(r.headers.get("content-range"), "bytes */10");
}
// Missing CATALOG_STORAGE is a configuration error: resolve rejects and the
// audio route maps it to 503 instead of silently falling back to local.
await assert.rejects(resolveAudioDelivery({}, key), /CATALOG_STORAGE/);
const readsBefore = reads;
assert.equal(
  (
    await audioResponse({}, key, new Request("https://example.invalid"), {
      store,
    })
  ).status,
  503,
);
assert.equal(reads, readsBefore, "missing storage config must not read bytes");
const objectRanges = [];
const object = createServer((req, res) => {
  objectRanges.push(req.headers.range);
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("accept-ranges", "bytes");
  if (req.headers.range === "bytes=2-4") {
    res.writeHead(206, { "content-range": "bytes 2-4/10" });
    res.end("234");
  } else {
    res.writeHead(416, { "content-range": "bytes */10" });
    res.end();
  }
});
await new Promise((r) => object.listen(0, "127.0.0.1", r));
let redirects = 0;
const app = createServer((req, res) => {
  redirects++;
  res.writeHead(req.url === "/302" ? 302 : 307, {
    location:
      "http://127.0.0.1:" +
      object.address().port +
      "/object?issue=" +
      redirects,
    "cache-control": "no-store",
  });
  res.end();
});
await new Promise((r) => app.listen(0, "127.0.0.1", r));
try {
  for (const status of [302, 307])
    for (const [range, expected] of [
      ["bytes=2-4", 206],
      ["bytes=100-", 416],
    ]) {
      const r = await fetch(
        "http://127.0.0.1:" + app.address().port + "/" + status,
        { headers: { range } },
      );
      assert.equal(r.status, expected);
      assert(r.redirected);
      assert.equal(await r.text(), expected === 206 ? "234" : "");
    }
  assert.deepEqual(objectRanges, [
    "bytes=2-4",
    "bytes=100-",
    "bytes=2-4",
    "bytes=100-",
  ]);
  assert.equal(redirects, 4);
} finally {
  await Promise.all([
    new Promise((r) => app.close(r)),
    new Promise((r) => object.close(r)),
  ]);
}
console.log(
  "audio delivery: safe single-object public/private S3+Blob, expiry re-sign, zero remote byte reads, local Range/416, cross-origin HTTP 302/307 follow Range/206/416 passed",
);
