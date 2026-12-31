/**
 * 年度报告聚合（纯函数，便于单测）。
 *
 * 口径：一切日历判断按 Asia/Shanghai；月块加载是 best-effort——单月失败不阻断统计，
 * 报告按缺失态标注，调用方据 loaded/failed 提示「部分月份数据未加载」。
 * 取数（/api/catalog、/api/month）不在此模块，页面走 backend 的 apiBase 约定。
 */
import type { Audio, AudioMonth } from './types';

export const REPORT_TIMEZONE = 'Asia/Shanghai';
const SH_OFFSET_SECONDS = 8 * 3600;
const DAY_SECONDS = 86400;
export const MONTHS_IN_YEAR = 12;

export interface MonthLoadResult {
  monthId: string;
  /** 成功加载的月块；失败/未加载为 null */
  audioMonth: AudioMonth | null;
  /** 失败原因（best effort 提示用） */
  error: string | null;
}

export interface AnnualReportInput {
  year: number;
  months: MonthLoadResult[];
  /** manifest 中出现过的月块 id（含不可用月份） */
  manifestMonthIds: string[];
}

export interface ReportClipRef {
  title: string;
  startAt: number;
}

export interface ReportMonthCell {
  monthId: string;
  /** null = 未加载（失败或不在可查范围） */
  clipCount: number | null;
  inManifest: boolean;
}

export interface ReportTopTitle {
  title: string;
  count: number;
}

export interface ReportMonthTopTitle {
  monthId: string;
  title: string;
  count: number;
}

export interface ReportStreak {
  title: string;
  count: number;
}

export interface ReportMonthSpan {
  fromMonthId: string;
  toMonthId: string;
}

export interface AnnualReport {
  year: number;
  totalClips: number;
  /** duration 非 null 之和（秒）；null 跳过计时但计数展示 */
  knownDurationTotal: number;
  unknownDurationCount: number;
  /** Asia/Shanghai 按 startAt 去重后的开播天数 */
  liveDays: number;
  busiestDay: { day: number; count: number } | null;
  distinctTitles: number;
  topTitles: ReportTopTitle[];
  /** 每个有数据的月份里出现次数最多的歌（并列取标题序小者） */
  monthlyTopTitles: ReportMonthTopTitle[];
  /** 全时间线同一首歌的最长连续出现次数；不足 2 次为 null */
  longestStreak: ReportStreak | null;
  perMonth: ReportMonthCell[];
  earliestClip: ReportClipRef | null;
  latestClip: ReportClipRef | null;
  longestClip: { title: string; startAt: number; duration: number } | null;
  firstSongOfYear: ReportClipRef | null;
  lastSongOfYear: ReportClipRef | null;
  /** 年度第一首歌的第一句歌词（原样文本，未做任何处理） */
  firstSongLyric: string | null;
  /** 已加载月份覆盖的月份范围；null = 一个月都没加载。数据是收录的切片，不代表全年覆盖。 */
  recordedSpan: ReportMonthSpan | null;
  loadedMonthIds: string[];
  failedMonthIds: string[];
}

