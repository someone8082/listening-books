/**
 * 播放粘合层：把 PlayerEngine（纯状态）与 TtsManager（真实发声）连起来。
 * UI 只调用这里的动作函数，并通过 usePlayerSnapshot 订阅快照。
 *
 * 并发安全：所有会改变「正在朗读哪一句」的操作都会 bump generation，
 * 使旧的 speak Promise 落空，避免暂停后又被旧回调推进。
 */

import { useEffect, useState } from 'preact/hooks';
import type {
  Chapter,
  CloneSceneMode,
  ClonedVoice,
  ScriptLine,
  TtsEngine,
} from '../types/models';
import {
  PlayerEngine,
  formatRate,
  type PlayerSnapshot,
  type SkipResult,
  type SleepTimerMode,
} from '../core/playerEngine';
import { audioBackend } from '../core/audioBackend';
import { buildCacheKey, getCachedAudio, putCachedAudio } from '../core/audioCache';
import { mimoTtsClient, type MimoMode } from '../core/mimoTts';
import { ttsManager } from '../core/ttsManager';
import { requestWakeLock, type WakeLockHandle } from '../core/wakeLock';
import { loadSettings, patchSettings } from '../storage/settings';
import { createStore } from './signal';

export type PlayerNotifyKind = 'info' | 'success' | 'error';
type Notifier = (text: string, kind?: PlayerNotifyKind) => void;
type ProgressSink = (chapterId: string, lineIndex: number) => void;
type ChapterAdvanceHandler = () => Promise<{ chapter: Chapter; index: number } | null>;

let notifier: Notifier = () => {};
let progressSink: ProgressSink = () => {};
let advanceHandler: ChapterAdvanceHandler = async () => null;

export function setPlayerNotifier(fn: Notifier): void {
  notifier = fn;
}

/** 由 store 注入：把「当前章节 + 句号」写进 IndexedDB */
export function setProgressSink(fn: ProgressSink): void {
  progressSink = fn;
}

/** 由 store 注入：返回下一章（最后一章返回 null） */
export function setChapterAdvanceHandler(fn: ChapterAdvanceHandler): void {
  advanceHandler = fn;
}

// ---------------------------------------------------------------------------
// 每句的配音计划（由 store 依据角色绑定与设置解析）
// ---------------------------------------------------------------------------

export interface VoicePlan {
  engine: TtsEngine;
  bookId: string;
  clonedVoice?: ClonedVoice;
  presetVoice?: string;
  designPrompt?: string;
  /** 角色声音设定（透传 MiMo user role） */
  roleStyle?: string;
  /** 单句指导语 */
  directingHint?: string;
  /** 角色级场景覆盖 */
  sceneMode?: CloneSceneMode;
  /** 缓存键：音色标识（克隆 id + 参考音频指纹 / 预设名 / 捏声文案） */
  voiceKey: string;
  /** 缓存键：风格标识 */
  styleKey: string;
}

type VoiceResolver = (line: ScriptLine) => VoicePlan;

let voiceResolver: VoiceResolver = () => ({
  engine: 'system_tts',
  bookId: '',
  voiceKey: 'system',
  styleKey: '',
});

export function setVoiceResolver(fn: VoiceResolver): void {
  voiceResolver = fn;
}

/** 句内播放进度（独立 store，避免 100ms 级刷新重渲染整页句子列表） */
export interface PlaybackProgress {
  positionSec: number;
  durationSec: number | null;
  engine: TtsEngine | null;
  cached: boolean;
}

export const playbackProgress = createStore<PlaybackProgress>({
  positionSec: 0,
  durationSec: null,
  engine: null,
  cached: false,
});

export function usePlaybackProgress(): PlaybackProgress {
  const [value, setValue] = useState<PlaybackProgress>(() => playbackProgress.get());
  useEffect(() => playbackProgress.subscribe(() => setValue(playbackProgress.get())), []);
  return value;
}

function notify(text: string, kind: PlayerNotifyKind = 'info'): void {
  notifier(text, kind);
}

const initialSettings = loadSettings();

