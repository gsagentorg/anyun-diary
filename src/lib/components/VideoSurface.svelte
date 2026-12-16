<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { player, registerVideoElement, unregisterVideoElement, isVideoTrack } from '$lib/player.svelte.ts';
  import { dateCard } from '$lib/types';

  let el = $state<HTMLVideoElement>();

  onMount(() => {
    if (el) registerVideoElement(el);
  });
  onDestroy(() => unregisterVideoElement());

  const track = $derived(player.track);
  const video = $derived(isVideoTrack(track));
  const info = $derived.by(() => {
    if (!track || track.audio.startAt == null) return '';
    const card = dateCard(track.audio.startAt);
    const duration = track.audio.duration ? Math.round(track.audio.duration) + 's · ' : '';
    return `${duration}${card.md} ${card.wd} ${card.hm}`;
  });
</script>

<!-- 常驻挂载：元素在音频轨时隐藏，切到视频轨时由播放器内核接管切源，避免重建元素丢进度。 -->
<section
  class="overflow-hidden rounded-lg border border-base-300 bg-black"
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
  {#if video && info}
    <p class="bg-base-100 px-3 py-1.5 text-2xs opacity-60">{track?.audio.title} · {info}</p>
  {/if}
</section>