<script lang="ts">
  import { onMount } from 'svelte';
  import { ArrowLeft, Clock, Disc3, Share2, Sparkles, Timer, Trophy } from 'lucide-svelte';
  import FestiveEffects from './FestiveEffects.svelte';
  import { apiBase } from '$lib/backend.svelte';
  import {
    buildAnnualReport,
    latestReportYear,
    reportEntryVisible,
    reportYearForNow,
    type AnnualReport,
    type MonthLoadResult,
  } from '$lib/report-domain';
  import type { AudioMonth, MonthManifest } from '$lib/types';
  import { dateCard, fmtDur, hueOf } from '$lib/types';

  let { year = null }: { year?: number | null } = $props();

  let status = $state<'loading' | 'ready' | 'empty' | 'error'>('loading');
  let report = $state<AnnualReport | null>(null);
  let shownYear = $state<number | null>(null);
  let notice = $state('');
  let emptyNote = $state('');
  let error = $state('');
  let seasonal = $state(false);
  let shareState = $state<'idle' | 'copied' | 'failed'>('idle');
  let shareTimer: ReturnType<typeof setTimeout> | undefined;

  function flashShare(state: 'copied' | 'failed') {
    shareState = state;
    clearTimeout(shareTimer);
    shareTimer = setTimeout(() => (shareState = 'idle'), 2000);
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      flashShare('failed');
      return;
    }
    flashShare('copied');
  }

  async function shareReport() {
    if (typeof window === 'undefined') return;
    const url = window.location.href;
    const title = `${report?.year ?? shownYear ?? ''} 年度报告 · 安允日记`;
    try {
      if (typeof navigator.share === 'function') {
        await navigator.share({ title, url });
        return;
      }
      await copyLink(url);
    } catch (e) {
      // 用户取消系统分享不算失败；其余错误降级为复制链接
      if (e instanceof DOMException && e.name === 'AbortError') return;
      await copyLink(url);
    }
  }

  const monthName = (monthId: string) => `${Number(monthId.slice(5))}月`;

  async function load(target: number | null) {
    status = 'loading';
    report = null;
    notice = '';
    emptyNote = '';
    error = '';
    try {
      const res = await fetch(apiBase() + '/api/catalog', { cache: 'no-store' });
      if (!res.ok) throw new Error(`目录加载失败（HTTP ${res.status}）`);
      const manifest = (await res.json()) as MonthManifest;
      const months = Array.isArray(manifest?.months) ? manifest.months : [];
      const manifestMonthIds = months.map((m) => m.id);
      const resolvedYear = target ?? reportYearForNow(Date.now() / 1000) ?? latestReportYear(manifestMonthIds);
      if (resolvedYear == null) {
        status = 'empty';
        return;
      }
      shownYear = resolvedYear;
      const wanted = months.filter((m) => m.id.startsWith(`${resolvedYear}-`)).sort((a, b) => a.startAt - b.startAt);
      const available = wanted.filter((m) => m.available);
      if (!available.length) {
        status = 'empty';
        emptyNote = wanted.length
          ? '该年度的月份目前不在可查询范围内，等数据发布后再来看看。'
          : '该年度还没有发布任何直播数据。';
        return;
      }
      // best effort：并发拉全部月块，单月失败不阻断其余月份
      const settled = await Promise.allSettled(
        available.map(async (m) => {
          // Month blocks take no release parameter: /api/month reads the current release itself
          // (the ?release= query expects the manifest release id, not this month block's revision).
          const r = await fetch(apiBase() + '/api/month/' + encodeURIComponent(m.id), { cache: 'default' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return { monthId: m.id, audioMonth: (await r.json()) as AudioMonth, error: null };
        }),
      );
      const loads: MonthLoadResult[] = settled.map((r, i) =>
        r.status === 'fulfilled'
          ? r.value
          : { monthId: available[i].id, audioMonth: null, error: r.reason instanceof Error ? r.reason.message : '加载失败' },
      );
      const next = buildAnnualReport({ year: resolvedYear, months: loads, manifestMonthIds });
      if (!next.loadedMonthIds.length) {
        status = 'error';
        error = '该年度数据暂时无法加载，请稍后重试。';
        return;
      }
      const missing = next.failedMonthIds.length + (wanted.length - available.length);
      notice = missing ? `部分月份暂未加载（已加载 ${next.loadedMonthIds.length}/${wanted.length} 个月）` : '';
      report = next;
      status = 'ready';
    } catch (e) {
      status = 'error';
      error = e instanceof Error ? e.message : '年度报告加载失败';
    }
  }

  onMount(() => {
    seasonal = reportEntryVisible(Math.floor(Date.now() / 1000));
    return () => clearTimeout(shareTimer);
  });
  $effect(() => {
    const target = year; // 路由切换年份时重取；首屏同样经由这里
    void load(target);
  });

  const maxMonthCount = $derived(report ? Math.max(1, ...report.perMonth.map((m) => m.clipCount ?? 0)) : 1);
  const barPx = (count: number) => Math.max(3, Math.round((count / maxMonthCount) * 96));
</script>

<svelte:head><title>{shownYear ?? ''} 年度报告 · 安允日记</title></svelte:head>

<div class="mx-auto max-w-3xl px-4 py-6 pb-24 sm:px-6">
  <a href="/" class="inline-flex items-center gap-1 text-xs opacity-60 transition hover:opacity-100">
    <ArrowLeft class="h-3.5 w-3.5" />返回时间线
  </a>

  <header class="relative mb-6 mt-4 overflow-hidden">
    <div class="relative z-10">
      {#if seasonal}
        <p class="festive-badge flex items-center gap-1.5 text-2xs tracking-[0.2em] text-accent">
          <Sparkles class="h-3.5 w-3.5" />跨年特别篇
        </p>
      {/if}
      <h1 class="mt-2 text-xl font-bold tracking-tight sm:text-2xl{seasonal ? ' festive-title' : ''}">{shownYear ?? ''} 年度报告</h1>
      <p class="mt-1 text-sm opacity-60">这一年，直播间里的歌。</p>
      {#if report?.firstSongLyric}
        <p class="mt-2 text-xs italic opacity-50">「{report.firstSongLyric}」</p>
      {/if}
      {#if seasonal}<FestiveEffects />{/if}
    </div>
  </header>

  {#if status === 'loading'}
    <div class="space-y-3" aria-busy="true" aria-label="正在生成年度报告">
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {#each [0, 1, 2, 3] as _, i (i)}
          <div class="h-20 animate-pulse rounded-lg border border-base-300 bg-base-200"></div>
        {/each}
      </div>
      <div class="h-40 animate-pulse rounded-lg border border-base-300 bg-base-200"></div>
      <div class="h-48 animate-pulse rounded-lg border border-base-300 bg-base-200"></div>
    </div>
  {:else if status === 'error'}
    <div class="rounded-lg border border-base-300 px-4 py-8 text-center">
      <p role="alert" class="text-sm">{error}</p>
      <button class="mt-3 rounded-full border border-accent px-4 py-1 text-sm text-accent transition hover:bg-base-200" onclick={() => void load(year)}>
        重试
      </button>
    </div>
  {:else if status === 'empty'}
    <div class="rounded-lg border border-base-300 px-4 py-10 text-center">
      <p class="text-sm">这一年还没有可展示的直播切片。</p>
      <p class="mt-1 text-xs opacity-60">{emptyNote || '等直播数据发布后再来看看。'}</p>
      <a href="/" class="mt-4 inline-block rounded-full border border-accent px-4 py-1 text-sm text-accent transition hover:bg-base-200">回到时间线</a>
    </div>
  {:else if report}
    {#if notice}
      <p role="status" class="mb-4 rounded-lg border border-base-300 px-3 py-2 text-xs opacity-70">{notice}</p>
    {/if}

    <section aria-label="年度数字" class="grid grid-cols-3 gap-3">
      <div class="rounded-lg border border-base-300 p-3">
        <p class="flex items-center gap-1 text-2xs opacity-60"><Disc3 class="h-3.5 w-3.5" />切片数</p>
        <p class="mt-1 text-xl font-bold tabular-nums">{report.totalClips}<span class="ml-0.5 text-xs font-normal opacity-60">首</span></p>
      </div>
      <div class="rounded-lg border border-base-300 p-3">
        <p class="flex items-center gap-1 text-2xs opacity-60"><Trophy class="h-3.5 w-3.5" />曲目数</p>
        <p class="mt-1 text-xl font-bold tabular-nums">{report.distinctTitles}<span class="ml-0.5 text-xs font-normal opacity-60">首</span></p>
      </div>
      <div class="rounded-lg border border-base-300 p-3">
        <p class="flex items-center gap-1 text-2xs opacity-60"><Clock class="h-3.5 w-3.5" />收录月份</p>
        <p class="mt-1 text-xl font-bold tabular-nums">{report.loadedMonthIds.length}<span class="ml-0.5 text-xs font-normal opacity-60">个月</span></p>
      </div>
    </section>

    {#if report.recordedSpan}
      {@const span = report.recordedSpan}
      <p class="mt-2 text-xs opacity-60">
        统计覆盖 {span.fromMonthId}{#if span.toMonthId !== span.fromMonthId}{' ~ '}{span.toMonthId}{/if}
      </p>
    {/if}

    <section aria-label="月度分布" class="mt-6">
      <h2 class="mb-2 text-sm font-semibold">月度分布</h2>
      <div class="rounded-lg border border-base-300 px-3 py-3">
        <div class="flex items-end gap-1 sm:gap-1.5">
          {#each report.perMonth as cell (cell.monthId)}
            {@const barLabel = cell.clipCount == null ? `${monthName(cell.monthId)}：数据未加载` : cell.clipCount === 0 ? `${monthName(cell.monthId)}：无切片` : `${monthName(cell.monthId)}：${cell.clipCount} 个切片`}
            <div class="flex min-w-0 flex-1 flex-col items-center gap-1">
              <div class="flex h-24 w-full items-end justify-center" role="img" aria-label={barLabel} title={barLabel}>
                {#if cell.clipCount == null}
                  <span class="h-[3px] w-full rounded-full {cell.inManifest ? 'bg-base-300' : 'bg-base-200'}"></span>
                {:else}
                  <span class="w-full rounded-t-sm bg-accent/80 transition-[height]" style:height="{barPx(cell.clipCount)}px"></span>
                {/if}
              </div>
              <span class="text-2xs {cell.clipCount == null ? 'opacity-30' : 'opacity-60'}">{Number(cell.monthId.slice(5))}</span>
            </div>
          {/each}
        </div>
        <p class="mt-2 text-2xs opacity-40">单位：月 · 柱高为当月切片数{#if report.failedMonthIds.length} · 灰色为未加载月份{/if}</p>
      </div>
    </section>

    {#if report.monthlyTopTitles.length}
      <section aria-label="月度冠军歌" class="mt-6">
        <h2 class="mb-2 text-sm font-semibold">月度冠军歌</h2>
        <ul class="divide-y divide-base-300 rounded-lg border border-base-300">
          {#each report.monthlyTopTitles as item (item.monthId)}
            <li class="flex items-center gap-2 px-3 py-2">
              <span class="w-8 shrink-0 text-2xs tabular-nums opacity-60">{monthName(item.monthId)}</span>
              <span class="h-2.5 w-2.5 shrink-0 rounded-full" style="background:hsl({hueOf(item.title)} var(--color-song-hue-sat) var(--color-song-hue-light))"></span>
              <span class="min-w-0 flex-1 truncate text-sm">{item.title}</span>
              <span class="shrink-0 text-2xs tabular-nums opacity-60">×{item.count}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <section aria-label="常唱曲目" class="mt-6">
      <h2 class="mb-2 text-sm font-semibold">常唱曲目 Top 10</h2>
      {#if report.topTitles.length}
        <ol class="space-y-1.5">
          {#each report.topTitles as item, i (item.title)}
            <li class="flex items-center gap-2 rounded-md border border-base-300 px-2.5 py-1.5">
              <span
                class="flex w-4 shrink-0 items-center justify-center rounded-full text-2xs tabular-nums {i === 0
                  ? 'bg-[#d4af37] text-white'
                  : i === 1
                    ? 'bg-[#a8a8b3] text-white'
                    : i === 2
                      ? 'bg-[#b87333] text-white'
                      : 'opacity-50'}">{i + 1}</span>
              <span class="h-2.5 w-2.5 shrink-0 rounded-full" style="background:hsl({hueOf(item.title)} var(--color-song-hue-sat) var(--color-song-hue-light))"></span>
              <span class="min-w-0 flex-1 truncate text-sm">{item.title}</span>
              <span class="shrink-0 text-xs tabular-nums opacity-60">×{item.count}</span>
            </li>
          {/each}
        </ol>
      {:else}
        <p class="text-xs opacity-60">暂无曲目数据</p>
      {/if}
    </section>

    <section aria-label="年度之最" class="mt-6">
      <h2 class="mb-2 text-sm font-semibold">年度之最</h2>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {#if report.earliestClip}
          {@const d = dateCard(report.earliestClip.startAt)}
          <div class="rounded-lg border border-base-300 p-3">
            <p class="flex items-center gap-1 text-2xs opacity-60"><Clock class="h-3.5 w-3.5" />最早的一首</p>
            <p class="mt-1 text-sm font-medium">{d.md} {d.wd}</p>
            <p class="mt-0.5 truncate text-xs opacity-60">{d.hm} · {report.earliestClip.title}</p>
          </div>
        {/if}
        {#if report.latestClip}
          {@const d = dateCard(report.latestClip.startAt)}
          <div class="rounded-lg border border-base-300 p-3">
            <p class="flex items-center gap-1 text-2xs opacity-60"><Clock class="h-3.5 w-3.5" />最晚的一首</p>
            <p class="mt-1 text-sm font-medium">{d.md} {d.wd}</p>
            <p class="mt-0.5 truncate text-xs opacity-60">{d.hm} · {report.latestClip.title}</p>
          </div>
        {/if}
        {#if report.longestClip}
          <div class="rounded-lg border border-base-300 p-3">
            <p class="flex items-center gap-1 text-2xs opacity-60"><Timer class="h-3.5 w-3.5" />最长的一首</p>
            <p class="mt-1 text-sm font-medium tabular-nums">{fmtDur(report.longestClip.duration)}</p>
            <p class="mt-0.5 truncate text-xs opacity-60">{report.longestClip.title}</p>
          </div>
        {/if}
      </div>
    </section>

    {#if report.longestStreak}
      <section aria-label="连唱纪录" class="mt-6">
        <h2 class="mb-2 text-sm font-semibold">连唱纪录</h2>
        <p class="rounded-lg border border-base-300 px-3 py-3 text-sm">
          同一首歌最多连唱 <span class="font-bold tabular-nums text-accent">{report.longestStreak.count}</span> 次 ——《{report.longestStreak.title}》
        </p>
      </section>
    {/if}

    <footer class="mt-8 flex flex-col items-center gap-2">
      <button
        class="flex items-center gap-1.5 rounded-full border border-base-300 px-4 py-1.5 text-sm transition hover:border-accent hover:text-accent"
        onclick={() => void shareReport()}
      >
        <Share2 class="h-4 w-4" />分享这份回顾
      </button>
      {#if shareState !== 'idle'}
        <p role="status" class="text-2xs opacity-60">{shareState === 'copied' ? '链接已复制' : '复制失败，请手动复制地址栏链接'}</p>
      {/if}
    </footer>
  {/if}
</div>

<style>
  .festive-title {
    background-image: linear-gradient(
      100deg,
      var(--color-base-content) 0%,
      var(--color-base-content) 38%,
      #e3b04b 50%,
      var(--color-base-content) 62%,
      var(--color-base-content) 100%
    );
    background-size: 240% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    color: transparent;
    animation: title-shine 6s ease-in-out infinite alternate;
  }
  @keyframes title-shine {
    0% {
      background-position: 130% 0;
    }
    100% {
      background-position: -30% 0;
    }
  }
  .festive-badge {
    animation: badge-glow 4.5s ease-in-out infinite;
  }
  @keyframes badge-glow {
    0%,
    100% {
      text-shadow: 0 0 0 transparent;
    }
    50% {
      text-shadow: 0 0 8px color-mix(in oklab, var(--color-accent) 45%, transparent);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .festive-title {
      background: none;
      -webkit-text-fill-color: unset;
      color: inherit;
      animation: none;
    }
    .festive-badge {
      animation: none;
    }
  }
</style>
