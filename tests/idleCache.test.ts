import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBookCacheStat, clearBookAudioCache } from '../src/core/audioCache';
import { makeNarratorCharacter, resolveVoiceForLine } from '../src/core/characterBinding';
import { mimoTtsClient, type MimoAudioResult } from '../src/core/mimoTts';
import { idleCacheProgress, startIdleCache, stopIdleCache, type IdleCacheInput } from '../src/state/idleCache';
import { planChapterExportSegments, playerEngine, setVoiceResolver, synthesizeSegmentAudio } from '../src/state/player';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { Chapter, ClonedVoice } from '../src/types/models';

const voice: ClonedVoice = {
  id: 'voice-1', name: '测试克隆', gender: 'neutral', ageGroup: 'youth', tags: [],
  defaultStyle: '', mimeType: 'audio/wav', base64Data: 'UklGRg==',
  durationSec: 12, sizeBytes: 4, createdAt: 0,
};
const bookId = 'idle-cache-test';
const firstChapter: Chapter = {
  id: `${bookId}:0`, bookId, index: 0, title: '第一章', charCount: 10,
  lines: [
    { id: '1', index: 0, text: '夜色渐深。', speakerId: 'narrator', isDialogue: false },
    { id: '2', index: 1, text: '灯火亮起。', speakerId: 'narrator', isDialogue: false },
    { id: '3', index: 2, text: '……', speakerId: 'narrator', isDialogue: false, skip: true },
  ],
};
const secondChapter: Chapter = {
  id: `${bookId}:1`, bookId, index: 1, title: '第二章', charCount: 5,
  lines: [{ id: '4', index: 0, text: '天亮了。', speakerId: 'narrator', isDialogue: false }],
};
const input: IdleCacheInput = {
  book: { id: bookId, title: '测试小说', castMode: 'multi', chapterCount: 2, importedAt: 0,
    totalChars: 15, lastChapterIndex: 0, lastLineIndex: 0, aiParsedChapters: 0 },
  chapters: [firstChapter, secondChapter],
  characters: [makeNarratorCharacter(bookId, { clonedVoiceId: voice.id })],
  clonedVoices: [voice],
  settings: { ...DEFAULT_SETTINGS, mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'test-only' } },
};
const bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
const audio: MimoAudioResult = {
  bytes, mimeType: 'audio/mpeg', blob: new Blob([bytes]), model: input.settings.mimo.cloneModel,
};

beforeEach(async () => {
  await clearBookAudioCache(bookId);
  playerEngine.loadChapter(firstChapter);
  setVoiceResolver((line) => resolveVoiceForLine({ ...input, line }));
});

afterEach(async () => {
  await stopIdleCache();
  playerEngine.pause();
  vi.restoreAllMocks();
});

describe('闲时缓存', () => {
  it('按指定章节合并并缓存克隆音频，导出与重跑均命中同一份音频', async () => {
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(audio);
    const selection = { ...input, chapters: [firstChapter] };
    startIdleCache(selection);
    await vi.waitFor(() => expect(idleCacheProgress.get()?.status).toBe('done'));

    expect(synthesize).toHaveBeenCalledOnce();
    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({
      mode: 'mimo_clone', priority: 'batch', text: '夜色渐深。灯火亮起。',
    });
    expect(playerEngine.getSnapshot().status).toBe('idle');
    expect(idleCacheProgress.get()).toMatchObject({ total: 2, ready: 2, hits: 0 });
    expect((await getBookCacheStat(bookId)).count).toBe(1);

    const [segment] = planChapterExportSegments(firstChapter);
    const exported = await synthesizeSegmentAudio(segment, new AbortController().signal);
    expect(exported).toMatchObject({ cached: true, bytes });

    startIdleCache(selection);
    await vi.waitFor(() => expect(idleCacheProgress.get()).toMatchObject({ status: 'done', hits: 2 }));
    expect(synthesize).toHaveBeenCalledOnce();
  });

  it('在播放开始时取消冷却中的任务，保留先前写入的段', async () => {
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize')
      .mockResolvedValueOnce(audio)
      .mockImplementationOnce((request) => {
        request.onRateLimitCooldown?.(10, 1);
        return new Promise((_, reject) => {
          request.signal?.addEventListener('abort', () => reject(new DOMException('已取消', 'AbortError')), { once: true });
        });
      });
    startIdleCache(input);
    await vi.waitFor(() => expect(idleCacheProgress.get()?.cooldownUntil).toBeGreaterThan(Date.now()));
    playerEngine.play();
    await vi.waitFor(() => expect(idleCacheProgress.get()).toMatchObject({ status: 'stopped', ready: 2, cooldownUntil: 0 }));

    expect(synthesize.mock.calls[1]?.[0].signal?.aborted).toBe(true);
    expect((await getBookCacheStat(bookId)).count).toBe(1);
    expect(playerEngine.getSnapshot().lineIndex).toBe(0);
  });

  it('仅绑定系统语音时明确提示，没有外部合成请求', async () => {
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize');
    const characters = input.characters.map((character) => ({ ...character, engine: 'system_tts' as const }));
    startIdleCache({ ...input, characters });
    await vi.waitFor(() => expect(idleCacheProgress.get()).toMatchObject({ status: 'error', offline: 3, ready: 0 }));
    expect(synthesize).not.toHaveBeenCalled();
  });
});
