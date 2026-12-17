import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearBookAudioCache, getCachedAudio, putCachedAudio, type CachedAudioHit } from '../src/core/audioCache';
import * as audioCache from '../src/core/audioCache';
import { AudioPlaybackError, audioBackend } from '../src/core/audioBackend';
import * as audioBackendCore from '../src/core/audioBackend';
import { makeCharacterProfile, makeNarratorCharacter, resolveVoiceForLine } from '../src/core/characterBinding';
import { clearDiagnostics, getDiagnostics } from '../src/core/diagnostics';
import {
  registerNativeIdleCacheBridgeForTest,
  type NativeIdleCacheBridge,
} from '../src/core/nativeIdleCache';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { Chapter } from '../src/types/models';
import * as playerActions from '../src/state/player';
import {
  computeSegmentCacheKey,
  loadChapter,
  pause as pausePlayer,
  planChapterSegments,
  play as playPlayer,
  playerEngine,
  setVoiceResolver,
} from '../src/state/player';
import { mimoTtsClient } from '../src/core/mimoTts';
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

const hero = { ...makeCharacterProfile(bookId, '乔南', 1), engine: 'mimo_preset' as const, presetVoice: '苏打' };
const chTwo: Chapter = {
  id: `${bookId}:two`,
  bookId,
  index: 2,
  title: '第二章',
  charCount: 10,
  lines: [
    { id: 't1', index: 0, text: '暮色四合。', speakerId: narrator.id, isDialogue: false },
    { id: 't2', index: 1, text: '长街无声。', speakerId: hero.id, isDialogue: false },
  ],
};
const resolver2 = (line: (typeof chTwo.lines)[number]) =>
  resolveVoiceForLine({ book, characters: [narrator, hero], clonedVoices: [], settings, line });

function segKey(): string {
  const { segments, plans } = planChapterSegments(ch1.lines, resolver);
  return computeSegmentCacheKey(plans[segments[0].startIndex], segments[0]);
}

type ForceLineAudioOptions = {
  cacheMode: 'preview' | 'replace';
  signal?: AbortSignal;
};

type ForceLineAudio = (
  line: (typeof ch1.lines)[number],
  options: ForceLineAudioOptions,
) => Promise<{ key: string; bytes: Uint8Array; mimeType: 'audio/wav' | 'audio/mpeg'; cacheUpdated: boolean }>;

function getForceLineAudio(): ForceLineAudio {
  return (playerActions as unknown as { forceSynthesizeLineAudio: ForceLineAudio }).forceSynthesizeLineAudio;
}

function mimoAudio(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    bytes,
    mimeType: 'audio/wav' as const,
    blob: new Blob([copy.buffer as ArrayBuffer], { type: 'audio/wav' }),
    model: 'test-model',
  };
}

beforeEach(async () => {
  clearDiagnostics();
  await clearBookAudioCache(bookId);
  playerEngine.loadChapter(ch1);
  setVoiceResolver(resolver);
});

