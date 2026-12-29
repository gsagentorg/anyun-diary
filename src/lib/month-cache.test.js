import test from "node:test";
import assert from "node:assert/strict";
import { createMonthSupply, browseWindow } from "./supply.js";
import { monthBounds, shiftMonthId, selectMonths } from "./month.js";
function fixture() {
  const months = Array.from({ length: 18 }, (_, i) => ({
    ...monthBounds(shiftMonthId("2025-01", i)),
    revision: "r1",
    key: shiftMonthId("2025-01", i) + ".json",
    available: true,
    count: 1,
  }));
  const manifest = {
    schemaVersion: 2,
    timezone: "Asia/Shanghai",
    generatedAt: months.at(-1).startAt,
    revision: "r1",
    months,
  };
  const calls = [];
  const supply = createMonthSupply({
    fetch: async (url) => {
      calls.push(url);
      const m = months.find((m) => m.key === url);
      return {
        ok: true,
        json: async () =>
          url === "/api/catalog"
            ? manifest
            : {
                schemaVersion: 2,
                id: m.id,
                revision: m.revision,
                audios: [
                  {
                    id: m.id,
                    monthId: m.id,
                    file: "test.wav",
                    opus: "test.opus",
                    title: "test",
                    startAt: m.startAt,
                    duration: null,
                    lyrics: [],
                  },
                ],
              },
      };
    },
  });
  return { months, manifest, calls, supply };
}
test("real cache stays at three blocks across repeated selection and LRU hits", async () => {
  const { months, supply, calls } = fixture();
  for (const m of months) {
    await supply.month(m.id);
    assert.ok(supply.inspect().cachedMonths <= 3);
  }
  const last = months.slice(-3);
  await supply.month(last[0].id);
  await supply.month(months[0].id);
  assert.equal(supply.inspect().cachedMonths, 3);
  assert.ok(supply.inspect().keys.some((k) => JSON.parse(k)[0] === last[0].id));
  const before = calls.length;
  await supply.month(last[1].id);
  assert.equal(calls.length, before + 1);
  supply.clear();
  assert.equal(supply.inspect().cachedMonths, 0);
});
test("full range retains its result independently of evicted blocks", async () => {
  const { months, supply } = fixture();
  const result = await supply.range({
    startAt: months[0].startAt,
    endAt: months.at(-1).endAt,
    onMonth: () => assert.ok(supply.inspect().cachedMonths <= 3),
  });
  assert.equal(result.length, 18);
  assert.equal(new Set(result.map((a) => a.id)).size, 18);
  assert.equal(supply.inspect().cachedMonths, 3);
  await supply.month(months[0].id);
  assert.equal(result[17].id, months[17].id);
});
test("concurrent month fetches still bound resolved cache", async () => {
  const { months, supply } = fixture();
  await Promise.all(months.map((m) => supply.month(m.id)));
  assert.equal(supply.inspect().cachedMonths, 3);
});
test("every history window uses only selected and immediate predecessor", () => {
  const { manifest } = fixture();
  for (const m of manifest.months) {
    for (const end of [m.startAt + 1, m.endAt, m.endAt + 86400]) {
      const window = browseWindow(m.id, end);
      const ids = selectMonths(manifest, window).map((x) => x.id);
      assert.ok(
        ids.every((id) => id === m.id || id === shiftMonthId(m.id, -1)),
        m.id + ": " + ids,
      );
      assert.ok(window.endAt <= m.endAt);
    }
  }
});
