import { trackKeyOf } from './playlist-core';
import { lyricsFingerprint } from './lyrics';
import type { PlaybackAudio } from './types';

/** 随机播放的同名处理：同名只算一首 / 同名且同词只算一首 / 每首独立。 */
export type SameTitleMode = 'title' | 'title-lyrics' | 'track';

export const SAME_TITLE_MODES: readonly { id: SameTitleMode; label: string; hint: string }[] = [
  { id: 'title', label: '同名只算一首', hint: '同名不同词也只算一首，播过就不再抽' },
  { id: 'title-lyrics', label: '同名且同词只算一首', hint: '同名且歌词相同（无歌词也算同词）才只算一首' },
  { id: 'track', label: '每首独立', hint: '每条队列项分别计一首，同名同词也可再次抽到' },
];

export function isSameTitleMode(value: unknown): value is SameTitleMode {
  return value === 'title' || value === 'title-lyrics' || value === 'track';
}

/** 三态循环：同名只算一首 → 同名且同词只算一首 → 每首独立 → 同名只算一首 */
export function nextSameTitleMode(mode: SameTitleMode): SameTitleMode {
  if (mode === 'title') return 'title-lyrics';
  if (mode === 'title-lyrics') return 'track';
  return 'title';
}

export function sameTitleModeLabel(mode: SameTitleMode): string {
  return SAME_TITLE_MODES.find((m) => m.id === mode)?.label ?? '同名只算一首';
}

/** 旧版两个开关（dedupByName / shuffleSkipSameTitle）到三态的兼容映射。 */
export function sameTitleModeFromLegacy(dedupByName: boolean, skipSameTitle: boolean): SameTitleMode {
  if (dedupByName) return 'title';
  return skipSameTitle ? 'title-lyrics' : 'track';
}

/** 曲目身份 key：同名按标题、同词按 标题+歌词指纹（“无歌词”也是指纹的一种）、独立按队列项。 */
export function sameTitleTrackKey(mode: SameTitleMode, clip: PlaybackAudio, queueEntryId: string): string {
  if (mode === 'title') return trackKeyOf(clip);
  if (mode === 'title-lyrics') return `L:${clip.title}#${lyricsFingerprint(clip)}`;
  return `Q:${queueEntryId}`;
}
