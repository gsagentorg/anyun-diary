import assert from 'node:assert/strict';
import {
  buildAnnualReport,
  latestReportYear,
  reportEntryHref,
  reportEntryVisible,
  reportYearForNow,
  shDayIndex,
} from '../src/lib/report-domain.ts';

const at = (iso) => Date.parse(iso) / 1000;

let checks = 0;
const ck = (name, fn) => {
  checks++;
  fn();
  console.log(`PASS ${name}`);
};

const clip = (id, title, iso, duration, monthId) => ({
  id,
  file: `${id}.m4a`,
  opus: `opus/${id}.m4a`,
  title,
  startAt: at(iso),
  duration: duration === undefined ? 240 : duration,
  lyrics: [],
  monthId,
});
const month = (id, audios) => ({ schemaVersion: 2, id, revision: `rev-${id}`, audios });
const ok = (id, audios) => ({ monthId: id, audioMonth: month(id, audios), error: null });
const bad = (id, error = 'HTTP 503') => ({ monthId: id, audioMonth: null, error });

// ---------- 1. 合成 fixture 的基础聚合 ----------
const oct = [
  clip('a1', '晴天', '2026-10-01T20:10:00+08:00', 200, '2026-10'),
  clip('a2', '晴天', '2026-10-01T20:20:00+08:00', 300, '2026-10'),
  clip('a3', '夜曲', '2026-10-02T21:00:00+08:00', 180, '2026-10'),
  // 上海日界：UTC 仍是 10-02 的 10-03 01:00（+08）
  clip('a4', '稻香', '2026-10-03T01:00:00+08:00', 240, '2026-10'),
];
const nov = [
  clip('b1', '晴天', '2026-11-05T19:30:00+08:00', 360, '2026-11'),
  clip('b2', '七里香', '2026-11-05T19:40:00+08:00', 220, '2026-11'),
];
const baseInput = {
  year: 2026,
  months: [ok('2026-10', oct), ok('2026-11', nov)],
  manifestMonthIds: ['2026-09', '2026-10', '2026-11'],
};
const report = buildAnnualReport(baseInput);

ck('基础计数：totalClips / liveDays / distinctTitles', () => {
  assert.equal(report.totalClips, 6);
  assert.equal(report.liveDays, 4, '10-01、10-02、10-03、11-05 四个上海日');
  assert.equal(report.distinctTitles, 4);
});

ck('时长：knownDurationTotal 求和、unknown 计数', () => {
  assert.equal(report.knownDurationTotal, 200 + 300 + 180 + 240 + 360 + 220);
  assert.equal(report.unknownDurationCount, 0);
});

ck('topTitles：计数降序、并列按标题字典序、上限 10', () => {
  assert.deepEqual(report.topTitles, [
    { title: '晴天', count: 3 },
    { title: '七里香', count: 1 },
    { title: '夜曲', count: 1 },
    { title: '稻香', count: 1 },
  ]);
});

ck('perMonth：12 格、失败/未加载为 null、inManifest 标注', () => {
  assert.equal(report.perMonth.length, 12);
  assert.deepEqual(report.perMonth[0], { monthId: '2026-01', clipCount: null, inManifest: false });
  assert.deepEqual(report.perMonth[8], { monthId: '2026-09', clipCount: null, inManifest: true });
  assert.deepEqual(report.perMonth[9], { monthId: '2026-10', clipCount: 4, inManifest: true });
  assert.deepEqual(report.perMonth[10], { monthId: '2026-11', clipCount: 2, inManifest: true });
});

ck('最早/最晚切片与首末之歌', () => {
  assert.equal(report.earliestClip.title, '晴天');
  assert.equal(report.earliestClip.startAt, at('2026-10-01T20:10:00+08:00'));
  assert.equal(report.latestClip.title, '七里香');
  assert.deepEqual(report.firstSongOfYear, report.earliestClip);
  assert.deepEqual(report.lastSongOfYear, report.latestClip);
});

ck('longestClip：duration 最大', () => {
  assert.deepEqual(report.longestClip, {
    title: '晴天',
    startAt: at('2026-11-05T19:30:00+08:00'),
    duration: 360,
  });
});

ck('busiestDay：按上海日聚合，计数最大', () => {
  assert.deepEqual(report.busiestDay, { day: at('2026-10-01T00:00:00+08:00'), count: 2 });
});

