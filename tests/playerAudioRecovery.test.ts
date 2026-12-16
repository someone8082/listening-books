import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearBookAudioCache, getCachedAudio, putCachedAudio, type CachedAudioHit } from '../src/core/audioCache';
import * as audioCache from '../src/core/audioCache';
import { AudioPlaybackError, audioBackend } from '../src/core/audioBackend';
import { makeNarratorCharacter, resolveVoiceForLine } from '../src/core/characterBinding';
import { clearDiagnostics, getDiagnostics } from '../src/core/diagnostics';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { Chapter } from '../src/types/models';
import {
  computeSegmentCacheKey,
  loadChapter,
  pause as pausePlayer,
  planChapterSegments,
  play as playPlayer,
  playerEngine,
  setVoiceResolver,
} from '../src/state/player';
import { validWav } from './audioFixtures';

const bookId = 'player-recovery-book';
const narrator = makeNarratorCharacter(bookId, { presetVoice: '白桦' });
const book = {
  id: bookId,
  title: '播放恢复测试书',
  castMode: 'multi' as const,
  chapterCount: 2,
  importedAt: 0,
  totalChars: 16,
  lastChapterIndex: 0,
  lastLineIndex: 0,
  aiParsedChapters: 2,
};

const ch1: Chapter = {
  id: `${bookId}:0`,
  bookId,
  index: 0,
  title: '第一章',
  charCount: 5,
  lines: [{ id: 'l1', index: 0, text: '暮色四合。', speakerId: narrator.id, isDialogue: false }],
};
const ch2: Chapter = {
  id: `${bookId}:1`,
  bookId,
  index: 1,
  title: '第二章',
  charCount: 5,
  lines: [{ id: 'l2', index: 0, text: '长街无声。', speakerId: narrator.id, isDialogue: false }],
};
const otherBookChapter: Chapter = {
  id: 'other-book:0',
  bookId: 'other-book',
  index: 0,
  title: '别的书',
  charCount: 5,
  lines: [{ id: 'o1', index: 0, text: '他乡明月。', speakerId: narrator.id, isDialogue: false }],
};

const settings = { ...DEFAULT_SETTINGS, mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'test-key' } };
const resolver = (line: (typeof ch1.lines)[number]) =>
  resolveVoiceForLine({ book, characters: [narrator], clonedVoices: [], settings, line });

function segKey(): string {
  const { segments, plans } = planChapterSegments(ch1.lines, resolver);
  return computeSegmentCacheKey(plans[segments[0].startIndex], segments[0]);
}

beforeEach(async () => {
  clearDiagnostics();
  await clearBookAudioCache(bookId);
  playerEngine.loadChapter(ch1);
  setVoiceResolver(resolver);
});

afterEach(() => {
  pausePlayer();
  vi.restoreAllMocks();
});

describe('播放失败分类与异步回退取消（Batch 4.1.2 P1）', () => {
  it('播放被拒绝（permission / NotAllowedError）时不删除缓存，也不进入 decode_failed', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const spy = vi.spyOn(audioBackend, 'play').mockRejectedValue(new AudioPlaybackError('permission', 'denied'));

    playPlayer();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));

    expect(await getCachedAudio(key)).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    const events = getDiagnostics().map((e) => e.event);
    expect(events).not.toContain('player.audio.decode_failed');
  });

  it('interrupted 的播放失败不删除缓存', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const spy = vi.spyOn(audioBackend, 'play').mockRejectedValue(new AudioPlaybackError('interrupted', 'aborted'));
    playPlayer();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(await getCachedAudio(key)).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('备用缓存读取期间点击暂停 → 旧任务不得再调用 audioBackend.play', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockResolvedValue(undefined);
    let resolveAlt!: (v: CachedAudioHit) => void;
    const altPromise = new Promise<CachedAudioHit>((r) => {
      resolveAlt = r;
    });
    const altSpy = vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockReturnValue(altPromise);

    playPlayer();
    await vi.waitFor(() => expect(altSpy).toHaveBeenCalled());
    pausePlayer();
    resolveAlt({ entry: hit, source: 'native' });
    await new Promise((r) => setTimeout(r, 30));

    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(await getCachedAudio(key)).toBeTruthy();
  });

  it('备用缓存读取期间切换章节 → 旧章节不得恢复播放', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockResolvedValue(undefined);
    let resolveAlt!: (v: CachedAudioHit) => void;
    const altSpy = vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockReturnValue(
      new Promise((r) => {
        resolveAlt = r;
      }),
    );
    playPlayer();
    await vi.waitFor(() => expect(altSpy).toHaveBeenCalled());
    loadChapter(ch2);
    resolveAlt({ entry: hit, source: 'native' });
    await new Promise((r) => setTimeout(r, 30));
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it('备用缓存读取期间切换书籍 → 旧书不得打断新书播放', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockResolvedValue(undefined);
    let resolveAlt!: (v: CachedAudioHit) => void;
    const altSpy = vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockReturnValue(
      new Promise((r) => {
        resolveAlt = r;
      }),
    );
    playPlayer();
    await vi.waitFor(() => expect(altSpy).toHaveBeenCalled());
    loadChapter(otherBookChapter);
    resolveAlt({ entry: hit, source: 'native' });
    await new Promise((r) => setTimeout(r, 30));
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it('自然结束与中断的事件可区分：ended 只在自然结束记录', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const spy = vi.spyOn(audioBackend, 'play').mockImplementation(async (_blob, opts) => {
      opts.onPlaying?.();
      // 自然结束：resolve
    });
    playPlayer();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    let events = getDiagnostics().map((e) => e.event);
    expect(events).toContain('player.audio.requested');
    expect(events).toContain('player.audio.started');
    expect(events).toContain('player.audio.ended');

    clearDiagnostics();
    pausePlayer();
    playerEngine.loadChapter(ch1);
    const spy2 = vi.spyOn(audioBackend, 'play').mockRejectedValue(new AudioPlaybackError('interrupted', 'paused'));
    playPlayer();
    await vi.waitFor(() => expect(spy2).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    events = getDiagnostics().map((e) => e.event);
    expect(events).toContain('player.audio.interrupted');
    expect(events).not.toContain('player.audio.ended');
  });
});
