import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearBookAudioCache,
  deleteIndexedDbCachedAudioOnly,
  getAlternateCachedAudioSource,
  getBookCacheStat,
  getCachedAudio,
  getCachedAudioWithSource,
  putCachedAudio,
} from '../src/core/audioCache';
import {
  makeCharacterProfile,
  makeNarratorCharacter,
  resolveVoiceForLine,
} from '../src/core/characterBinding';
import { clearDiagnostics } from '../src/core/diagnostics';
import { gatewayMimoRequest } from '../src/core/synthesisGateway';
import { buildMimoPayload, mimoTtsClient } from '../src/core/mimoTts';
import {
  registerNativeIdleCacheBridgeForTest,
  type NativeIdleCacheBridge,
  type NativeIdleCacheEnqueuePayload,
  type NativeIdleCacheStateSnapshot,
  type NotificationPermissionState,
} from '../src/core/nativeIdleCache';
import { bytesToBase64 } from '../src/core/voiceRecorder';
import {
  buildNativeEnqueuePayload,
  consumeIdleCacheOpenAction,
  idleCacheNotificationDeniedStore,
  idleCacheNotificationPermissionStore,
  idleCacheProgress,
  loadPersistedIdleQueue,
  requestIdleCacheNotificationPermission,
  resetIdleCacheForTest,
  resumeIdleCacheAsync,
  startIdleCacheAsync,
  stopIdleCache,
  syncIdleCacheFromNative,
  voiceContentRef,
  type IdleCacheInput,
} from '../src/state/idleCache';
import { formatDiagnosticsAsync } from '../src/core/diagnostics';
import {
  computeSegmentCacheKey,
  pause as pausePlayer,
  planChapterExportSegments,
  planChapterSegments,
  play as playPlayer,
  playerEngine,
  setVoiceResolver,
  synthesizeSegmentAudio,
  waitForNativeInFlightSegment,
} from '../src/state/player';
import { AudioPlaybackError, audioBackend } from '../src/core/audioBackend';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { Chapter, ClonedVoice } from '../src/types/models';
import { validWav } from './audioFixtures';

const bookId = 'native-idle-book';
const clonedVoice: ClonedVoice = {
  id: 'clone-hero',
  name: '主角克隆音',
  gender: 'male',
  ageGroup: 'youth',
  tags: ['主角'],
  defaultStyle: '',
  mimeType: 'audio/wav',
  base64Data: 'UklGRg==',
  durationSec: 10,
  sizeBytes: 4,
  createdAt: 1,
};

const narrator = makeNarratorCharacter(bookId, { presetVoice: '白桦' });
const hero = {
  ...makeCharacterProfile(bookId, '乔南', 1),
  engine: 'mimo_clone' as const,
  clonedVoiceId: clonedVoice.id,
};

const ch1: Chapter = {
  id: `${bookId}:0`,
  bookId,
  index: 0,
  title: '第一章',
  charCount: 22,
  lines: [
    { id: 'n1', index: 0, text: '暮色四合。', speakerId: narrator.id, isDialogue: false },
    { id: 'n2', index: 1, text: '长街无声。', speakerId: narrator.id, isDialogue: false },
    { id: 'd1', index: 2, text: '「我们出发吧。」', speakerId: hero.id, isDialogue: true },
    { id: 'd2', index: 3, text: '「别回头。」', speakerId: hero.id, isDialogue: true },
    { id: 's1', index: 4, text: '……', speakerId: narrator.id, isDialogue: false, skip: true },
  ],
};

const ch2: Chapter = {
  id: `${bookId}:1`,
  bookId,
  index: 1,
  title: '第二章',
  charCount: 10,
  lines: [
    { id: 'n3', index: 0, text: '夜风微凉。', speakerId: narrator.id, isDialogue: false },
  ],
};

const baseInput: IdleCacheInput = {
  book: {
    id: bookId,
    title: '原生后台缓存测试书',
    castMode: 'multi',
    chapterCount: 2,
    importedAt: 0,
    totalChars: 32,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    aiParsedChapters: 2,
  },
  chapters: [ch1, ch2],
  characters: [narrator, hero],
  clonedVoices: [clonedVoice],
  settings: {
    ...DEFAULT_SETTINGS,
    mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'test-key-pool-1,test-key-pool-2' },
  },
};