/** Asia/Shanghai 年月（与运行环境时区无关）。 */
export function shYearMonth(epoch: number): { year: number; month: number } {
  const d = new Date((epoch + SH_OFFSET_SECONDS) * 1000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** Asia/Shanghai 日序号（0 点起算的天数，去重用）。 */
export function shDayIndex(epoch: number): number {
  return Math.floor((epoch + SH_OFFSET_SECONDS) / DAY_SECONDS);
}

/** 上海日序号 → 该日 0 点 epoch（dateCard/fmtDay 可直接吃）。 */
export function shDayStartFromIndex(index: number): number {
  return index * DAY_SECONDS - SH_OFFSET_SECONDS;
}

/** 报告年度口径：10–12 月属当年，1–3 月属上一年，其余月份无报告季。 */
export function reportYearForNow(nowEpoch: number): number | null {
  const { year, month } = shYearMonth(nowEpoch);
  if (month >= 10) return year;
  if (month <= 3) return year - 1;
  return null;
}

/** 主页入口可见性：仅 10 月–次年 3 月（Asia/Shanghai）。 */
export function reportEntryVisible(nowEpoch: number): boolean {
  const { month } = shYearMonth(nowEpoch);
  return month >= 10 || month <= 3;
}

/** 主页入口链接；不在报告季返回 null（调用方据 null 不渲染入口）。 */
export function reportEntryHref(nowEpoch: number): string | null {
  const year = reportYearForNow(nowEpoch);
  return year == null ? null : `/report/${year}`;
}

export interface NewYearCountdown {
  /** 仅在距元旦 ≤7 天或元旦当天显示 */
  visible: boolean;
  /** 元旦当天（上海时间 1 月 1 日 00:00–24:00）→ 显示「新年快乐」而不是倒计时 */
  greeting: boolean;
  /** 目标元旦 00:00（Asia/Shanghai）的 epoch 秒 */
  targetEpoch: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

const NEW_YEAR_WINDOW_SECONDS = 7 * DAY_SECONDS;

/** 跨年倒计时：只关心最近的元旦（上海 1 月 1 日 00:00）。 */
export function newYearCountdown(nowEpoch: number): NewYearCountdown {
  const { year } = shYearMonth(nowEpoch);
  const thisYear = Date.UTC(year, 0, 1) / 1000 - SH_OFFSET_SECONDS;
  if (nowEpoch >= thisYear && nowEpoch < thisYear + DAY_SECONDS) {
    return { visible: true, greeting: true, targetEpoch: thisYear, days: 0, hours: 0, minutes: 0, seconds: 0 };
  }
  const nextYear = nowEpoch < thisYear ? thisYear : Date.UTC(year + 1, 0, 1) / 1000 - SH_OFFSET_SECONDS;
  const remaining = Math.max(0, Math.floor(nextYear - nowEpoch));
  return {
    visible: remaining <= NEW_YEAR_WINDOW_SECONDS,
    greeting: false,
    targetEpoch: nextYear,
    days: Math.floor(remaining / DAY_SECONDS),
    hours: Math.floor((remaining % DAY_SECONDS) / 3600),
    minutes: Math.floor((remaining % 3600) / 60),
    seconds: remaining % 60,
  };
}

/** manifest 里有数据的最新年份（/report 无指定年份时的回退）。 */
export function latestReportYear(manifestMonthIds: string[]): number | null {
  let latest: number | null = null;
  for (const id of manifestMonthIds) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(id);
    if (!m) continue;
    const year = Number(m[1]);
    if (latest == null || year > latest) latest = year;
  }
  return latest;
}

function monthYearOf(monthId: string): number | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthId);
  return m ? Number(m[1]) : null;
}

const clipRef = (audio: Audio): ReportClipRef => ({ title: audio.title, startAt: audio.startAt });

/**
 * 聚合一年：输入该年各月的加载结果（成功 AudioMonth / 失败 null），
 * 未出现的月份按「不在 manifest、未加载」处理。
 */
