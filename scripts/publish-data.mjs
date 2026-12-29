#!/usr/bin/env node
import {
  mkdtemp,
  readFile,
  rm,
  mkdir,
  rename,
  stat,
  open,
  unlink,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { tmpdir, availableParallelism } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { configuredStore } from "../src/lib/server/storage.mjs";
import { loadDotEnv } from "./load-env.mjs";
import {
  publishMonths,
  loadPrevious,
  audioKey,
  digest,
} from "../src/lib/server/publisher.mjs";
import { validateMonth } from "../src/lib/catalog-schema.js";
import {
  maxQueryMonths,
  monthId,
  monthBounds,
  queryMonths,
} from "../src/lib/server/months.mjs";
const execute = promisify(execFile);
export { publishMonths };
// Match manifest retention before conversion, reads, or uploads.
export function retainedAudios(
  audios,
  { now = Date.now() / 1000, maxMonths = 0 } = {},
) {
  const entries = [...new Set(audios.map((a) => monthId(a.startAt)))].map(
    (id) => ({ ...monthBounds(id), available: true }),
  );
  const retained = new Set(
    queryMonths(entries, now, maxQueryMonths(maxMonths)).map((e) => e.id),
  );
  return audios.filter((a) => retained.has(monthId(a.startAt)));
}
export async function preparePublicationAudio(
  audios,
  sources,
  temp,
  options = {},
  prepare = prepareAudio,
) {
  return prepare(audios, sources, temp, execute, options);
}
// The codec arguments below are part of the cache key, so changing encoding parameters can never reuse a stale artifact.
const CODEC_ARGS = ["-vn", "-c:a", "libopus", "-b:a", "96k"];
const VIDEO_CODEC_ARGS = [
  "-c:v",
  "h264_videotoolbox",
  "-q:v",
  "80",
  "-c:a",
  "aac",
  "-b:a",
  "160k",
  "-movflags",
  "+faststart",
  "-f",
  "mp4",
];
const VIDEO_CT = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
};
// Space-separated ffmpeg arguments for video transcodes; missing or blank is an error.
export function resolveVideoCodecArgs(
  value = process.env.PUBLISH_VIDEO_CODEC_ARGS,
) {
  if (typeof value !== "string" || !value.trim())
    throw Error("PUBLISH_VIDEO_CODEC_ARGS must be a non-empty string");
  return value.trim().split(/\s+/);
}
export function resolveConcurrency(value = process.env.PUBLISH_CONCURRENCY) {
  if (value === undefined || value === null || value === "")
    return Math.max(1, availableParallelism());
  const parsed = Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < 1)
    throw Error("PUBLISH_CONCURRENCY must be a positive integer");
  return parsed;
}
// The cache is per checkout: a shared home-directory cache made two working
// trees of the same repo poison each other, and it lived outside the ignore
// rules. PUBLISH_CACHE_DIR still overrides.
export function resolveCacheDir(value = process.env.PUBLISH_CACHE_DIR) {
  if (value !== undefined && value !== null && value !== "") {
    if (typeof value !== "string")
      throw Error("PUBLISH_CACHE_DIR must be a directory path");
    return value;
  }
  return join(process.cwd(), ".cache/publish");
}
async function encoderSignature(executeMedia, includeVideo, videoCodecArgs) {
  try {
    const { stdout } = await executeMedia("ffmpeg", ["-version"], {
      maxBuffer: 262144,
    });
    const version = String(stdout == null ? "" : stdout)
      .split("\n")[0]
      .trim();
    if (!version) return null;
    const codecArgs = includeVideo
      ? [...CODEC_ARGS, ...videoCodecArgs]
      : CODEC_ARGS;
    return "ffmpeg " + version + " | " + codecArgs.join(" ");
  } catch {
    return null;
  }
}
async function sourceDigest(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}
function cacheKey(sourceHash, signature) {
  return createHash("sha256")
    .update(sourceHash)
    .update("\0")
    .update(signature)
    .digest("hex");
}
const md5hex = (bytes) => createHash("md5").update(bytes).digest("hex");
// Only a quoted, single-part ETag is a trustworthy MD5. Absent, unquoted,
// multipart ("<md5>-<parts>") or gateway-specific values are skipped, never
// treated as a failure: the length check still covers those targets.
function md5Etag(etag) {
  if (typeof etag !== "string") return null;
  const match = /^"([a-f0-9]{32})"$/i.exec(etag.trim());
  return match ? match[1].toLowerCase() : null;
}
// Best-effort transport check for a newly uploaded object: confirm the target
// received what was sent when the target reports it (PUT metadata, else one
// HEAD). A store that reports nothing is not a failure - this mirror is not the
// only copy - so a missing value is skipped, and only a value that is present
// and disagrees fails the publish. Never a body GET.
async function verifyUpload(store, key, bytes, response) {
  const expected = md5hex(bytes);
  const etag = md5Etag(response?.ETag);
  if (etag && etag !== expected) throw Error("Upload integrity mismatch");
  const length = response?.ContentLength;
  if (length !== undefined && length !== null) {
    if (Number(length) !== bytes.length) throw Error("Upload length mismatch");
    return;
  }
  if (etag) return;
  if (typeof store.head !== "function") return;
  const head = await store.head(key);
  if (!head) throw Error("Uploaded object missing");
  if (
    head.size !== null &&
    head.size !== undefined &&
    Number(head.size) !== bytes.length
  )
    throw Error("Upload length mismatch");
  const headEtag = md5Etag(head.etag);
  if (headEtag && headEtag !== expected)
    throw Error("Upload integrity mismatch");
}
async function fileSha256(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}
// A hit is proven by the sidecar recorded at write time, not by a 4-byte magic
// probe: size must match and the local sha256 must match the recorded digest.
async function validCached(file) {
  try {
    const recorded = JSON.parse(await readFile(file + ".json", "utf8"));
    if (
      !recorded ||
      !Number.isInteger(recorded.size) ||
      recorded.size < 0 ||
      typeof recorded.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(recorded.sha256)
    )
      return false;
    const info = await stat(file);
    if (!info.isFile() || info.size !== recorded.size) return false;
    return (await fileSha256(file)) === recorded.sha256;
  } catch {
    return false;
  }
}
async function fsyncFile(file) {
  const handle = await open(file, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
// Publish the artifact and its {size,sha256} sidecar by rename, sidecar fsynced
// first and the opus fsynced before its own rename. A crash between the two
// renames leaves an artifact without metadata, which validCached() rejects, so
// there is no window where a partial entry looks like a hit.
async function commitCacheEntry(tempFile, target) {
  const meta = target + ".json";
  const sidecar = meta + "." + randomBytes(6).toString("hex") + ".tmp";
  try {
    const size = (await stat(tempFile)).size;
    const sha256 = await fileSha256(tempFile);
    const handle = await open(sidecar, "w");
    try {
      await handle.writeFile(JSON.stringify({ size, sha256 }));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsyncFile(tempFile);
    await rename(tempFile, target);
    await rename(sidecar, meta);
  } catch (error) {
    await rm(sidecar, { force: true }).catch(() => {});
    throw error;
  }
}
async function dropCacheEntry(target) {
  await unlink(target).catch(() => {});
  await unlink(target + ".json").catch(() => {});
}
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0,
    failure = null;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (!failure) {
        const index = next++;
        if (index >= items.length) return;
        try {
          results[index] = await worker(items[index], index);
        } catch (error) {
          failure = failure ?? error;
          return;
        }
      }
    },
  );
  await Promise.all(runners);
  if (failure) throw failure;
  return results;
}
export async function prepareAudio(
  audios,
  sources,
  temp,
  executeMedia = execute,
  options = {},
) {
  const concurrency = resolveConcurrency(
    options.concurrency == null
      ? process.env.PUBLISH_CONCURRENCY
      : options.concurrency,
  );
  const cacheDir =
    options.cacheDir == null ? resolveCacheDir() : options.cacheDir;
  for (const a of audios)
    if (!sources[a.id]) throw Error("Missing audio source");
  const isVideo = (a) => a.kind === "video";
  // Only require the video recipe when a video is actually being transcoded;
  // audio-only runs must not depend on PUBLISH_VIDEO_CODEC_ARGS.
  const videoCodecArgs = audios.some(isVideo)
    ? (options.videoCodecArgs ?? resolveVideoCodecArgs())
    : VIDEO_CODEC_ARGS;
  const passThrough = (a) =>
    !isVideo(a) && String(sources[a.id]).toLowerCase().endsWith(".opus");
  // Probe the encoder signature once per run, and only when a real transcode is needed.
  const signature = audios.some((a) => !passThrough(a))
    ? options.encoderSignature == null
      ? await encoderSignature(
          executeMedia,
          audios.some(isVideo),
          videoCodecArgs,
        )
      : options.encoderSignature
    : null;
  if (signature) await mkdir(cacheDir, { recursive: true });
  const prepared = await mapLimit(audios, concurrency, async (a, index) => {
    const original = sources[a.id];
    if (passThrough(a)) return original;
    const video = isVideo(a);
    const ext = video ? ".mp4" : ".opus";
    let key = null,
      target = null;
    if (signature) {
      key = cacheKey(await sourceDigest(original), signature);
      target = join(cacheDir, key + ext);
      if (await validCached(target)) return target;
      await dropCacheEntry(target);
    }
    const output = signature
      ? join(
          cacheDir,
          key + "." + randomBytes(6).toString("hex") + ".part" + ext,
        )
      : join(temp, index + ext);
    const args = video
      ? [
          "-nostdin",
          "-stats",
          "-v",
          "error",
          "-i",
          original,
          ...videoCodecArgs,
          output,
        ]
      : [
          "-nostdin",
          "-stats",
          "-v",
          "error",
          "-i",
          original,
          ...CODEC_ARGS,
          output,
        ];
    if (video)
      console.error(
        "[publish] transcode " +
          index +
          "/" +
          (audios.length - 1) +
          ": " +
          (a.title ?? original),
      );
    try {
      await executeMedia("ffmpeg", args, {
        maxBuffer: 1048576,
        stdio: "inherit",
      });
      if (!signature) return output;
      try {
        await commitCacheEntry(output, target);
        return target;
      } catch {
        // No valid cache entry is left behind; this run still publishes the artifact.
        const fallback = join(
          temp,
          "uncached-" + key + "." + randomBytes(6).toString("hex") + ext,
        );
        try {
          await rename(output, fallback);
        } catch {
          await rename(target, fallback);
        }
        await dropCacheEntry(target);
        return fallback;
      }
    } catch (error) {
      if (signature) await rm(output, { force: true }).catch(() => {});
      throw error;
    }
  });
  return new Map(audios.map((a, index) => [a.id, prepared[index]]));
}
// Audio keys already referenced by the previous release. Keys are content-addressed,
// so a reference alone proves the object exists; only the (small) month blocks of
// the months in this run are read, never the audio bodies.
export async function referencedAudioKeys(store, previous, audios) {
  const keys = new Set();
  if (!previous) return keys;
  const months = new Set(audios.map((a) => monthId(a.startAt)));
  for (const entry of previous.months) {
    if (!months.has(entry.id)) continue;
    const r = await store.read(entry.key);
    if (!r.ok) throw Error("Previous month unavailable");
    const block = validateMonth(await r.json(), entry);
    for (const a of block.audios) keys.add(audioKey(a.opus));
  }
  return keys;
}
// `options.previous` may be the previous release manifest, null, or a Set of audio keys
// that are already published; omitted means "load it from the current pointer".
export async function publish(audios, media, store, options = {}) {
  const { previous: given, audioKeys, ...rest } = options;
  const previous =
    given instanceof Set
      ? await loadPrevious(store)
      : given === undefined
        ? await loadPrevious(store)
        : given;
  const referenced =
    audioKeys ??
    (given instanceof Set
      ? given
      : await referencedAudioKeys(store, previous, audios));
  const uploaded = new Map();
  for (const a of audios) {
    const source = media.get(a.id);
    const bytes = await readFile(source);
    let key, type;
    if (a.kind === "video") {
      const ext = source.slice(source.lastIndexOf(".") + 1).toLowerCase();
      type = VIDEO_CT[ext];
      if (!type) throw Error("Unsupported video type");
      key = "video/" + digest(bytes) + "." + ext;
    } else {
      if (bytes.subarray(0, 4).toString() !== "OggS")
        throw Error("Invalid Opus");
      key = "audio/" + digest(bytes) + ".opus";
      type = "audio/ogg";
    }
    uploaded.set(a.id, { ...a, opus: key });
    if (referenced.has(key)) continue;
    const response = await store.write(key, bytes, type);
    await verifyUpload(store, key, bytes, response);
  }
  return publishMonths(
    audios.map((a) => uploaded.get(a.id) ?? a),
    store,
    { ...rest, previous },
  );
}
export async function run(args = process.argv.slice(2), env = process.env) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (
      !["--audio-dir", "--lrc-dir"].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--")
    )
      throw Error("Usage: --audio-dir DIRECTORY --lrc-dir DIRECTORY");
    options[args[i]] = args[++i];
  }
  if (!options["--audio-dir"] || !options["--lrc-dir"])
    throw Error("Both source directories required");
  const maxMonths = maxQueryMonths(env.MAX_QUERY_MONTHS),
    store = configuredStore(env);
  const result = await execute(
    "python3",
    [
      join(dirname(fileURLToPath(import.meta.url)), "derive-catalog.py"),
      options["--audio-dir"],
      options["--lrc-dir"],
    ],
    { env, maxBuffer: 64 * 1024 * 1024 },
  );
  const { audios, sources } = JSON.parse(result.stdout);
  const temp = await mkdtemp(join(tmpdir(), "diary-publish-"));
  try {
    const publicationOptions = {
      maxMonths,
      now: Date.now() / 1000,
      concurrency: resolveConcurrency(env.PUBLISH_CONCURRENCY),
      cacheDir: resolveCacheDir(env.PUBLISH_CACHE_DIR),
      videoCodecArgs: audios.some((a) => a.kind === "video")
        ? resolveVideoCodecArgs(env.PUBLISH_VIDEO_CODEC_ARGS)
        : undefined,
    };
    const media = await preparePublicationAudio(
      audios,
      sources,
      temp,
      publicationOptions,
    );
    const manifest = await publish(audios, media, store, publicationOptions);
    console.log(
      JSON.stringify({
        revision: manifest.revision,
        months: manifest.months.length,
      }),
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  loadDotEnv();
  run().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