function makeFakeNativeBridge(options?: {
  initialPerm?: NotificationPermissionState;
  requestPermResult?: NotificationPermissionState;
}) {
  let permState: NotificationPermissionState = options?.initialPerm ?? 'granted';
  let currentState: NativeIdleCacheStateSnapshot | null = null;
  const listeners = new Set<(state: NativeIdleCacheStateSnapshot | null) => void>();
  const audioFiles = new Map<string, { bookId: string; bytes: Uint8Array; mimeType: 'audio/mpeg' | 'audio/wav' }>();
  const enqueuedPayloads: NativeIdleCacheEnqueuePayload[] = [];
  const pauseCalls: Array<{ forPlayback?: boolean; reason?: string }> = [];
  const resumeCalls: number[] = [];
  const stopCalls: Array<{ bookId?: string }> = [];
  const clearBookCalls: string[] = [];
  let clearAllCount = 0;
  let permRequests = 0;
  const permissionListeners = new Set<(state: NotificationPermissionState) => void>();
  let openSettingsCalls = 0;

  const emit = (state: NativeIdleCacheStateSnapshot | null): void => {
    currentState = state;
    for (const listener of listeners) listener(state);
  };

  const bridge: NativeIdleCacheBridge = {
    async getNotificationPermissionStatus() {
      return { state: permState };
    },
    async requestNotificationPermission() {
      permRequests += 1;
      permState = options?.requestPermResult ?? 'granted';
      return { state: permState };
    },
    async enqueueChapters(payload) {
      enqueuedPayloads.push(payload);
      const isSameBook =
        currentState &&
        currentState.bookId === payload.bookId &&
        (currentState.status === 'running' ||
          currentState.status === 'paused' ||
          (currentState.status === 'error' && Boolean(currentState.recoverable)));

      const chapters = isSameBook ? [...currentState!.chapters] : [];
      let addedCount = 0;
      let skippedDuplicates = 0;

      for (const ch of payload.chapters) {
        const idx = chapters.findIndex((c) => c.chapterId === ch.chapterId);
        const readyLines = ch.segments
          .filter((s) => s.preCached || audioFiles.has(s.cacheKey))
          .reduce((sum, s) => sum + s.lineCount, 0);
        const item = {
          chapterId: ch.chapterId,
          chapterIndex: ch.chapterIndex,
          title: ch.title,
          state: 'queued' as const,
          totalLines: ch.totalLines,
          cacheableLines: ch.cacheableLines,
          readyLines,
          offlineLines: ch.offlineLines,
        };
        if (idx >= 0) {
          if (chapters[idx].state === 'done') {
            chapters[idx] = item;
            addedCount += 1;
          } else {
            skippedDuplicates += 1;
          }
        } else {
          chapters.push(item);
          addedCount += 1;
        }
      }

      const next: NativeIdleCacheStateSnapshot = {
        status: isSameBook && currentState?.pausedForPlayback ? 'paused' : 'running',
        phase: isSameBook && currentState?.pausedForPlayback ? 'paused' : 'synthesizing',
        bookId: payload.bookId,
        bookTitle: payload.bookTitle,
        chapterTitle: chapters[0]?.title ?? '',
        chapterNumber: 1,
        chapterCount: chapters.length,
        total: chapters.reduce((s, c) => s + c.totalLines, 0),
        cacheableTotal: chapters.reduce((s, c) => s + c.cacheableLines, 0),
        ready: chapters.reduce((s, c) => s + c.readyLines, 0),
        hits: chapters.reduce((s, c) => s + c.readyLines, 0),
        offline: chapters.reduce((s, c) => s + c.offlineLines, 0),
        segmentNumber: 1,
        segmentCount: payload.chapters[0]?.segments.length ?? 0,
        cooldownUntil: 0,
        message: '',
        recoverable: false,
        manualStopped: false,
        pausedForPlayback: Boolean(isSameBook && currentState?.pausedForPlayback),
        nativeBackground: true,
        chapters,
      };
      emit(next);
      return { addedCount, skippedDuplicates, state: next };
    },
    async pause(opts) {
      pauseCalls.push(opts);
      if (currentState) {
        emit({
          ...currentState,
          status: 'paused',
          phase: 'paused',
          pausedForPlayback: Boolean(opts.forPlayback),
          recoverable: true,
          message: opts.reason ?? '已暂停',
        });
      }
      return { state: currentState };
    },
    async resume() {
      resumeCalls.push(Date.now());
      if (!currentState || currentState.manualStopped) {
        throw new Error('当前没有可恢复的后台缓存队列');
      }
      emit({
        ...currentState,
        status: 'running',
        phase: 'queued',
        pausedForPlayback: false,
        recoverable: false,
        message: '',
      });
      return { state: currentState };
    },
    async stop(opts) {
      stopCalls.push(opts);
      if (currentState && (!opts.bookId || currentState.bookId === opts.bookId)) {
        emit({
          ...currentState,
          status: 'stopped',
          phase: 'stopped',
          manualStopped: true,
          pausedForPlayback: false,
          recoverable: false,
          message: '已手动停止，已缓存的音频会保留。',
        });
      }
      return { state: currentState };
    },
    async getState() {
      return { state: currentState };
    },
    async addStateListener(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async hasCachedAudioBatch(keys) {
      return new Set(keys.filter((k) => audioFiles.has(k)));
    },
    async readCachedAudio(key) {
      const hit = audioFiles.get(key);
      if (!hit) return { found: false };
      return {
        found: true,
        key,
        bookId: hit.bookId,
        mimeType: hit.mimeType,
        sizeBytes: hit.bytes.byteLength,
        createdAt: 1000,
        base64: bytesToBase64(hit.bytes),
      };
    },
    async deleteCachedAudio(key) {
      audioFiles.delete(key);
    },
    async clearBookCache(targetBookId) {
      clearBookCalls.push(targetBookId);
      for (const [k, v] of [...audioFiles.entries()]) {
        if (v.bookId === targetBookId) audioFiles.delete(k);
      }
    },
    async clearAllCache() {
      clearAllCount += 1;
      audioFiles.clear();
    },
    async getCacheStats(targetBookId) {
      let count = 0;
      let sizeBytes = 0;
      for (const v of audioFiles.values()) {
        if (targetBookId && v.bookId !== targetBookId) continue;
        count += 1;
        sizeBytes += v.bytes.byteLength;
      }
      return { count, sizeBytes };
    },
    async openAppNotificationSettings() {
      openSettingsCalls += 1;
    },
    async addNotificationPermissionListener(listener) {
      permissionListeners.add(listener);
      return () => {
        permissionListeners.delete(listener);
      };
    },
  };

  return {
    bridge,
    audioFiles,
    enqueuedPayloads,
    pauseCalls,
    resumeCalls,
    stopCalls,
    clearBookCalls,
    getClearAllCount: () => clearAllCount,
    getPermRequests: () => permRequests,
    getOpenSettingsCalls: () => openSettingsCalls,
    emitPermission: (state: NotificationPermissionState) => {
      permState = state;
      for (const listener of permissionListeners) listener(state);
    },
    emit,
  };
}

beforeEach(async () => {
  clearDiagnostics();
  resetIdleCacheForTest();
  registerNativeIdleCacheBridgeForTest(null);
  await clearBookAudioCache(bookId);
  playerEngine.loadChapter(ch1);
  setVoiceResolver((line) => resolveVoiceForLine({ ...baseInput, line }));
});

afterEach(async () => {
  await stopIdleCache();
  resetIdleCacheForTest();
  registerNativeIdleCacheBridgeForTest(null);
  playerEngine.pause();
  vi.restoreAllMocks();
});

describe('第二批 Android 原生后台闲时缓存桥接与契约', () => {
  it('前后台共享同一段级缓存键，克隆参考音频按 voiceId 去重下发，并自动跳过 IndexedDB 已缓存段', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);

    const { segments, plans } = planChapterSegments(ch1.lines, (line) =>
      resolveVoiceForLine({ ...baseInput, line }),
    );
    const narratorSeg = segments[0];
    const dialogueSeg = segments[1];
    const narratorKey = computeSegmentCacheKey(plans[narratorSeg.startIndex], narratorSeg);
    const dialogueKey = computeSegmentCacheKey(plans[dialogueSeg.startIndex], dialogueSeg);

    // 预先把旁白段写入 IndexedDB（模拟第一批已缓存段）
    await putCachedAudio({
      key: narratorKey,
      bookId,
      bytes: new Uint8Array([0xff, 0xfb, 0x90, 0x64]),
      mimeType: 'audio/mpeg',
    });

    const payload = buildNativeEnqueuePayload(
      { ...baseInput, chapters: [ch1] },
      new Set([narratorKey]),
    );
    expect(payload.chapters).toHaveLength(1);
    expect(payload.chapters[0].cacheableLines).toBe(4);
    expect(payload.chapters[0].segments).toHaveLength(2);
    // 旁白段（mimo_preset: 白桦）与对白段（mimo_clone）缓存键与播放器完全一致
    expect(payload.chapters[0].segments[0]).toMatchObject({
      cacheKey: narratorKey,
      mode: 'mimo_preset',
      presetVoice: '白桦',
      lineCount: 2,
      preCached: true,
    });
    expect(payload.chapters[0].segments[1]).toMatchObject({
      cacheKey: dialogueKey,
      mode: 'mimo_clone',
      voiceRefId: voiceContentRef(clonedVoice),
      lineCount: 2,
      preCached: false,
    });
    // 克隆参考音频仅在 voices 字典放一份（按录音内容摘要寻址），段载荷不重复携带 base64
    expect(payload.voices).toEqual({
      [voiceContentRef(clonedVoice)]: `data:${clonedVoice.mimeType};base64,${clonedVoice.base64Data}`,
    });
    expect(JSON.stringify(payload.chapters)).not.toContain(clonedVoice.base64Data);
    // 逐段绑定入队端点，供原生 Worker 按段使用，避免追加/恢复改写旧段端点
    expect(payload.chapters[0].segments[1].endpoint).toBeTruthy();

    // 实际通过 startIdleCacheAsync 入队时会自动探测 IndexedDB 并标 preCached=true
    const res = await startIdleCacheAsync({ ...baseInput, chapters: [ch1] });
    expect(res).toEqual({ addedCount: 1, skippedDuplicates: 0 });
    expect(fake.enqueuedPayloads[0].chapters[0].segments[0].preCached).toBe(true);
    expect(fake.enqueuedPayloads[0].chapters[0].segments[1].preCached).toBe(false);
  });

  it('Android 13+ 首次按需申请 POST_NOTIFICATIONS，用户拒绝后后台服务仍启动且应用内停止按钮有效', async () => {
    const fake = makeFakeNativeBridge({
      initialPerm: 'prompt',
      requestPermResult: 'denied',
    });
    registerNativeIdleCacheBridgeForTest(fake.bridge);

    const res = await startIdleCacheAsync({ ...baseInput, chapters: [ch1] });
    expect(res).toEqual({ addedCount: 1, skippedDuplicates: 0 });
    expect(fake.getPermRequests()).toBe(1);
    expect(idleCacheNotificationDeniedStore.get()).toBe(true);
    expect(idleCacheProgress.get()).toMatchObject({
      status: 'running',
      nativeBackground: true,
      bookId,
    });

    // 途中追加章节不再重复弹权限框，且自动去重
    const appended = await startIdleCacheAsync({ ...baseInput, chapters: [ch1, ch2] });
    expect(appended).toEqual({ addedCount: 1, skippedDuplicates: 1 });
    expect(fake.getPermRequests()).toBe(1);
    expect(idleCacheProgress.get()?.chapterCount).toBe(2);

    // 应用内停止按钮依然有效并同步落盘 manualStopped=true
    await stopIdleCache();
    expect(fake.stopCalls).toHaveLength(1);
    expect(idleCacheProgress.get()).toMatchObject({
      status: 'stopped',
      manualStopped: true,
      recoverable: false,
    });
  });

  it('通知四态：rationale 不自动弹系统框，仅用户显式请求才申请；授权后提示消失', async () => {
    const fake = makeFakeNativeBridge({ initialPerm: 'rationale', requestPermResult: 'granted' });
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    await syncIdleCacheFromNative();
    expect(idleCacheNotificationPermissionStore.get()).toBe('rationale');
    expect(idleCacheNotificationDeniedStore.get()).toBe(true);
    await startIdleCacheAsync({ ...baseInput, chapters: [ch1] });
    expect(fake.getPermRequests()).toBe(0); // rationale 不自动请求，避免打成永久拒绝
    await requestIdleCacheNotificationPermission();
    expect(fake.getPermRequests()).toBe(1);
    expect(idleCacheNotificationPermissionStore.get()).toBe('granted');
    expect(idleCacheNotificationDeniedStore.get()).toBe(false);
  });

  it('通知四态：permanently_denied 时从系统设置返回并推送 granted 后提示消失', async () => {
    const fake = makeFakeNativeBridge({ initialPerm: 'permanently_denied' });
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    await syncIdleCacheFromNative();
    expect(idleCacheNotificationPermissionStore.get()).toBe('permanently_denied');
    expect(idleCacheNotificationDeniedStore.get()).toBe(true);
    fake.emitPermission('granted');
    expect(idleCacheNotificationPermissionStore.get()).toBe('granted');
    expect(idleCacheNotificationDeniedStore.get()).toBe(false);
  });

  it('原生诊断导出含事件且脱敏；点通知打开动作可消费', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getDiagnostics?: unknown }).getDiagnostics = async () => ({
      events: [{ at: 1, event: 'service.start', detail: 'apiKey=SECRET-ABC-123' }],
      state: null,
      batteryOptimizationIgnored: false,
      notificationPermission: 'rationale' as const,
    });
    (fake.bridge as { consumePendingOpenAction?: unknown }).consumePendingOpenAction = async () => ({
      open: true,
      bookId: 'book-x',
    });
    registerNativeIdleCacheBridgeForTest(fake.bridge);

    const action = await consumeIdleCacheOpenAction();
    expect(action).toEqual({ open: true, bookId: 'book-x' });

    const text = await formatDiagnosticsAsync();
    expect(text).toContain('原生诊断');
    expect(text).toContain('service.start');
    expect(text).not.toContain('SECRET-ABC-123'); // apiKey 值必须被脱敏
  });

  it('原生后台缓存的旁白与对白在断网（零网络请求）下直接被播放器与导出链路命中，按书清理同步删除原生文件', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);

    const synthSpy = vi.spyOn(mimoTtsClient, 'synthesize');
    const { segments, plans } = planChapterSegments(ch1.lines, (line) =>
      resolveVoiceForLine({ ...baseInput, line }),
    );
    const narratorBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x01]);
    const dialogueBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x02]);

    const narratorKey = computeSegmentCacheKey(plans[segments[0].startIndex], segments[0]);
    const dialogueKey = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);

    // IndexedDB 为空，仅原生文件缓存有旁白与对白两段音频
    fake.audioFiles.set(narratorKey, { bookId, bytes: narratorBytes, mimeType: 'audio/mpeg' });
    fake.audioFiles.set(dialogueKey, { bookId, bytes: dialogueBytes, mimeType: 'audio/mpeg' });

    const hitNarrator = await getCachedAudio(narratorKey);
    const hitDialogue = await getCachedAudio(dialogueKey);
    expect(hitNarrator).toBeDefined();
    expect(hitDialogue).toBeDefined();
    expect(new Uint8Array(await hitNarrator!.blob.arrayBuffer())).toEqual(narratorBytes);
    expect(new Uint8Array(await hitDialogue!.blob.arrayBuffer())).toEqual(dialogueBytes);

    // 导出/播放段级接口直接命中原生缓存，零网络调用
    const exportSegs = planChapterExportSegments(ch1);
    const out1 = await synthesizeSegmentAudio(exportSegs[0], new AbortController().signal);
    const out2 = await synthesizeSegmentAudio(exportSegs[1], new AbortController().signal);
    expect(out1).toMatchObject({ cached: true, bytes: narratorBytes });
    expect(out2).toMatchObject({ cached: true, bytes: dialogueBytes });
    expect(synthSpy).not.toHaveBeenCalled();

    expect(await getBookCacheStat(bookId)).toEqual({
      count: 2,
      sizeBytes: narratorBytes.byteLength + dialogueBytes.byteLength,
    });

    // 清书缓存时同步清理原生文件目录
    await clearBookAudioCache(bookId);
    expect(fake.clearBookCalls).toEqual([bookId]);
    expect(await getCachedAudio(narratorKey)).toBeUndefined();
  });

  it('区分三种生命周期：播放自动暂停保留队列 / 系统中止重启后恢复只补缺段 / 手动停止（含通知栏）重启仍保持停止', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);

    // 1) 启动后台缓存后点击播放：自动暂停后台任务（forPlayback=true，不置 manualStopped）
    await startIdleCacheAsync({ ...baseInput, chapters: [ch1, ch2] });
    playerEngine.play();
    await vi.waitFor(() => expect(fake.pauseCalls).toHaveLength(1));
    expect(fake.pauseCalls[0].forPlayback).toBe(true);
    expect(idleCacheProgress.get()).toMatchObject({
      status: 'paused',
      pausedForPlayback: true,
      manualStopped: false,
    });

    // 暂停播放后点恢复
    playerEngine.pause();
    await resumeIdleCacheAsync({
      book: baseInput.book,
      characters: baseInput.characters,
      clonedVoices: baseInput.clonedVoices,
      settings: baseInput.settings,
    });
    expect(fake.resumeCalls).toHaveLength(1);
    expect(idleCacheProgress.get()?.status).toBe('running');

    // 2) 模拟系统强行停止/后台超时中止 + 冷重启：syncIdleCacheFromNative 拉回 retry_wait 进度供只补缺段
    fake.emit({
      ...idleCacheProgress.get()!,
      status: 'error',
      phase: 'retry_wait',
      recoverable: true,
      manualStopped: false,
      ready: 4,
      cacheableTotal: 5,
      message: '上次后台缓存已被系统中止，已保留已写音频与剩余待办；点击「重试继续」可只补缺段。',
    });
    resetIdleCacheForTest();
    const synced = await syncIdleCacheFromNative();
    expect(synced).toMatchObject({
      status: 'error',
      phase: 'retry_wait',
      recoverable: true,
      ready: 4,
      cacheableTotal: 5,
    });

    // 3) 模拟通知栏点击「停止缓存」（推送 manualStopped=true）：界面立即转 stopped，冷重启后也保持停止不自启
    fake.emit({
      ...synced!,
      status: 'stopped',
      phase: 'stopped',
      manualStopped: true,
      recoverable: false,
      message: '已手动停止，已缓存的音频会保留。',
    });
    expect(idleCacheProgress.get()).toMatchObject({ status: 'stopped', manualStopped: true });

    resetIdleCacheForTest();
    const afterRestart = await syncIdleCacheFromNative();
    expect(afterRestart).toBeNull();
    expect(idleCacheProgress.get()).toBeNull();
    expect(loadPersistedIdleQueue()).toBeNull();
  });

  it('克隆参考音频按内容摘要寻址：同一 voiceId 更换录音会产生不同引用与 voices 键，旧段样本不被覆盖', () => {
    const reRecorded = {
      ...clonedVoice,
      base64Data: 'UklGRgQAAABXQVZF', // 同 id、不同录音内容
      sizeBytes: 12,
    };
    // 同内容稳定、不同内容不同
    expect(voiceContentRef(clonedVoice)).toBe(voiceContentRef({ ...clonedVoice }));
    expect(voiceContentRef(clonedVoice)).not.toBe(voiceContentRef(reRecorded));

    const payload = buildNativeEnqueuePayload({ ...baseInput, chapters: [ch1] });
    const cloneSeg = payload.chapters[0].segments[1];
    expect(cloneSeg.voiceRefId).toBe(voiceContentRef(clonedVoice));
    expect(Object.keys(payload.voices)).toEqual([voiceContentRef(clonedVoice)]);
  });

  it('播放与后台缓存交接：原生正在合成同一段时等待其落盘，不重复提交合成请求', async () => {
    const fake = makeFakeNativeBridge();
    const { segments, plans } = planChapterSegments(ch1.lines, (line) =>
      resolveVoiceForLine({ ...baseInput, line }),
    );
    const key = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      async () => ({ cacheKey: key });
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const synthSpy = vi.spyOn(mimoTtsClient, 'synthesize');

    // 300ms 后原生完成落盘
    setTimeout(() => {
      fake.audioFiles.set(key, {
        bookId,
        bytes: new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x09]),
        mimeType: 'audio/mpeg',
      });
    }, 300);

    const hit = await waitForNativeInFlightSegment(key, new AbortController().signal, 5000);
    expect(hit).toBeDefined();
    expect(synthSpy).not.toHaveBeenCalled();
  });

  it('播放与后台缓存交接：无在途或不匹配时立即返回，不阻塞前台自行合成', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      async () => ({ cacheKey: 'some-other-key' });
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const started = Date.now();
    const result = await waitForNativeInFlightSegment('unmatched-key', new AbortController().signal, 5000);
    expect(result).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('播放与后台缓存交接：原生中途被中止（在途清空）时立即让回前台合成，不白等超时', async () => {
    const fake = makeFakeNativeBridge();
    let calls = 0;
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      async () => {
        calls += 1;
        // 首次判定在途为该段，之后模拟 Pause 中止 → 在途清空
        return { cacheKey: calls === 1 ? 'seg-key' : null };
      };
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const started = Date.now();
    const result = await waitForNativeInFlightSegment('seg-key', new AbortController().signal, 90_000);
    expect(result).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('入队载荷把凭据与归一化端点绑定：不同端点各自携带自己的 apiKey 与 endpoint', () => {
    const payloadA = buildNativeEnqueuePayload({
      ...baseInput,
      settings: {
        ...baseInput.settings,
        mimo: { ...baseInput.settings.mimo, baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'key-A' },
      },
      chapters: [ch1],
    });
    const payloadB = buildNativeEnqueuePayload({
      ...baseInput,
      settings: {
        ...baseInput.settings,
        mimo: { ...baseInput.settings.mimo, baseUrl: 'https://relay.example.com/v1', apiKey: 'key-B' },
      },
      chapters: [ch1],
    });
    expect(payloadA.mimo.endpoint).toBe('https://api.xiaomimimo.com/v1');
    expect(payloadB.mimo.endpoint).toBe('https://relay.example.com/v1');
    expect(payloadA.mimo.apiKey).toBe('key-A');
    expect(payloadB.mimo.apiKey).toBe('key-B');
    expect(payloadA.chapters[0].segments.every((s) => s.endpoint === payloadA.mimo.endpoint)).toBe(true);
    expect(payloadB.chapters[0].segments.every((s) => s.endpoint === payloadB.mimo.endpoint)).toBe(true);
  });

  it('前台等待：桥接查询本身卡住时也能按截止时间结束，不永久挂起', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      () => new Promise(() => {});
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const started = Date.now();
    const result = await waitForNativeInFlightSegment('k', new AbortController().signal, 800);
    expect(result).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('前台等待：查询在途期间取消会立即结束，不等该次查询超时', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      () => new Promise(() => {});
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const aborter = new AbortController();
    setTimeout(() => aborter.abort(), 100);
    const started = Date.now();
    const result = await waitForNativeInFlightSegment('k', aborter.signal, 10_000);
    expect(result).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('前台等待：原生读缓存一直不返回时也能按截止时间结束，不拖死前台', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      () => new Promise((resolve) => setTimeout(() => resolve({ cacheKey: 'k' }), 15));
    (fake.bridge as { readCachedAudio?: unknown }).readCachedAudio = () => new Promise(() => {});
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const started = Date.now();
    const result = await waitForNativeInFlightSegment('k', new AbortController().signal, 800);
    expect(result).toBeUndefined();
    // 读缓存挂起到超时后，仍应完成取消交接（pause 一次）
    expect(fake.pauseCalls).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('前台等待：真正超时会执行取消交接并只暂停一次后台缓存', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      () => new Promise((resolve) => setTimeout(() => resolve({ cacheKey: 'k' }), 15));
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const started = Date.now();
    const result = await waitForNativeInFlightSegment('k', new AbortController().signal, 400);
    expect(result).toBeUndefined();
    expect(fake.pauseCalls).toHaveLength(1);
    expect(fake.pauseCalls[0].forPlayback).toBe(true);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('前台等待：用户取消（停止播放）时不打断后台缓存', async () => {
    const fake = makeFakeNativeBridge();
    (fake.bridge as { getInFlightCacheKey?: () => Promise<{ cacheKey: string | null }> }).getInFlightCacheKey =
      async () => ({ cacheKey: 'k' });
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const aborter = new AbortController();
    setTimeout(() => aborter.abort(), 100);
    const result = await waitForNativeInFlightSegment('k', aborter.signal, 5000);
    expect(result).toBeUndefined();
    expect(fake.pauseCalls).toHaveLength(0);
  });

  it('AndroidManifest.xml 声明符合最小权限与 dataSync 规范（不手动声明 WAKE_LOCK，关闭云备份）', () => {
    const manifest = readFileSync(
      new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url),
      'utf8',
    );
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:fullBackupContent="false"');
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE"');
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE_DATA_SYNC"');
    expect(manifest).toContain('android.permission.POST_NOTIFICATIONS"');
    // 业务代码不自行持有 WakeLock，不手写 WAKE_LOCK 声明（由 WorkManager 合并并在 CI 校验）
    expect(manifest).not.toContain('android.permission.WAKE_LOCK');
    expect(manifest).toContain('androidx.work.impl.foreground.SystemForegroundService');
    expect(manifest).toContain('android:foregroundServiceType="dataSync"');
    expect(manifest).toContain('.idlecache.IdleCacheActionReceiver');
    expect(manifest).toContain('android:exported="false"');
  });
  it('resume syncs IndexedDB-hit audio into native cache before handing back to native worker', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    await startIdleCacheAsync({ ...baseInput, chapters: [ch1, ch2] });
    const { segments, plans } = planChapterSegments(ch1.lines, (line) =>
      resolveVoiceForLine({ ...baseInput, line }),
    );
    const key = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    const wav = validWav(16);
    await putCachedAudio({ key, bookId, bytes: wav, mimeType: 'audio/wav' });
    expect(fake.audioFiles.has(key)).toBe(false);
    let imported = 0;
    (fake.bridge as unknown as { importCachedAudio?: (o: { key: string; bookId: string; mimeType: 'audio/wav' | 'audio/mpeg'; base64: string }) => Promise<{ stored: boolean }> }).importCachedAudio = async (o) => {
      imported += 1;
      fake.audioFiles.set(o.key, { bookId: o.bookId, bytes: wav, mimeType: 'audio/wav' });
      return { stored: true };
    };
    fake.emit({ ...idleCacheProgress.get()!, status: 'paused', phase: 'paused', pausedForPlayback: true, recoverable: true });
    await resumeIdleCacheAsync({ book: baseInput.book, chapters: [ch1, ch2], characters: baseInput.characters, clonedVoices: baseInput.clonedVoices, settings: baseInput.settings });
    expect(imported).toBeGreaterThan(0);
    expect(fake.audioFiles.has(key)).toBe(true);
  });

  it('empty IndexedDB blob does not shadow a valid native cache entry', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const key = 'bad-idb-key';
    const wav = validWav(16);
    await putCachedAudio({ key, bookId, bytes: new Uint8Array([]), mimeType: 'audio/wav' });
    fake.audioFiles.set(key, { bookId, bytes: wav, mimeType: 'audio/wav' });
    const hit = await getCachedAudio(key);
    expect(hit).toBeDefined();
    expect(new Uint8Array(await hit!.blob.arrayBuffer())).toEqual(wav);
  });
  it('resume rejects when importCachedAudio reports stored != true (no silent paid re-synth)', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    await startIdleCacheAsync({ ...baseInput, chapters: [ch1, ch2] });
    const { segments, plans } = planChapterSegments(ch1.lines, (line) => resolveVoiceForLine({ ...baseInput, line }));
    const key = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    (fake.bridge as unknown as { importCachedAudio?: () => Promise<{ stored: boolean }> }).importCachedAudio = async () => ({ stored: false });
    fake.emit({ ...idleCacheProgress.get()!, status: 'paused', phase: 'paused', pausedForPlayback: true, recoverable: true });
    await expect(resumeIdleCacheAsync({ book: baseInput.book, chapters: [ch1, ch2], characters: baseInput.characters, clonedVoices: baseInput.clonedVoices, settings: baseInput.settings })).rejects.toThrow(/音频缓存同步失败/);
    expect(fake.resumeCalls).toHaveLength(0);
  });

  it('resume rejects when post-import native verification misses imported keys', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    await startIdleCacheAsync({ ...baseInput, chapters: [ch1, ch2] });
    const { segments, plans } = planChapterSegments(ch1.lines, (line) => resolveVoiceForLine({ ...baseInput, line }));
    const key = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    (fake.bridge as unknown as { importCachedAudio?: () => Promise<{ stored: boolean }> }).importCachedAudio = async () => ({ stored: true });
    fake.emit({ ...idleCacheProgress.get()!, status: 'paused', phase: 'paused', pausedForPlayback: true, recoverable: true });
    await expect(resumeIdleCacheAsync({ book: baseInput.book, chapters: [ch1, ch2], characters: baseInput.characters, clonedVoices: baseInput.clonedVoices, settings: baseInput.settings })).rejects.toThrow(/复核失败/);
    expect(fake.resumeCalls).toHaveLength(0);
  });

  it('resume reports native storage shortage instead of continuing to re-synthesize', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    await startIdleCacheAsync({ ...baseInput, chapters: [ch1, ch2] });
    const { segments, plans } = planChapterSegments(ch1.lines, (line) => resolveVoiceForLine({ ...baseInput, line }));
    const key = computeSegmentCacheKey(plans[segments[1].startIndex], segments[1]);
    await putCachedAudio({ key, bookId, bytes: validWav(16), mimeType: 'audio/wav' });
    (fake.bridge as unknown as { importCachedAudio?: () => Promise<never> }).importCachedAudio = async () => { throw new Error('No space left on device'); };
    fake.emit({ ...idleCacheProgress.get()!, status: 'paused', phase: 'paused', pausedForPlayback: true, recoverable: true });
    await expect(resumeIdleCacheAsync({ book: baseInput.book, chapters: [ch1, ch2], characters: baseInput.characters, clonedVoices: baseInput.clonedVoices, settings: baseInput.settings })).rejects.toThrow(/存储空间不足/);
    expect(fake.resumeCalls).toHaveLength(0);
  });

  it('non-empty garbage IndexedDB record falls through to valid native source; single-side cleanup keeps native', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const key = 'garbage-idb-key';
    const wav = validWav(16);
    await putCachedAudio({ key, bookId, bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/mpeg' });
    fake.audioFiles.set(key, { bookId, bytes: wav, mimeType: 'audio/wav' });

    const hit = await getCachedAudioWithSource(key);
    expect(hit?.source).toBe('native');
    expect(new Uint8Array(await hit!.entry.blob.arrayBuffer())).toEqual(wav);
    const alt = await getAlternateCachedAudioSource(key, 'indexeddb');
    expect(alt?.source).toBe('native');

    await putCachedAudio({ key: 'both-key', bookId, bytes: wav, mimeType: 'audio/wav' });
    fake.audioFiles.set('both-key', { bookId, bytes: wav, mimeType: 'audio/wav' });
    const both = await getCachedAudioWithSource('both-key');
    expect(both?.source).toBe('indexeddb');
    await deleteIndexedDbCachedAudioOnly('both-key');
    const after = await getCachedAudioWithSource('both-key');
    expect(after?.source).toBe('native');
  });

  it('decode failure on a cached blob falls back to the alternate source and clears only the broken side', async () => {
    const fake = makeFakeNativeBridge();
    registerNativeIdleCacheBridgeForTest(fake.bridge);
    const { segments, plans } = planChapterSegments(ch1.lines, (line) => resolveVoiceForLine({ ...baseInput, line }));
    const key = computeSegmentCacheKey(plans[segments[0].startIndex], segments[0]);
    const badWav = validWav(16);
    const goodWav = validWav(24);
    await putCachedAudio({ key, bookId, bytes: badWav, mimeType: 'audio/wav' });
    fake.audioFiles.set(key, { bookId, bytes: goodWav, mimeType: 'audio/wav' });
    const spy = vi.spyOn(audioBackend, 'play')
      .mockRejectedValueOnce(new AudioPlaybackError('decode', '音频解码失败'))
      .mockResolvedValue(undefined);
    playPlayer();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2), { timeout: 5000 });
    pausePlayer();
    expect(spy.mock.calls[1][0].size).toBe(goodWav.byteLength);
    const hit = await getCachedAudioWithSource(key);
    expect(hit?.source).toBe('native');
  });

});