export function buildAnnualReport({ year, months, manifestMonthIds }: AnnualReportInput): AnnualReport {
  const manifest = new Set(manifestMonthIds);
  const seen = new Set<string>();
  const yearMonths: MonthLoadResult[] = [];
  for (const m of [...months].sort((a, b) => (a.monthId < b.monthId ? -1 : a.monthId > b.monthId ? 1 : 0))) {
    if (monthYearOf(m.monthId) !== year || seen.has(m.monthId)) continue;
    seen.add(m.monthId);
    yearMonths.push(m);
  }
  const loaded = yearMonths.filter((m): m is MonthLoadResult & { audioMonth: AudioMonth } => m.audioMonth != null);
  const loadedMonthIds = loaded.map((m) => m.monthId);
  const failedMonthIds = yearMonths.filter((m) => m.audioMonth == null).map((m) => m.monthId);
  const counts = new Map(loaded.map((m) => [m.monthId, m.audioMonth.audios.length]));

  const perMonth: ReportMonthCell[] = [];
  for (let i = 1; i <= MONTHS_IN_YEAR; i++) {
    const monthId = `${String(year).padStart(4, '0')}-${String(i).padStart(2, '0')}`;
    perMonth.push({ monthId, clipCount: counts.get(monthId) ?? null, inManifest: manifest.has(monthId) });
  }

  const audios: Audio[] = loaded.flatMap((m) => m.audioMonth.audios);
  const dayCounts = new Map<number, number>();
  const titleCounts = new Map<string, number>();
  let knownDurationTotal = 0;
  let unknownDurationCount = 0;
  let earliest: Audio | null = null;
  let latest: Audio | null = null;
  let longest: Audio | null = null;
  let longestDuration: number | null = null;

  for (const audio of audios) {
    const day = shDayIndex(audio.startAt);
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
    titleCounts.set(audio.title, (titleCounts.get(audio.title) ?? 0) + 1);
    if (audio.duration == null) {
      unknownDurationCount++;
    } else {
      knownDurationTotal += audio.duration;
      if (longestDuration == null || audio.duration > longestDuration) {
        longest = audio;
        longestDuration = audio.duration;
      }
    }
    if (earliest == null || audio.startAt < earliest.startAt) earliest = audio;
    if (latest == null || audio.startAt > latest.startAt) latest = audio;
  }

  let busiestDay: { day: number; count: number } | null = null;
  for (const [dayIndex, count] of [...dayCounts.entries()].sort((a, b) => a[0] - b[0])) {
    if (busiestDay == null || count > busiestDay.count) busiestDay = { day: shDayStartFromIndex(dayIndex), count };
  }

  const topTitles: ReportTopTitle[] = [...titleCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 10)
    .map(([title, count]) => ({ title, count }));

  const monthlyTopTitles: ReportMonthTopTitle[] = [];
  for (const m of loaded) {
    const counts = new Map<string, number>();
    for (const a of m.audioMonth.audios) counts.set(a.title, (counts.get(a.title) ?? 0) + 1);
    let best: ReportTopTitle | null = null;
    for (const [title, count] of counts) {
      if (best == null || count > best.count || (count === best.count && title < best.title)) best = { title, count };
    }
    if (best) monthlyTopTitles.push({ monthId: m.monthId, title: best.title, count: best.count });
  }

  // 连唱纪录：按真实时间线排序后，同一首歌最长连续出现
  const chronological = [...audios].sort(
    (a, b) => a.startAt - b.startAt || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
  );
  let longestStreak: ReportStreak | null = null;
  let runTitle: string | null = null;
  let runCount = 0;
  for (const audio of chronological) {
    if (audio.title === runTitle) {
      runCount++;
    } else {
      runTitle = audio.title;
      runCount = 1;
    }
    if (runCount >= 2 && (longestStreak == null || runCount > longestStreak.count)) {
      longestStreak = { title: runTitle, count: runCount };
    }
  }

  const firstLyric = earliest?.lyrics?.[0]?.text ?? '';

  return {
    year,
    totalClips: audios.length,
    knownDurationTotal,
    unknownDurationCount,
    liveDays: dayCounts.size,
    busiestDay,
    distinctTitles: titleCounts.size,
    topTitles,
    monthlyTopTitles,
    longestStreak,
    perMonth,
    earliestClip: earliest ? clipRef(earliest) : null,
    latestClip: latest ? clipRef(latest) : null,
    longestClip: longest && longestDuration != null ? { title: longest.title, startAt: longest.startAt, duration: longestDuration } : null,
    firstSongOfYear: earliest ? clipRef(earliest) : null,
    lastSongOfYear: latest ? clipRef(latest) : null,
    firstSongLyric: firstLyric.trim() ? firstLyric : null,
    recordedSpan: loadedMonthIds.length
      ? { fromMonthId: loadedMonthIds[0], toMonthId: loadedMonthIds[loadedMonthIds.length - 1] }
      : null,
    loadedMonthIds,
    failedMonthIds,
  };
}