export const playerEngine = new PlayerEngine({
  rate: initialSettings.playback.rate,
  seekStepSec: initialSettings.playback.seekStepSec,
  // 系统离线 TTS 不支持句内定位，引擎据此把快进 / 快退降级为切句
  supportsPreciseSeek: ttsManager.supportsPreciseSeek,
});

let generation = 0;
let controller: AbortController | null = null;
let wakeLock: WakeLockHandle | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let rateWarned = false;

// --- 阅读进度落盘（节流 1s，暂停 / 章末立即 flush） ---

const PROGRESS_THROTTLE_MS = 1000;
let lastPersistedKey = '';
let progressTimer: ReturnType<typeof setTimeout> | null = null;

function snapshotKey(snapshot: PlayerSnapshot): string {
  return snapshot.chapterId ? `${snapshot.chapterId}:${snapshot.lineIndex}` : '';
}

function persistProgressNow(): void {
  if (progressTimer !== null) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
  const snapshot = playerEngine.getSnapshot();
  const key = snapshotKey(snapshot);
  if (!key || key === lastPersistedKey) return;
  lastPersistedKey = key;
  progressSink(snapshot.chapterId, snapshot.lineIndex);
}

function schedulePersistProgress(): void {
  if (progressTimer !== null) return;
  progressTimer = setTimeout(() => {
    progressTimer = null;
    persistProgressNow();
  }, PROGRESS_THROTTLE_MS);
}

let observedKey = '';
playerEngine.subscribe((snapshot) => {
  const key = snapshotKey(snapshot);
  if (key && key !== observedKey) {
    observedKey = key;
    schedulePersistProgress();
  }
  if (snapshot.status === 'paused' || snapshot.status === 'finished') persistProgressNow();
});

function bumpGeneration(): void {
  generation += 1;
  controller?.abort();
  controller = null;
  ttsManager.cancel();
}

async function acquireWakeLock(): Promise<void> {
  if (wakeLock || !loadSettings().playback.keepAwake) return;
  wakeLock = await requestWakeLock();
}

function releaseWakeLock(): void {
  const handle = wakeLock;
  wakeLock = null;
  if (handle) void handle.release();
}

function ensureTicker(): void {
  if (ticker !== null) return;
  ticker = setInterval(() => {
    const { fired } = playerEngine.tick();
    if (!fired) return;
    bumpGeneration();
    releaseWakeLock();
    notify('定时关闭已到，播放已暂停', 'info');
    stopTicker();
  }, 1000);
}

function stopTicker(): void {
  if (ticker === null) return;
  clearInterval(ticker);
  ticker = null;
}

function engineToMode(engine: TtsEngine): MimoMode | null {
  if (engine === 'mimo_clone') return 'mimo_clone';
  if (engine === 'mimo_design') return 'mimo_design';
  if (engine === 'mimo_preset') return 'mimo_preset';
  return null;
}

interface SynthesizeOptions {
  priority?: 'realtime' | 'batch';
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void;
}

type SynthResult = { bytes: Uint8Array; mimeType: 'audio/mpeg' | 'audio/wav' };

/** 同 cacheKey 的在途合成去重，避免预取与正式播放对同一句发两次请求 */
const inFlightSynthesis = new Map<string, Promise<SynthResult>>();

function synthesizeLine(
  plan: VoicePlan,
  line: ScriptLine,
  signal: AbortSignal,
  options: SynthesizeOptions = {},
): Promise<SynthResult> {
  const mode = engineToMode(plan.engine);
  if (!mode) return Promise.reject(new Error('当前音色不支持在线合成'));

  return mimoTtsClient
    .synthesize(
      {
        mode,
        text: line.text,
        styleTag: line.styleTag,
        roleStyle: plan.roleStyle,
        directingHint: plan.directingHint,
        clonedVoice: plan.clonedVoice,
        presetVoice: plan.presetVoice,
        designPrompt: plan.designPrompt,
        sceneMode: plan.sceneMode,
        priority: options.priority ?? 'realtime',
        onRateLimitCooldown: options.onRateLimitCooldown,
        signal,
      },
      loadSettings().mimo,
    )
    .then((result) => ({ bytes: result.bytes, mimeType: result.mimeType }));
}