afterEach(() => {
  pausePlayer();
  registerNativeIdleCacheBridgeForTest(null);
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

  it('备用音频成功播放后，清理 IndexedDB 坏副本失败只告警，下一段仍播放', async () => {
    const { segments, plans } = planChapterSegments(chTwo.lines, resolver2);
    const k1 = computeSegmentCacheKey(plans[segments[0].startIndex], segments[0]);
    const k2 = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    await putCachedAudio({ key: k1, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    await putCachedAudio({ key: k2, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit1 = (await getCachedAudio(k1))!;

    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
      })
      .mockImplementation(async (_blob, opts) => {
        opts.onPlaying?.();
      });
    vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockResolvedValue({ entry: hit1, source: 'native' });
    vi.spyOn(audioCache, 'deleteIndexedDbCachedAudioOnly').mockRejectedValue(new Error('idb delete failed'));

    playerEngine.loadChapter(chTwo);
    setVoiceResolver(resolver2);
    playPlayer();
    await vi.waitFor(() => expect(playSpy.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 30));

    const events = getDiagnostics().map((e) => e.event);
    expect(events).toContain('player.cache.cleanup_failed');
    expect(events).not.toContain('player.speak.failed');
  });

  it('R06：真实原生 bridge.deleteCachedAudio 失败时记录一次 cleanup_failed 且继续播放下一句', async () => {
    const { segments, plans } = planChapterSegments(chTwo.lines, resolver2);
    const k1 = computeSegmentCacheKey(plans[segments[0].startIndex], segments[0]);
    const k2 = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    await putCachedAudio({ key: k1, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    await putCachedAudio({ key: k2, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const entry1 = (await getCachedAudio(k1))!;
    const entry2 = (await getCachedAudio(k2))!;

    const deleteCachedAudioMock = vi.fn().mockRejectedValue(new Error('native io delete failed'));
    const fakeBridge = {
      deleteCachedAudio: deleteCachedAudioMock,
      readCachedAudio: vi.fn().mockResolvedValue({ found: false }),
      hasCachedAudioBatch: vi.fn().mockResolvedValue(new Set<string>()),
      getCacheStats: vi.fn().mockResolvedValue({ count: 0, sizeBytes: 0 }),
    } as unknown as NativeIdleCacheBridge;
    registerNativeIdleCacheBridgeForTest(fakeBridge);

    vi.spyOn(audioCache, 'getCachedAudioWithSource')
      .mockResolvedValueOnce({ entry: entry1, source: 'native' })
      .mockResolvedValueOnce({ entry: entry2, source: 'indexeddb' });
    vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockResolvedValueOnce({
      entry: entry1,
      source: 'indexeddb',
    });
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
      })
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
      });

    playerEngine.loadChapter(chTwo);
    setVoiceResolver(resolver2);
    playPlayer();
    await vi.waitFor(() => expect(playSpy.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 30));

    expect(deleteCachedAudioMock).toHaveBeenCalledTimes(1);
    expect(deleteCachedAudioMock).toHaveBeenCalledWith(k1);
    const cleanupEvents = getDiagnostics().filter((e) => e.event === 'player.cache.cleanup_failed');
    expect(cleanupEvents).toHaveLength(1);
    expect(getDiagnostics().map((e) => e.event)).not.toContain('player.speak.failed');
    expect(getDiagnostics().filter((e) => e.event === 'player.audio.ended')).toHaveLength(2);
  });

  it('R04-B + R07：通过格式检查但在解码失败后切换备用源、播完并清理损坏副本且产出完整诊断序列', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const wavB64 = Buffer.from(validWav(16)).toString('base64');
    const fakeBridge = {
      readCachedAudio: vi.fn().mockResolvedValue({
        found: true,
        key,
        bookId,
        mimeType: 'audio/wav',
        sizeBytes: 60,
        createdAt: Date.now(),
        base64: wavB64,
      }),
      deleteCachedAudio: vi.fn().mockResolvedValue(undefined),
      hasCachedAudioBatch: vi.fn().mockResolvedValue(new Set([key])),
      getCacheStats: vi.fn().mockResolvedValue({ count: 1, sizeBytes: 60 }),
    } as unknown as NativeIdleCacheBridge;
    registerNativeIdleCacheBridgeForTest(fakeBridge);

    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'header valid but decode failed'))
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
      });

    playPlayer();
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 30));

    // IndexedDB 坏副本已被删除，原生副本保留
    expect(fakeBridge.deleteCachedAudio).not.toHaveBeenCalled();
    const events = getDiagnostics().map((e) => e.event);
    expect(events).toContain('player.cache.lookup');
    expect(events).toContain('player.cache.hit');
    expect(events).toContain('player.audio.requested');
    expect(events).toContain('player.audio.decode_failed');
    expect(events).toContain('player.audio.fallback');
    expect(events).toContain('player.audio.started');
    expect(events).toContain('player.audio.ended');
    expect(events).not.toContain('player.cache.cleanup_failed');
  });

  it('R05：备用音频播放期间切书 → 记录 interrupted，不重试其它回退，不删缓存', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    let rejectAlt!: (e: unknown) => void;
    const altPlay = new Promise<void>((_res, rej) => {
      rejectAlt = rej;
    });
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
        return altPlay;
      });
    vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockResolvedValue({ entry: hit, source: 'native' });

    playPlayer();
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2), { timeout: 3000 });
    loadChapter(otherBookChapter);
    rejectAlt(new AudioPlaybackError('interrupted', 'book-changed'));
    await new Promise((r) => setTimeout(r, 30));
    const events = getDiagnostics().map((e) => e.event);
    expect(events).toContain('player.audio.interrupted');
    expect(events).not.toContain('player.audio.ended');
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(await getCachedAudio(key)).toBeTruthy();
  });

  it('备用音频播放期间暂停 → 记录 interrupted，且不重试其它回退', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    let rejectAlt!: (e: unknown) => void;
    const altPlay = new Promise<void>((_res, rej) => {
      rejectAlt = rej;
    });
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
        return altPlay;
      });
    vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockResolvedValue({ entry: hit, source: 'native' });

    playPlayer();
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2), { timeout: 3000 });
    pausePlayer();
    rejectAlt(new AudioPlaybackError('interrupted', 'paused'));
    await new Promise((r) => setTimeout(r, 30));

    const events = getDiagnostics().map((e) => e.event);
    expect(events).toContain('player.audio.interrupted');
    expect(events).not.toContain('player.audio.ended');
    expect(playSpy).toHaveBeenCalledTimes(2);
  });

  it('备用音频播放期间切章 → 记录 interrupted，不重试其它回退', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    let rejectAlt!: (e: unknown) => void;
    const altPlay = new Promise<void>((_res, rej) => {
      rejectAlt = rej;
    });
    const playSpy = vi
      .spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', 'decode failed'))
      .mockImplementationOnce(async (_blob, opts) => {
        opts.onPlaying?.();
        return altPlay;
      });
    vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockResolvedValue({ entry: hit, source: 'native' });

    playPlayer();
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2), { timeout: 3000 });
    loadChapter(ch2);
    rejectAlt(new AudioPlaybackError('interrupted', 'chapter-changed'));
    await new Promise((r) => setTimeout(r, 30));
    expect(getDiagnostics().map((e) => e.event)).toContain('player.audio.interrupted');
    expect(playSpy).toHaveBeenCalledTimes(2);
  });

  it('备用音频自身再次解码失败 → 最多回退一次，不再重试', async () => {
    const key = segKey();
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    const hit = (await getCachedAudio(key))!;
    const playSpy = vi.spyOn(audioBackend, 'play').mockRejectedValue(new AudioPlaybackError('decode', 'decode failed'));
    vi.spyOn(audioCache, 'getAlternateCachedAudioSource').mockResolvedValue({ entry: hit, source: 'native' });

    playPlayer();
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 30));
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(getDiagnostics().filter((e) => e.event === 'player.audio.decode_failed').length).toBeGreaterThanOrEqual(2);
    expect(getDiagnostics().map((e) => e.event)).not.toContain('player.cache.cleanup_failed');
  });
});