it('前台与原生请求复用相同载荷和缓存键，覆盖合并段和带指导语的克隆台词', () => {
  const lines = ch1.lines.slice(0, 3).map((line, i) => i !== 2 ? line : {
    ...line, styleTag: '(平静)', inlineTag: '[轻叹]', directingHint: '轻声',
  });
  const payload = buildNativeEnqueuePayload({ ...baseInput, chapters: [{ ...ch1, lines }] });
  const { segments, plans } = planChapterSegments(lines, line => resolveVoiceForLine({ ...baseInput, line }));
  expect(segments).toHaveLength(2);
  for (const [i, segment] of segments.entries()) {
    const plan = plans[segment.startIndex];
    const line = segment.lines[0];
    const req = gatewayMimoRequest(plan, segment.text, { styleTag: line.styleTag, inlineTag: line.inlineTag });
    const expected = buildMimoPayload(req, baseInput.settings.mimo);
    const native = payload.chapters[0].segments[i];
    expect(native.cacheKey).toBe(computeSegmentCacheKey(plan, segment));
    expect(native.messages).toEqual(expected.messages);
    expect(native.model).toBe(expected.model);
    expect(native.format).toBe(expected.audio.format);
    const voice = native.voiceRefId ? payload.voices[native.voiceRefId] : native.presetVoice;
    expect(voice).toBe(expected.audio.voice);
  }
});
