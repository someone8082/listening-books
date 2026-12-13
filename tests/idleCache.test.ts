import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDiagnostics, getDiagnostics } from '../src/core/diagnostics';
import { getBookCacheStat, clearBookAudioCache } from '../src/core/audioCache';
import { makeNarratorCharacter, resolveVoiceForLine } from '../src/core/characterBinding';
import { defaultHttpTransport, resetNativeSlotsForTest } from '../src/core/httpClient';
import { MimoNetworkError, MimoTtsClient, mimoTtsClient, type MimoAudioResult } from '../src/core/mimoTts';
import {
  analyzeIdleCacheChapters,
  classifyIdleCacheError,
  idleCacheProgress,
  loadPersistedIdleQueue,
  resetIdleCacheForTest,
  resumeIdleCache,
  startIdleCache,
  stopIdleCache,
  type IdleCacheInput,
} from '../src/state/idleCache';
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
  clearDiagnostics();
  resetIdleCacheForTest();
  await clearBookAudioCache(bookId);
  playerEngine.loadChapter(firstChapter);
  setVoiceResolver((line) => resolveVoiceForLine({ ...input, line }));
});

afterEach(async () => {
  await stopIdleCache();
  resetIdleCacheForTest();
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

  it('运行中可直接追加新章节到同一条队列并自动去重，不中断当前合成', async () => {
    let releaseFirst: (res: MimoAudioResult) => void = () => {};
    const synthesize = vi
      .spyOn(mimoTtsClient, 'synthesize')
      .mockImplementationOnce(
        () =>
          new Promise<MimoAudioResult>((resolve) => {
            releaseFirst = resolve;
          }),
      )
      .mockResolvedValue(audio);

    startIdleCache({ ...input, chapters: [firstChapter] });
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));

    // 运行中途追加包含重复第 1 章与新第 2 章
    const appended = startIdleCache({ ...input, chapters: [firstChapter, secondChapter] });
    expect(appended).toEqual({ addedCount: 1, skippedDuplicates: 1 });
    expect(idleCacheProgress.get()?.chapterCount).toBe(2);

    releaseFirst(audio);
    await vi.waitFor(() => expect(idleCacheProgress.get()?.status).toBe('done'));
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(idleCacheProgress.get()).toMatchObject({
      status: 'done',
      ready: 3,
      cacheableTotal: 3,
      chapterCount: 2,
    });
    expect(loadPersistedIdleQueue()).toBeNull();
  });

  it('在播放开始时暂停队列、释放冷却并保留剩余待办与已写入音频，暂停播放后可继续缓存', async () => {
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize')
      .mockResolvedValueOnce(audio)
      .mockImplementationOnce((request) => {
        request.onRateLimitCooldown?.(10, 1);
        return new Promise((_, reject) => {
          request.signal?.addEventListener('abort', () => reject(new DOMException('已取消', 'AbortError')), { once: true });
        });
      })
      .mockResolvedValueOnce(audio);
    startIdleCache(input);
    await vi.waitFor(() => expect(idleCacheProgress.get()?.cooldownUntil).toBeGreaterThan(Date.now()));
    playerEngine.play();
    await vi.waitFor(() =>
      expect(idleCacheProgress.get()).toMatchObject({
        status: 'paused',
        phase: 'paused',
        ready: 2,
        cooldownUntil: 0,
      }),
    );

    expect(synthesize.mock.calls[1]?.[0].signal?.aborted).toBe(true);
    expect((await getBookCacheStat(bookId)).count).toBe(1);
    expect(playerEngine.getSnapshot().lineIndex).toBe(0);

    // 试听结束后暂停播放，恢复队列只补第二章
    playerEngine.pause();
    resumeIdleCache();
    await vi.waitFor(() => expect(idleCacheProgress.get()?.status).toBe('done'));
    expect(idleCacheProgress.get()).toMatchObject({ ready: 3, cacheableTotal: 3 });
  });

  it('仅绑定系统语音时明确提示，离线句不计入可缓存进度，且 analyzeIdleCacheChapters 准确统计旁白', async () => {
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize');
    const characters = input.characters.map((character) => ({ ...character, engine: 'system_tts' as const }));
    const analysis = analyzeIdleCacheChapters({ ...input, characters });
    expect(analysis).toMatchObject({
      narratorEngine: 'system_tts',
      narratorLineCount: 3,
      cacheableLines: 0,
      offlineLines: 3,
      offlineNarratorLines: 3,
    });

    startIdleCache({ ...input, characters });
    await vi.waitFor(() =>
      expect(idleCacheProgress.get()).toMatchObject({
        status: 'error',
        offline: 3,
        cacheableTotal: 0,
        ready: 0,
      }),
    );
    expect(synthesize).not.toHaveBeenCalled();
    const diag = getDiagnostics().find((entry) => entry.event === 'idle_cache.error');
    expect(diag?.detail).toMatchObject({ reason: 'no_cacheable_voice', recoverable: false });
  });

  it('旁白绑定 MiMo 预置音色后，旁白与对白均被缓存且可离线复用', async () => {
    const synthesize = vi.spyOn(mimoTtsClient, 'synthesize').mockResolvedValue(audio);
    const narrator = makeNarratorCharacter(bookId, { presetVoice: '白桦' });
    const presetInput: IdleCacheInput = {
      ...input,
      characters: [narrator],
      clonedVoices: [],
    };
    const analysis = analyzeIdleCacheChapters(presetInput);
    expect(analysis.narratorEngine).toBe('mimo_preset');
    expect(analysis.narratorVoiceLabel).toContain('白桦');
    expect(analysis.cacheableLines).toBe(3);

    startIdleCache({ ...presetInput, chapters: [firstChapter] });
    await vi.waitFor(() => expect(idleCacheProgress.get()?.status).toBe('done'));
    expect(synthesize).toHaveBeenCalledOnce();
    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({
      mode: 'mimo_preset',
      presetVoice: '白桦',
    });
  });

  it('网络报错或超时耗尽时保留当前章与后续待办队列，重试恢复时命中已缓存段只补缺段', async () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
      configurable: true,
    });
    try {
      const synthesize = vi
        .spyOn(mimoTtsClient, 'synthesize')
        .mockResolvedValueOnce(audio)
        .mockRejectedValueOnce(new Error('连接小米 MiMo 失败：请求超时（120s）'))
        .mockResolvedValueOnce(audio);

      startIdleCache(input);
      await vi.waitFor(() =>
        expect(idleCacheProgress.get()).toMatchObject({
          status: 'error',
          phase: 'retry_wait',
          recoverable: true,
        }),
      );

      // 第一章已落盘且持久队列仍保留未完成的第二章
      expect((await getBookCacheStat(bookId)).count).toBe(1);
      expect(loadPersistedIdleQueue()?.chapterIds).toEqual([secondChapter.id]);

      // 恢复后不再重复合成第一章，只补第二章
      resumeIdleCache();
      await vi.waitFor(() => expect(idleCacheProgress.get()?.status).toBe('done'));
      expect(synthesize).toHaveBeenCalledTimes(3);
      expect(idleCacheProgress.get()).toMatchObject({ ready: 3, cacheableTotal: 3 });
      expect(loadPersistedIdleQueue()).toBeNull();
    } finally {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('Android 原生 Read timed out 与包装后的连接文案均正确分类为 timeout 而非 network', async () => {
    // 1) 文本兜底：含「连接」前缀与 Read timed out 后缀时仍判为 timeout
    expect(classifyIdleCacheError(new Error('连接小米 MiMo 失败：Read timed out'), 5)).toEqual({
      reason: 'timeout',
    });
    expect(classifyIdleCacheError(new Error('连接小米 MiMo 失败：connect timed out'), 5)).toEqual({
      reason: 'timeout',
    });

    // 2) MimoTtsClient 透传原生 SocketTimeoutException 类型到 MimoNetworkError(kind='timeout')
    const socketTimeout = new Error('Read timed out');
    socketTimeout.name = 'SocketTimeoutException';
    const client = new MimoTtsClient({
      transport: async () => {
        throw socketTimeout;
      },
      sleep: async () => {},
    });
    let thrown: unknown;
    try {
      await client.synthesize(
        { mode: 'mimo_preset', text: '测试超时分类', presetVoice: '白桦', priority: 'batch' },
        input.settings.mimo,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MimoNetworkError);
    expect((thrown as MimoNetworkError).kind).toBe('timeout');
    expect(classifyIdleCacheError(thrown, 5)).toEqual({ reason: 'timeout' });

    // 3) 真实写入 idle_cache.error 诊断日志时 reason 为 timeout
    vi.spyOn(mimoTtsClient, 'synthesize').mockRejectedValueOnce(thrown);
    startIdleCache({ ...input, chapters: [firstChapter] });
    await vi.waitFor(() => expect(idleCacheProgress.get()?.phase).toBe('retry_wait'));
    const diag = getDiagnostics().find((entry) => entry.event === 'idle_cache.error');
    expect(diag?.detail).toMatchObject({ reason: 'timeout', recoverable: true });

    // 4) P3：经过原生 CapacitorHttp 传输适配层，error.code 为 SocketTimeoutException、消息为中文「读取失败」仍判为 timeout
    const errWithCode = Object.assign(new Error('读取失败'), { code: 'SocketTimeoutException' });
    expect(classifyIdleCacheError(errWithCode, 5)).toEqual({ reason: 'timeout' });

    const prevCapacitor = (globalThis as { Capacitor?: unknown }).Capacitor;
    resetNativeSlotsForTest();
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request: () => Promise.reject({ code: 'SocketTimeoutException', message: '读取失败' }),
        },
      },
    };
    try {
      const nativeClient = new MimoTtsClient({
        transport: defaultHttpTransport,
        sleep: async () => {},
      });
      let nativeErr: unknown;
      try {
        await nativeClient.synthesize(
          { mode: 'mimo_preset', text: '原生超时码测试', presetVoice: '白桦', priority: 'batch' },
          input.settings.mimo,
        );
      } catch (error) {
        nativeErr = error;
      }
      expect(nativeErr).toBeInstanceOf(MimoNetworkError);
      expect((nativeErr as MimoNetworkError).kind).toBe('timeout');
      expect(classifyIdleCacheError(nativeErr, 5)).toEqual({ reason: 'timeout' });
    } finally {
      resetNativeSlotsForTest();
      if (prevCapacitor === undefined) {
        Reflect.deleteProperty(globalThis, 'Capacitor');
      } else {
        (globalThis as { Capacitor?: unknown }).Capacitor = prevCapacitor;
      }
    }
  });
});