describe('逐句强制合成与缓存替换', () => {
  it('即使正常缓存键已有旧音频，也发起新请求并替换为有效新音频', async () => {
    const key = segKey();
    const oldBytes = validWav(16);
    const newBytes = validWav(16);
    newBytes[44] = 9;
    await putCachedAudio({ key, bookId, bytes: oldBytes, mimeType: 'audio/wav' });
    const validate = vi.spyOn(audioBackendCore, 'validateAudioBlobPlayable').mockResolvedValue(undefined);
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(mimoAudio(newBytes));
    const getInFlightCacheKey = vi.fn().mockResolvedValue({ cacheKey: key });
    const deleteCachedAudio = vi.fn(async (nativeKey: string) => {
      expect(nativeKey).toBe(key);
      const committed = await getCachedAudio(key);
      expect([...new Uint8Array(await committed!.blob.arrayBuffer())]).toEqual([...newBytes]);
    });
    registerNativeIdleCacheBridgeForTest({ getInFlightCacheKey, deleteCachedAudio } as unknown as NativeIdleCacheBridge);

    const result = await getForceLineAudio()(ch1.lines[0], { cacheMode: 'replace' });

    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(getInFlightCacheKey).not.toHaveBeenCalled();
    expect(deleteCachedAudio).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({ text: ch1.lines[0].text, priority: 'preview' });
    expect(result).toMatchObject({ key, cacheUpdated: true });
    expect([...new Uint8Array(await (await getCachedAudio(key))!.blob.arrayBuffer())]).toEqual([...newBytes]);
  });

  it('模型返回非法音频时拒绝替换并保留原缓存', async () => {
    const key = segKey();
    const oldBytes = validWav(16);
    await putCachedAudio({ key, bookId, bytes: oldBytes, mimeType: 'audio/wav' });
    vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(mimoAudio(new Uint8Array([1, 2, 3])));

    await expect(getForceLineAudio()(ch1.lines[0], { cacheMode: 'replace' })).rejects.toThrow(/音频/);

    expect([...new Uint8Array(await (await getCachedAudio(key))!.blob.arrayBuffer())]).toEqual([...oldBytes]);
  });

  it('强制试听绕过旧缓存但不覆盖缓存', async () => {
    const key = segKey();
    const oldBytes = validWav(16);
    const previewBytes = validWav(16);
    previewBytes[44] = 11;
    await putCachedAudio({ key, bookId, bytes: oldBytes, mimeType: 'audio/wav' });
    vi.spyOn(audioBackendCore, 'validateAudioBlobPlayable').mockResolvedValue(undefined);
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(mimoAudio(previewBytes));

    const result = await getForceLineAudio()(ch1.lines[0], { cacheMode: 'preview' });

    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(result.cacheUpdated).toBe(false);
    expect([...result.bytes]).toEqual([...previewBytes]);
    expect([...new Uint8Array(await (await getCachedAudio(key))!.blob.arrayBuffer())]).toEqual([...oldBytes]);
  });

  it('同一正常键已有前台合成在途时，强制重合成仍独立发起请求', async () => {
    let resolvePlayback!: (value: ReturnType<typeof mimoAudio>) => void;
    const playbackPending = new Promise<ReturnType<typeof mimoAudio>>((resolve) => {
      resolvePlayback = resolve;
    });
    const freshBytes = validWav(16);
    freshBytes[44] = 13;
    const synthesize = vi
      .spyOn(mimoTtsClient, 'synthesize')
      .mockReturnValueOnce(playbackPending)
      .mockResolvedValueOnce(mimoAudio(freshBytes));
    vi.spyOn(audioBackendCore, 'validateAudioBlobPlayable').mockResolvedValue(undefined);
    const playSpy = vi.spyOn(audioBackend, 'play').mockResolvedValue(undefined);

    playPlayer();
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    const result = await getForceLineAudio()(ch1.lines[0], { cacheMode: 'replace' });

    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(result.cacheUpdated).toBe(true);
    expect([...new Uint8Array(await (await getCachedAudio(segKey()))!.blob.arrayBuffer())]).toEqual([...freshBytes]);

    resolvePlayback(mimoAudio(oldPlaybackBytes()));
    await vi.waitFor(() => expect(playSpy).toHaveBeenCalled(), { timeout: 3000 });
    expect([...new Uint8Array(await (await getCachedAudio(segKey()))!.blob.arrayBuffer())]).toEqual([...freshBytes]);
    expect([...new Uint8Array(await playSpy.mock.calls[0]![0].arrayBuffer())]).toEqual([...freshBytes]);
    pausePlayer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect([...new Uint8Array(await (await getCachedAudio(segKey()))!.blob.arrayBuffer())]).toEqual([...freshBytes]);
  });

  it('真实媒体预检失败时保留原缓存', async () => {
    const key = segKey();
    const oldBytes = validWav(16);
    await putCachedAudio({ key, bookId, bytes: oldBytes, mimeType: 'audio/wav' });
    vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(mimoAudio(validWav(16)));
    vi.spyOn(audioBackendCore, 'validateAudioBlobPlayable').mockRejectedValue(
      new AudioPlaybackError('decode', 'detached media decode failed'),
    );

    await expect(getForceLineAudio()(ch1.lines[0], { cacheMode: 'replace' })).rejects.toMatchObject({
      kind: 'decode',
    });

    expect([...new Uint8Array(await (await getCachedAudio(key))!.blob.arrayBuffer())]).toEqual([...oldBytes]);
  });
});

function oldPlaybackBytes(): Uint8Array {
  return validWav(16);
}
