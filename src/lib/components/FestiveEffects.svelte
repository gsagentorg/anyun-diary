<script lang="ts">
  import { onMount } from 'svelte';
  import { Sparkles } from 'lucide-svelte';
  import { newYearCountdown, type NewYearCountdown } from '$lib/report-domain';

  interface Particle {
    left: number;
    delay: number;
    duration: number;
    width: number;
    height: number;
    sway: number;
    rotate: number;
    color: string;
  }

  let particles = $state<Particle[]>([]);
  let countdown = $state<NewYearCountdown | null>(null);

  const pad = (n: number) => String(n).padStart(2, '0');
  const targetYear = $derived(
    countdown ? new Date((countdown.targetEpoch + 8 * 3600) * 1000).getUTCFullYear() : null,
  );

  onMount(() => {
    // 固定种子：每次进入页面粒子分布略有变化但一次会话内稳定
    let seed = 20261231 + Math.floor(Date.now() / 60000) % 97;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const palette = ['var(--color-accent)', 'var(--color-accent)', 'var(--color-accent)', '#e3b04b', '#e3b04b', '#e0608e'];
    particles = Array.from({ length: 24 }, () => ({
      left: rnd() * 100,
      delay: -rnd() * 10,
      duration: 7 + rnd() * 6,
      width: 4 + rnd() * 4,
      height: 7 + rnd() * 7,
      sway: (rnd() - 0.5) * 60,
      rotate: 180 + rnd() * 540,
      color: palette[Math.floor(rnd() * palette.length)],
    }));
    const tick = () => {
      countdown = newYearCountdown(Math.floor(Date.now() / 1000));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  });
</script>

{#if particles.length}
  <div class="festive-layer" aria-hidden="true">
    {#each particles as p, i (i)}
      <span
        class="confetti"
        style="left:{p.left}%;animation-delay:{p.delay}s;animation-duration:{p.duration}s;width:{p.width}px;height:{p.height}px;--sway:{p.sway}px;--rot:{p.rotate}deg;background:{p.color}"
      ></span>
    {/each}
  </div>
{/if}

{#if countdown?.visible}
  {#if countdown.greeting}
    <p class="festive-greeting mt-2 inline-flex items-center gap-1 rounded-full border border-accent px-2.5 py-0.5 text-2xs text-accent">
      <Sparkles class="h-3 w-3" /> 新年快乐
    </p>
  {:else}
    <p class="mt-2 flex flex-wrap items-center gap-1 text-2xs text-accent">
      <Sparkles class="h-3 w-3 shrink-0" />
      <span>距 {targetYear} 元旦还有</span>
      <span class="tabular-nums">{countdown.days} 天 {pad(countdown.hours)}:{pad(countdown.minutes)}:{pad(countdown.seconds)}</span>
    </p>
  {/if}
{/if}

<style>
  .festive-layer {
    position: absolute;
    inset: 0;
    overflow: hidden;
    pointer-events: none;
    z-index: 0;
  }
  .confetti {
    position: absolute;
    top: -8%;
    border-radius: 1px;
    opacity: 0;
    animation-name: confetti-fall;
    animation-timing-function: linear;
    animation-iteration-count: infinite;
  }
  @keyframes confetti-fall {
    0% {
      top: -8%;
      transform: translateX(0) rotate(0deg);
      opacity: 0;
    }
    8% {
      opacity: 0.85;
    }
    50% {
      transform: translateX(var(--sway)) rotate(calc(var(--rot) * 0.5));
    }
    100% {
      top: 104%;
      transform: translateX(calc(var(--sway) * -0.5)) rotate(var(--rot));
      opacity: 0;
    }
  }
  .festive-greeting {
    animation: greeting-glow 2.4s ease-in-out infinite;
  }
  @keyframes greeting-glow {
    0%,
    100% {
      box-shadow: 0 0 0 0 color-mix(in oklab, var(--color-accent) 0%, transparent);
    }
    50% {
      box-shadow: 0 0 10px 0 color-mix(in oklab, var(--color-accent) 35%, transparent);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .confetti {
      display: none;
    }
    .festive-greeting {
      animation: none;
    }
  }
</style>