ck('loaded/failed 月份 id 与其它年份输入被过滤', () => {
  const mixed = buildAnnualReport({
    year: 2026,
    months: [ok('2026-10', oct), ok('2025-12', [clip('z', '旧歌', '2025-12-01T20:00:00+08:00', 100, '2025-12')]), bad('2026-12')],
    manifestMonthIds: ['2025-12', '2026-10', '2026-12'],
  });
  assert.deepEqual(mixed.loadedMonthIds, ['2026-10']);
  assert.deepEqual(mixed.failedMonthIds, ['2026-12']);
  assert.equal(mixed.totalClips, oct.length, '其它年份的月块不得计入');
  assert.equal(mixed.perMonth[11].clipCount, null);
  assert.equal(mixed.perMonth[11].inManifest, true);
});

ck('recordedSpan：跨月取最早/最晚已加载月份', () => {
  assert.deepEqual(report.recordedSpan, { fromMonthId: '2026-10', toMonthId: '2026-11' });
});

ck('recordedSpan：单月 from == to', () => {
  const r = buildAnnualReport({ year: 2026, months: [ok('2026-10', oct)], manifestMonthIds: ['2026-10'] });
  assert.deepEqual(r.recordedSpan, { fromMonthId: '2026-10', toMonthId: '2026-10' });
});

ck('recordedSpan：失败月份不计入覆盖范围', () => {
  const r = buildAnnualReport({
    year: 2026,
    months: [ok('2026-10', oct), bad('2026-11'), bad('2026-12')],
    manifestMonthIds: ['2026-10', '2026-11', '2026-12'],
  });
  assert.deepEqual(r.recordedSpan, { fromMonthId: '2026-10', toMonthId: '2026-10' });
});

// ---------- 2. duration = null ----------
ck('duration=null：跳过计时但计入切片数，不参与最长/总时长', () => {
  const r = buildAnnualReport({
    year: 2026,
    months: [
      ok('2026-10', [
        clip('c1', '甲', '2026-10-01T20:00:00+08:00', 120, '2026-10'),
        clip('c2', '乙', '2026-10-01T20:10:00+08:00', null, '2026-10'),
        clip('c3', '丙', '2026-10-01T20:20:00+08:00', null, '2026-10'),
      ]),
    ],
    manifestMonthIds: ['2026-10'],
  });
  assert.equal(r.totalClips, 3);
  assert.equal(r.unknownDurationCount, 2);
  assert.equal(r.knownDurationTotal, 120);
  assert.deepEqual(r.longestClip, { title: '甲', startAt: at('2026-10-01T20:00:00+08:00'), duration: 120 });
});

ck('全部 duration 为 null：longestClip 为 null、总时长 0', () => {
  const r = buildAnnualReport({
    year: 2026,
    months: [ok('2026-10', [clip('d1', '甲', '2026-10-01T20:00:00+08:00', null, '2026-10')])],
    manifestMonthIds: ['2026-10'],
  });
  assert.equal(r.longestClip, null);
  assert.equal(r.knownDurationTotal, 0);
  assert.equal(r.unknownDurationCount, 1);
});

// ---------- 3. 部分月失败：best effort ----------
ck('部分月失败：不阻断聚合、失败月进 failedMonthIds', () => {
  const r = buildAnnualReport({
    year: 2026,
    months: [ok('2026-10', oct), bad('2026-11', 'HTTP 503'), bad('2026-12')],
    manifestMonthIds: ['2026-10', '2026-11', '2026-12'],
  });
  assert.equal(r.totalClips, oct.length);
  assert.deepEqual(r.loadedMonthIds, ['2026-10']);
  assert.deepEqual(r.failedMonthIds, ['2026-11', '2026-12']);
  assert.equal(r.perMonth[10].clipCount, null);
  assert.equal(r.perMonth[11].clipCount, null);
});

ck('全部失败：零统计、不抛错', () => {
  const r = buildAnnualReport({ year: 2026, months: [bad('2026-10')], manifestMonthIds: ['2026-10'] });
  assert.equal(r.totalClips, 0);
  assert.equal(r.earliestClip, null);
  assert.equal(r.latestClip, null);
  assert.equal(r.busiestDay, null);
  assert.equal(r.recordedSpan, null);
  assert.deepEqual(r.topTitles, []);
});

// ---------- 4. reportYearForNow / reportEntryVisible 边界（Asia/Shanghai） ----------
ck('reportYearForNow：9/30 与 10/1（上海时区）', () => {
  assert.equal(reportYearForNow(at('2026-09-30T23:59:00+08:00')), null);
  assert.equal(reportYearForNow(at('2026-10-01T00:00:00+08:00')), 2026);
});

ck('reportYearForNow：12/31 → 当年；1/1 → 上一年', () => {
  assert.equal(reportYearForNow(at('2026-12-31T23:59:00+08:00')), 2026);
  assert.equal(reportYearForNow(at('2027-01-01T00:00:00+08:00')), 2026);
});

ck('reportYearForNow：3/31 → 上一年；4/1 → null', () => {
  assert.equal(reportYearForNow(at('2027-03-31T23:59:00+08:00')), 2026);
  assert.equal(reportYearForNow(at('2027-04-01T00:00:00+08:00')), null);
});

