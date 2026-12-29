import { validateManifest, validateMonth } from "./catalog-schema.js";
import {
  selectMonths,
  monthIdAt,
  subtractCalendarMonths,
  monthBounds,
  shiftMonthId,
} from "./month.js";
const aborted = () => new DOMException("Aborted", "AbortError");
const check = (s) => {
  if (s?.aborted) throw aborted();
};
export function createMonthSupply({
  manifestUrl = "/api/catalog",
  fetch: fetcher = globalThis.fetch,
  monthUrl = (e, m) => e.key,
  searchUrl = (q) => "/api/search?q=" + encodeURIComponent(q),
  now = () => Date.now() / 1000,
  maxCachedMonths = 3,
} = {}) {
  if (!Number.isInteger(maxCachedMonths) || maxCachedMonths < 1)
    throw Error("Invalid cache limit");
  let manifestCache,
    epoch = 0;
  const pending = new Map(),
    cache = new Map(),
    searches = new Set();
  function shared(key, run, signal) {
    check(signal);
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, users: 0, promise: null };
      const captured = job;
      job.promise = Promise.resolve()
        .then(() => {
          check(controller.signal);
          return run(controller.signal);
        })
        .finally(() => {
          if (pending.get(key) === captured) pending.delete(key);
        });
      pending.set(key, job);
    }
    job.users++;
    return new Promise((resolve, reject) => {
      let ended = false;
      const finish = (fn, value) => {
        if (ended) return;
        ended = true;
        signal?.removeEventListener("abort", abort);
        if (--job.users === 0) {
          if (pending.get(key) === job) pending.delete(key);
          job.controller.abort();
        }
        fn(value);
      };
      const abort = () => finish(reject, aborted());
      signal?.addEventListener("abort", abort, { once: true });
      job.promise.then(
        (v) => finish(resolve, v),
        (e) => finish(reject, e),
      );
    });
  }
  const json = async (url, signal) => {
    const r = await fetcher(url, { signal });
    check(signal);
    if (!r.ok) throw Error("Catalog request failed: " + r.status);
    const v = await r.json();
    check(signal);
    return v;
  };
  /** @param {{signal?:AbortSignal,refresh?:boolean,commit?:boolean}} [options] */
  function manifest({ signal, refresh = false, commit = true } = {}) {
    check(signal);
    const version = epoch;
    return !refresh && manifestCache
      ? Promise.resolve(manifestCache)
      : shared(
          "manifest",
          async (s) => {
            const v = validateManifest(await json(manifestUrl, s));
            if (version === epoch && commit) manifestCache = v;
            return v;
          },
          signal,
        );
  }
  async function month(id, { signal, manifest: supplied } = {}) {
    check(signal);
    const m = supplied || (await manifest({ signal }));
    check(signal);
    const entry = m.months.find((e) => e.id === id);
    if (!entry?.available) return null;
    const key = JSON.stringify([id, entry.revision, entry.key]),
      version = epoch;
    if (cache.has(key)) {
      const value = cache.get(key);
      cache.delete(key);
      cache.set(key, value);
      return value;
    }
    return shared(
      key,
      async (s) => {
        const v = validateMonth(await json(monthUrl(entry, m), s), entry);
        if (version === epoch) {
          cache.delete(key);
          cache.set(key, v);
          while (cache.size > maxCachedMonths)
            cache.delete(cache.keys().next().value);
        }
        return v;
      },
      signal,
    );
  }
  /** @param {{startAt?:number,endAt?:number,maxMonths?:number,rollingMonths?:number,signal?:AbortSignal,now?:number,onMonth?:Function,onProgress?:Function}} [options] */
  async function range({
    startAt = -Infinity,
    endAt = Infinity,
    maxMonths = 0,
    rollingMonths = 0,
    signal,
    now: at = now(),
    onMonth,
    onProgress,
  } = {}) {
    check(signal);
    if (!(startAt < endAt)) throw Error("Invalid range");
    if (rollingMonths) {
      startAt = Math.max(startAt, subtractCalendarMonths(at, rollingMonths));
      endAt = Math.min(endAt, at);
    }
    const m = await manifest({ signal });
    // A range that reaches past the published data is trimmed to what exists instead of failing:
    // asking for 2020-01-01 → today must behave like "everything we have", and only a range with
    // no overlap at all yields an empty result (callers say "没有内容" instead of an error).
    const entries = selectMonths(m, {
      now: at,
      maxMonths,
      startAt,
      endAt,
    }).filter((e) => e.available);
    if (!entries.length) {
      onProgress?.({ completed: 0, total: 0 });
      check(signal);
      return [];
    }
    const all = [];
    let completed = 0;
    onProgress?.({ completed, total: entries.length });
    for (const entry of [...entries].reverse()) {
      const v = await month(entry.id, { signal, manifest: m });
      check(signal);
      all.push(
        ...v.audios.filter((a) => a.startAt >= startAt && a.startAt < endAt),
      );
      onMonth?.([...all].sort((a, b) => a.startAt - b.startAt));
      onProgress?.({ completed: ++completed, total: entries.length });
    }
    check(signal);
    return all.sort(
      (a, b) => a.startAt - b.startAt || a.id.localeCompare(b.id),
    );
  }
  async function resolve(id, monthId, { signal } = {}) {
    if (!monthId) throw Error("resolve requires monthId");
    return (
      (await month(monthId, { signal }))?.audios.find((a) => a.id === id) ||
      null
    );
  }
  async function search(query, { signal, onMessage } = {}) {
    check(signal);
    const c = new AbortController(),
      version = epoch,
      abort = () => c.abort();
    searches.add(c);
    signal?.addEventListener("abort", abort, { once: true });
    let reader;
    try {
      const snapshot = await manifest({ signal: c.signal });
      const target = searchUrl(query);
      const r = await fetcher(
        target +
          (target.includes("?") ? "&" : "?") +
          "release=" +
          encodeURIComponent(snapshot.revision),
        { signal: c.signal },
      );
      check(c.signal);
      if (!r.ok || !r.body) throw Error("Search request failed");
      reader = r.body.getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      c.signal.addEventListener("abort", cancel, { once: true });
      try {
        let buffer = "",
          finished = false;
        const decoder = new TextDecoder();
        const consume = (line) => {
          check(c.signal);
          if (version !== epoch) throw aborted();
          if (line.trim()) {
            const message = JSON.parse(line);
            if (message.type === "done") finished = true;
            onMessage?.(message);
          }
        };
        while (true) {
          const { done, value } = await reader.read();
          check(c.signal);
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          for (const line of lines) consume(line);
          if (done) {
            consume(buffer);
            if (!finished) throw Error("搜索连接提前结束，结果未完成");
            break;
          }
        }
      } finally {
        c.signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    } finally {
      searches.delete(c);
      signal?.removeEventListener("abort", abort);
    }
  }
  function clear() {
    epoch++;
    for (const j of pending.values()) j.controller.abort();
    for (const c of searches) c.abort();
    pending.clear();
    manifestCache = undefined;
    cache.clear();
  }
  return {
    inspect: () => ({
      cachedMonths: cache.size,
      maxCachedMonths,
      keys: [...cache.keys()],
      pending: pending.size,
    }),
    manifest,
    commitManifest: (v) => {
      manifestCache = validateManifest(v);
    },
    month,
    range,
    resolve,
    search,
    coldStart: ({ signal, now: at = now() } = {}) =>
      month(monthIdAt(at), { signal }),
    clear,
  };
}

// Clip short-month subtraction to at most the selected business month and its predecessor.
export function browseWindow(selected, endAt) {
  const current = monthBounds(selected),
    prior = monthBounds(shiftMonthId(selected, -1));
  const end = Math.min(endAt, current.endAt);
  return {
    startAt: Math.max(prior.startAt, subtractCalendarMonths(end, 1)),
    endAt: end,
  };
}
