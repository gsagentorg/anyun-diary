<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { player, registerVideoElement, unregisterVideoElement, isVideoTrack } from '$lib/player.svelte.ts';

  let el = $state<HTMLVideoElement>();

  onMount(() => {
    if (el) registerVideoElement(el);
  });
  onDestroy(() => unregisterVideoElement());

  const track = $derived(player.track);
  const video = $derived(isVideoTrack(track));
</script>

<!-- 常驻挂载：元素在音频轨时隐藏，切到视频轨时由播放器内核接管切源，避免重建元素丢进度。 -->
<section
  class="relative overflow-hidden rounded-lg border border-base-300 bg-black"
  class:hidden={!video}
  aria-label="视频画面"
  data-video-surface
>
  <video
    bind:this={el}
    class="mx-auto block max-h-[60vh] w-full bg-black object-contain"
    playsinline
    preload="metadata"
  ></video>
  {#if video && player.loading}
    <div class="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden="true">
      <span class="h-10 w-10 animate-spin rounded-full border-2 border-white/80 border-t-transparent"></span>
    </div>
  {/if}
</section>