ck('reportYearForNow：UTC 月末但上海已跨月/跨年', () => {
  assert.equal(reportYearForNow(at('2026-09-30T16:30:00Z')), 2026, '上海已 10-01 00:30');
  assert.equal(reportYearForNow(at('2026-12-31T16:30:00Z')), 2026, '上海已 2027-01-01 00:30 → 报告年度为上一年 2026');
});

ck('reportEntryVisible：10–3 月 true，4–9 月 false', () => {
  for (const iso of ['2026-10-01T00:00:00+08:00', '2026-11-15T12:00:00+08:00', '2026-12-31T23:00:00+08:00', '2027-01-01T00:00:00+08:00', '2027-02-14T09:00:00+08:00', '2027-03-31T23:59:00+08:00']) {
    assert.equal(reportEntryVisible(at(iso)), true, iso);
  }
  for (const iso of ['2026-04-01T00:00:00+08:00', '2026-06-15T12:00:00+08:00', '2026-09-30T23:59:00+08:00']) {
    assert.equal(reportEntryVisible(at(iso)), false, iso);
  }
});

ck('reportEntryHref：报告季返回年份链接，其余 null', () => {
  assert.equal(reportEntryHref(at('2026-11-01T08:00:00+08:00')), '/report/2026');
  assert.equal(reportEntryHref(at('2027-01-05T08:00:00+08:00')), '/report/2026');
  assert.equal(reportEntryHref(at('2027-05-01T08:00:00+08:00')), null);
});

// ---------- 5. topTitles 并列稳定 & 截断 ----------
ck('topTitles：并列按标题稳定排序（与输入顺序无关）', () => {
  const audios = [
    clip('e1', '丙', '2026-10-01T20:00:00+08:00', 100, '2026-10'),
    clip('e2', '甲', '2026-10-01T21:00:00+08:00', 100, '2026-10'),
    clip('e3', '乙', '2026-10-01T22:00:00+08:00', 100, '2026-10'),
  ];
  const r = buildAnnualReport({ year: 2026, months: [ok('2026-10', audios)], manifestMonthIds: ['2026-10'] });
  assert.deepEqual(r.topTitles.map((t) => t.title), ['丙', '乙', '甲']);
});

ck('topTitles：超过 10 个同名曲目只留前 10', () => {
  const audios = Array.from({ length: 12 }, (_, i) =>
    clip(`f${i}`, `歌${String(i).padStart(2, '0')}`, `2026-10-0${(i % 9) + 1}T20:00:00+08:00`, 100, '2026-10'),
  );
  const r = buildAnnualReport({ year: 2026, months: [ok('2026-10', audios)], manifestMonthIds: ['2026-10'] });
  assert.equal(r.distinctTitles, 12);
  assert.equal(r.topTitles.length, 10);
});

// ---------- 6. 最忙一天并列 → 取更早一天 ----------
ck('busiestDay 并列取最早一天', () => {
  const r = buildAnnualReport({
    year: 2026,
    months: [
      ok('2026-10', [
        clip('g1', '甲', '2026-10-05T20:00:00+08:00', 100, '2026-10'),
        clip('g2', '乙', '2026-10-07T20:00:00+08:00', 100, '2026-10'),
      ]),
    ],
    manifestMonthIds: ['2026-10'],
  });
  assert.deepEqual(r.busiestDay, { day: at('2026-10-05T00:00:00+08:00'), count: 1 });
});

// ---------- 7. 上海日界归并 ----------
ck('liveDays：上海日界跨 UTC 日期仍算同一天', () => {
  const sameDay = [
    clip('h1', '甲', '2026-10-01T00:30:00+08:00', 100, '2026-10'),
    clip('h2', '乙', '2026-10-01T23:50:00+08:00', 100, '2026-10'),
  ];
  assert.equal(shDayIndex(at('2026-10-01T00:30:00+08:00')), shDayIndex(at('2026-10-01T23:50:00+08:00')));
  const r = buildAnnualReport({ year: 2026, months: [ok('2026-10', sameDay)], manifestMonthIds: ['2026-10'] });
  assert.equal(r.liveDays, 1);
});

// ---------- 8. latestReportYear ----------
ck('latestReportYear：忽略非法 id，取最新年份；空表 null', () => {
  assert.equal(latestReportYear(['2024-10', '2026-01', '2025-12']), 2026);
  assert.equal(latestReportYear(['bad', '2026-13', '']), null);
  assert.equal(latestReportYear([]), null);
});

console.log(`report domain tests passed (${checks} checks): aggregation, null durations, partial month failures, Shanghai year boundaries, seasonal entry`);