function synthesizeOnce(
  key: string,
  plan: VoicePlan,
  line: ScriptLine,
  signal: AbortSignal,
  options: SynthesizeOptions = {},
): Promise<SynthResult> {
  const existing = inFlightSynthesis.get(key);
  if (existing) return existing;

  const promise = synthesizeLine(plan, line, signal, options).finally(() => {
    inFlightSynthesis.delete(key);
  });
  inFlightSynthesis.set(key, promise);
  return promise;
}

/** 走 HTMLAudio：缓存命中零消耗，未命中现合成并回写缓存 */
async function playLineWithAudio(
  plan: VoicePlan,
  line: ScriptLine,
  rate: number,
  startAtSec: number,
  aborter: AbortController,
): Promise<void> {
  const key = buildCacheKey({
    engine: plan.engine,
    voiceKey: plan.voiceKey,
    style: plan.styleKey,
    text: line.text,
  });

  let entry = await getCachedAudio(key);
  const cached = Boolean(entry);
  if (!entry) {
    const result = await synthesizeOnce(key, plan, line, aborter.signal);
    entry = await putCachedAudio({
      key,
      bookId: plan.bookId || 'unknown',
      bytes: result.bytes,
      mimeType: result.mimeType,
    });
  }
  if (aborter.signal.aborted) return;

  playerEngine.setSupportsPreciseSeek(true);
  playbackProgress.set({ positionSec: startAtSec, durationSec: null, engine: plan.engine, cached });

  const progressTimer = setInterval(() => {
    playbackProgress.set({
      positionSec: audioBackend.positionSec,
      durationSec: audioBackend.durationSec || null,
      engine: plan.engine,
      cached,
    });
  }, 200);

  const onAbort = (): void => audioBackend.stop();
  aborter.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await audioBackend.play(entry.blob, { rate, startAtSec });
  } finally {
    clearInterval(progressTimer);
    aborter.signal.removeEventListener('abort', onAbort);
    playbackProgress.set({ positionSec: 0, durationSec: null, engine: null, cached: false });
  }
}

let prefetchAborter: AbortController | null = null;

/** 后台串行预取后续句子；失败（含 429）静默，真正播到时会重试并提示 */
function schedulePrefetch(fromIndex: number): void {
  const prefetchCount = Math.max(0, Math.min(3, loadSettings().playback.prefetchCount));
  if (prefetchCount === 0) return;

  const snapshot = playerEngine.getSnapshot();
  const targets = snapshot.lines.slice(fromIndex, fromIndex + prefetchCount);
  if (targets.length === 0) return;

  prefetchAborter?.abort();
  const aborter = new AbortController();
  prefetchAborter = aborter;

  void (async () => {
    try {
      for (const line of targets) {
        if (aborter.signal.aborted) return;
        const plan = voiceResolver(line);
        if (!engineToMode(plan.engine)) continue;
        const key = buildCacheKey({
          engine: plan.engine,
          voiceKey: plan.voiceKey,
          style: plan.styleKey,
          text: line.text,
        });
        if (await getCachedAudio(key)) continue;
        const result = await synthesizeOnce(key, plan, line, aborter.signal, {
          priority: 'batch',
        });
        await putCachedAudio({
          key,
          bookId: plan.bookId || 'unknown',
          bytes: result.bytes,
          mimeType: result.mimeType,
        });
      }
    } catch {
      // 预取失败不影响当前播放
    } finally {
      if (prefetchAborter === aborter) prefetchAborter = null;
    }
  })();
}

