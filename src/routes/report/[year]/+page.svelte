<script lang="ts">
  import { page } from '$app/state';
  import AnnualReportView from '$lib/components/AnnualReportView.svelte';

  const raw = $derived(page.params.year ?? '');
  const valid = $derived(/^\d{4}$/.test(raw) && Number(raw) >= 2000 && Number(raw) <= 2100);
  const year = $derived(valid ? Number(raw) : null);
</script>

{#if valid}
  <AnnualReportView {year} />
{:else}
  <div class="mx-auto max-w-3xl px-4 py-16 text-center">
    <h1 class="text-lg font-bold">年份无效</h1>
    <p class="mt-1 text-sm opacity-60">年度报告的年份应为四位数字，例如 /report/2026。</p>
    <a href="/report" class="mt-4 inline-block rounded-full border border-accent px-4 py-1 text-sm text-accent transition hover:bg-base-200">查看本年度报告</a>
  </div>
{/if}
