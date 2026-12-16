<script lang="ts">
  import Sheet from './Sheet.svelte';
  import {
    cloudLogout,
    cloudLogin,
    cloudPushNow,
    cloudRestoreNow,
    cloudSync,
    isCloudSyncBusy,
  } from '$lib/cloud-sync.svelte';

  let { open = $bindable(false), onClose }: { open: boolean; onClose: () => void } = $props();
  let busy = $state(false);

  function stamp(value: number | null): string {
    return value ? new Date(value).toLocaleString('zh-CN') : '—';
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    try {
      await action();
    } finally {
      busy = false;
    }
  }

  const waiting = $derived(busy || isCloudSyncBusy());
</script>

<Sheet side="right" title="跨设备同步" {open} {onClose}>
  <div class="flex flex-col gap-4 text-sm">
    <p class="text-xs leading-relaxed opacity-70">
      通过 SlotSync 在不同设备的浏览器之间同步播放队列、当前曲目与进度。恢复时保持暂停，不会自动出声；歌词由各端按目录自行补齐。
    </p>

    {#if cloudSync.auth === 'authenticated'}
      <div class="rounded-lg border border-base-300 p-3">
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium">已开启同步</span>
          <span class="text-xs opacity-60">{cloudSync.pending ? '有待同步改动' : '已同步'}</span>
        </div>
        <p class="mt-2 text-xs opacity-70">上次同步：{stamp(cloudSync.lastSyncedAt)}</p>
        <p class="mt-1 text-xs opacity-70">云端队列：{cloudSync.hasRemoteQueue ? '已有' : '暂无'}</p>
      </div>
      <div class="flex flex-col gap-2">
        <button
          type="button"
          class="rounded-full border border-accent px-4 py-1.5 text-sm transition hover:opacity-90 disabled:opacity-50"
          disabled={waiting}
          onclick={() => run(cloudPushNow)}
        >
          上传当前播放状态
        </button>
        <button
          type="button"
          class="rounded-full border border-base-300 px-4 py-1.5 text-sm transition hover:border-accent disabled:opacity-50"
          disabled={waiting}
          onclick={() => run(cloudRestoreNow)}
        >
          从云端恢复（保持暂停）
        </button>
        <button
          type="button"
          class="rounded-full border border-base-300 px-4 py-1.5 text-sm opacity-70 transition hover:opacity-100 disabled:opacity-50"
          disabled={busy}
          onclick={() => run(cloudLogout)}
        >
          退出同步
        </button>
      </div>
    {:else}
      <div class="rounded-lg border border-base-300 p-3 text-xs leading-relaxed opacity-80">
        {#if cloudSync.auth === 'expired'}
          登录已过期。重新登录后将继续同步；本地播放状态不会丢失。
        {:else}
          尚未登录。登录使用 SlotSync 授权页，anyun-diary 不保存账号或密码。
        {/if}
      </div>
      <button
        type="button"
        class="rounded-full border border-accent bg-accent px-4 py-1.5 text-sm text-base-100 transition hover:opacity-90 disabled:opacity-50"
        disabled={waiting}
        onclick={() => run(cloudLogin)}
      >
        {cloudSync.auth === 'expired' ? '重新登录' : '登录并开启同步'}
      </button>
    {/if}

    {#if cloudSync.error}<p role="alert" class="text-xs text-warning">{cloudSync.error}</p>{/if}
    {#if cloudSync.notice}<p role="status" class="text-xs opacity-70">{cloudSync.notice}</p>{/if}
  </div>
</Sheet>