/** 导出用：取一句音频（缓存优先，未命中现合成并回写），走 batch 冷却策略 */
export async function synthesizeLineAudio(
  line: ScriptLine,
  signal: AbortSignal,
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void,
): Promise<{ bytes: Uint8Array; mimeType: 'audio/mpeg' | 'audio/wav'; cached: boolean }> {
  const plan = voiceResolver(line);
  const mode = engineToMode(plan.engine);
  if (!mode) {
    throw new Error('当前离线音色无法导出音频，请先为角色绑定 MiMo 克隆 / 预置音色');
  }

  const key = buildCacheKey({
    engine: plan.engine,
    voiceKey: plan.voiceKey,
    style: plan.styleKey,
    text: line.text,
  });

  const hit = await getCachedAudio(key);
  if (hit) {
    const bytes = new Uint8Array(await hit.blob.arrayBuffer());
    return { bytes, mimeType: hit.mimeType as 'audio/mpeg' | 'audio/wav', cached: true };
  }

  const result = await synthesizeOnce(key, plan, line, signal, {
    priority: 'batch',
    onRateLimitCooldown,
  });
  await putCachedAudio({
    key,
    bookId: plan.bookId || 'unknown',
    bytes: result.bytes,
    mimeType: result.mimeType,
  });
  return { ...result, cached: false };
}

/** 句内进度跳转（仅音频模式，ratio ∈ [0,1]） */
export function seekWithinLine(ratio: number): void {
  if (!playerEngine.supportsPreciseSeek || !audioBackend.available) return;
  const duration = audioBackend.durationSec;
  if (duration <= 0) return;
  audioBackend.seek(duration * Math.min(1, Math.max(0, ratio)));
}

async function speakCurrentLine(startAtSec = 0): Promise<void> {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.status !== 'playing' || !snapshot.currentLine) return;

  const myGeneration = generation;
  const aborter = new AbortController();
  controller?.abort();
  controller = aborter;

  const line = snapshot.currentLine;
  const plan = voiceResolver(line);
  const useAudio = engineToMode(plan.engine) !== null;

  try {
    if (useAudio) {
      // 先挂预取再去合成当前句：预取排在串行链后面，当前句一开播它就能继续吃满额度
      schedulePrefetch(snapshot.lineIndex + 1);
      await playLineWithAudio(plan, line, snapshot.rate, startAtSec, aborter);
    } else {
      playerEngine.setSupportsPreciseSeek(false);
      const outcome = await ttsManager.speak(
        {
          text: line.text,
          engine: 'system_tts',
          rate: snapshot.rate,
        },
        aborter.signal,
      );

      if (!rateWarned && outcome.effectiveRate !== snapshot.rate) {
        rateWarned = true;
        notify(`系统离线音色最高支持 ${formatRate(outcome.effectiveRate)}，已自动夹紧`, 'info');
      }
    }

    if (myGeneration !== generation) return;

    const finished = playerEngine.finishCurrentLine();

    if (finished.chapterEnded) {
      persistProgressNow();

      if (finished.stoppedBySleepTimer) {
        notify('已播完本章，按定时关闭暂停', 'info');
        releaseWakeLock();
        return;
      }

      const next = await advanceHandler();
      if (!next) {
        releaseWakeLock();
        return;
      }

      // 切章后旧 speak 链已失效，重新起播下一章
      bumpGeneration();
      playerEngine.loadChapter(next.chapter, 0);
      playerEngine.play();
      notify(`已连播：${next.chapter.title}`, 'info');
      void speakCurrentLine();
      return;
    }

    if (playerEngine.getSnapshot().status === 'playing') {
      void speakCurrentLine();
    } else {
      releaseWakeLock();
    }
  } catch (error) {
    if (myGeneration !== generation) return;
    playerEngine.pause();
    releaseWakeLock();
    notify(error instanceof Error ? error.message : '语音合成失败，请重试', 'error');
  } finally {
    if (controller === aborter) controller = null;
  }
}

/** 判断当前引擎是否已加载指定章节（避免后台播放时重复重载打断） */
export function isChapterLoaded(chapterId: string): boolean {
  return playerEngine.getSnapshot().chapterId === chapterId;
}

/** 载入待朗读章节（不自动开始播放） */
export function loadChapter(
  chapter: Chapter,
  startLineIndex = 0,
  options: { skipFlush?: boolean } = {},
): void {
  if (options.skipFlush) {
    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    lastPersistedKey = `${chapter.id}:${startLineIndex}`;
    observedKey = lastPersistedKey;
  } else {
    // 切章前先把旧章最后位置落盘，避免被新章的进度覆盖
    persistProgressNow();
  }
  bumpGeneration();
  playerEngine.loadChapter(chapter, startLineIndex);
  if (playerEngine.getSnapshot().sleepTimer.mode === 'duration') ensureTicker();
}

export function play(): void {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.lines.length === 0) return;
  if (snapshot.status === 'playing') return;

  if (snapshot.status === 'finished') playerEngine.goToLine(0);
  playerEngine.play();
  void speakCurrentLine();
  void acquireWakeLock();
  ensureTicker();
}

export function pause(): void {
  if (playerEngine.getSnapshot().status !== 'playing') return;
  bumpGeneration();
  audioBackend.stop();
  playerEngine.pause();
  persistProgressNow();
  releaseWakeLock();
}

export function toggle(): void {
  if (playerEngine.getSnapshot().status === 'playing') pause();
  else play();
}

function moveLine(delta: number): void {
  const wasPlaying = playerEngine.getSnapshot().status === 'playing';
  bumpGeneration();
  if (delta > 0) playerEngine.nextLine();
  else playerEngine.prevLine();
  if (wasPlaying) void speakCurrentLine();
}

export function next(): void {
  moveLine(1);
}

export function prev(): void {
  moveLine(-1);
}

export function jumpToLine(index: number): void {
  const wasPlaying = playerEngine.getSnapshot().status === 'playing';
  bumpGeneration();
  playerEngine.goToLine(index);
  if (wasPlaying) void speakCurrentLine();
}

/** 时间位移：音频模式走真·秒级定位，系统离线 TTS 降级为切句 */
export function skipBy(deltaSec: number, positionSec = 0): SkipResult {
  const snapshot = playerEngine.getSnapshot();
  const wasPlaying = snapshot.status === 'playing';
  const duration = audioBackend.durationSec;
  const canPrecise =
    playerEngine.supportsPreciseSeek && audioBackend.available && duration > 0;

  if (canPrecise) {
    const position = audioBackend.positionSec || positionSec;
    const durations = snapshot.lines.map((_, index) =>
      index === snapshot.lineIndex ? duration : null,
    );
    const result = playerEngine.skip(deltaSec, durations, position);

    if (result.plan.lineIndex === snapshot.lineIndex) {
      // 句内位移：直接 seek，不打断播放
      audioBackend.seek(result.plan.offsetSec);
      return result;
    }

    bumpGeneration();
    if (wasPlaying) void speakCurrentLine(result.plan.offsetSec);
    return result;
  }

  bumpGeneration();
  const result = playerEngine.skip(deltaSec, [], positionSec);
  if (wasPlaying) void speakCurrentLine();
  return result;
}

export function setRate(rate: number): number {
  const applied = playerEngine.setRate(rate);
  patchSettings({ playback: { rate: applied } });

  if (playerEngine.getSnapshot().status === 'playing') {
    if (audioBackend.available) {
      // 音频后端可实时变速，绝不打断当前句
      audioBackend.setRate(applied);
    } else {
      // 系统离线 TTS 无法中途变速，只能从本句开头按新倍速重读
      bumpGeneration();
      void speakCurrentLine();
    }
  }
  return applied;
}

export function setSeekStep(seconds: number): number {
  const applied = playerEngine.setSeekStepSec(seconds);
  patchSettings({ playback: { seekStepSec: applied } });
  return applied;
}

export function setSleepTimer(mode: SleepTimerMode, minutes?: number): void {
  playerEngine.setSleepTimer(mode, minutes);
  if (mode === 'off') stopTicker();
  else ensureTicker();
}

export function releasePlaybackResources(): void {
  persistProgressNow();
  bumpGeneration();
  prefetchAborter?.abort();
  prefetchAborter = null;
  audioBackend.stop();
  releaseWakeLock();
  stopTicker();
}

/** 订阅播放快照 */
export function usePlayerSnapshot(): PlayerSnapshot {
  const [snapshot, setSnapshot] = useState<PlayerSnapshot>(() => playerEngine.getSnapshot());

  useEffect(() => playerEngine.subscribe(setSnapshot), []);

  return snapshot;
}
