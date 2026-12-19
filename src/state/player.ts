/**
 * 播放粘合层：把 PlayerEngine（纯状态）与 TtsManager（真实发声）连起来。
 * UI 只调用这里的动作函数，并通过 usePlayerSnapshot 订阅快照。
 *
 * 并发安全：所有会改变「正在朗读哪一句」的操作都会 bump generation，
 * 使旧的 speak Promise 落空，避免暂停后又被旧回调推进。
 */

import { useEffect, useState } from 'preact/hooks';
import type {
  AudioCacheEntry,
  Chapter,
  CloneSceneMode,
  ClonedVoice,
  MimoSettings,
  ScriptLine,
  TtsEngine,
} from '../types/models';
import {
  PlayerEngine,
  formatRate,
  resolveRateChangeAction,
  type PlayerSnapshot,
  type SkipResult,
  type SleepTimerMode,
} from '../core/playerEngine';
import { AudioPlaybackError, audioBackend, type AudioPlaybackFailureKind } from '../core/audioBackend';
import {
  buildCacheKey,
  deleteIndexedDbCachedAudioOnly,
  getAlternateCachedAudioSource,
  getCachedAudio,
  getCachedAudioWithSource,
  isValidAudioBytes,
  putCachedAudioIfCurrent,
  type CachedAudioHit,
  type CachedAudioSource,
} from '../core/audioCache';
import { bumpTelemetry, describeError, logDiag } from '../core/diagnostics';
import { validateAudioBlobPlayable } from '../core/audioBackend';
import { synthesizeCustomTts } from '../core/customTts';
import { mimoTtsClient, type MimoMode, type MimoSynthesisRequest } from '../core/mimoTts';
import { deleteNativeCachedAudioStrict, getNativeIdleCacheBridge, playbackHandoff } from '../core/nativeIdleCache';
import {
  coalesceLines,
  lineAtRatio,
  lineStartRatio,
  resolveSegmentSkip,
  segmentIndexOf,
  type LineSegment,
} from '../core/segmentPlanner';
import { SynthesisHub } from '../core/synthesisHub';
import { ttsManager } from '../core/ttsManager';
import { requestWakeLock, type WakeLockHandle } from '../core/wakeLock';
import { loadSettings, patchSettings } from '../storage/settings';
import { createStore } from './signal';

/** 单个合并段的目标字数上限（180–240 字，平衡请求量与单次时长） */
const SEGMENT_MAX_CHARS = 240;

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

/** 实时听书 429 阶梯冷却倒计时（驱动播放页内嵌横幅，不阻塞其它状态） */
export interface RealtimeCooldownState {
  active: boolean;
  remainingSec: number;
  attempt: number;
}

export const realtimeCooldown = createStore<RealtimeCooldownState>({
  active: false,
  remainingSec: 0,
  attempt: 0,
});

export function useRealtimeCooldown(): RealtimeCooldownState {
  const [value, setValue] = useState<RealtimeCooldownState>(() => realtimeCooldown.get());
  useEffect(() => realtimeCooldown.subscribe(() => setValue(realtimeCooldown.get())), []);
  return value;
}

let cooldownTicker: ReturnType<typeof setInterval> | null = null;

function startRealtimeCooldown(waitSec: number, attempt: number): void {
  if (cooldownTicker !== null) {
    clearInterval(cooldownTicker);
    cooldownTicker = null;
  }
  let remain = Math.max(1, Math.round(waitSec));
  realtimeCooldown.set({ active: true, remainingSec: remain, attempt });
  cooldownTicker = setInterval(() => {
    remain -= 1;
    if (remain <= 0) stopRealtimeCooldown();
    else realtimeCooldown.set({ active: true, remainingSec: remain, attempt });
  }, 1000);
}

function stopRealtimeCooldown(): void {
  if (cooldownTicker !== null) {
    clearInterval(cooldownTicker);
    cooldownTicker = null;
  }
  if (realtimeCooldown.get().active) {
    realtimeCooldown.set({ active: false, remainingSec: 0, attempt: 0 });
  }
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
/**
 * 当前句是否走音频链路（含「已发起请求、还在等 MiMo 返回」这段窗口）。
 * 这段窗口里 audioBackend 尚不可用，但改倍速绝不能取消合成重启本句。
 */
let audioLineActive = false;
/** 「改用离线音色继续」：该模型冷却未清除前持续用系统离线 TTS 连读，冷却归零后自动切回原音色 */
let systemFallback = false;
/** 当前正在播放的合并段上下文（供 skipBy 按段边界精确结算） */
let activePlayback: { segments: LineSegment[]; segmentIndex: number; plans: VoicePlan[] } | null = null;
/** 已知各段音频时长（秒），仅由已播放/已缓存元数据填充，绝不为算时长额外发起云端请求 */
const knownSegmentDurations = new Map<string, number>();
/** 暂停态跨段/句内跳转后的目标起播秒数（下次 play() 时消费） */
let pausedSeekOffsetSec = 0;
/** 已朗读过章节标题的 chapterId，避免同章内反复朗读标题 */
let spokenTitleChapterId = '';

export function recordKnownSegmentDuration(key: string, durationSec: number): void {
  if (key && Number.isFinite(durationSec) && durationSec > 0) {
    knownSegmentDurations.set(key, durationSec);
  }
}

export function clearKnownSegmentDurationsForTest(): void {
  knownSegmentDurations.clear();
  pausedSeekOffsetSec = 0;
  spokenTitleChapterId = '';
}

/** Cache-key write generations prevent older normal work from overwriting forced corrections. */
const cacheWriteEpoch = new Map<string, number>();

function readCacheWriteEpoch(key: string): number {
  return cacheWriteEpoch.get(key) ?? 0;
}

function advanceCacheWriteEpoch(key: string): number {
  const epoch = readCacheWriteEpoch(key) + 1;
  cacheWriteEpoch.set(key, epoch);
  return epoch;
}

function ephemeralAudioEntry(key: string, bookId: string, audio: SynthResult): AudioCacheEntry {
  const blob = audioBlob(audio.bytes, audio.mimeType);
  return {
    key,
    bookId,
    mimeType: audio.mimeType,
    blob,
    sizeBytes: audio.bytes.byteLength,
    createdAt: Date.now(),
  };
}

function audioBlob(bytes: Uint8Array, mimeType: SynthResult['mimeType']): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer as ArrayBuffer], { type: mimeType });
}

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
  // 任何「换句 / 暂停 / 跳转」都意味着当前音频链路已被拆除
  audioLineActive = false;
  activePlayback = null;
  stopRealtimeCooldown();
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
    // 定时关闭：后台预取不再需要，立即释放以节省额度
    cancelPrefetches();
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

export function engineToMode(engine: TtsEngine): MimoMode | null {
  if (engine === 'mimo_clone') return 'mimo_clone';
  if (engine === 'mimo_design') return 'mimo_design';
  if (engine === 'mimo_preset') return 'mimo_preset';
  return null;
}

export function isOnlineAudioEngine(engine: TtsEngine): boolean {
  return engineToMode(engine) !== null || engine === 'custom_tts';
}

interface SynthesizeOptions {
  priority?: 'realtime' | 'batch' | 'preview' | 'prefetch';
  settings?: MimoSettings;
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void;
}

type SynthResult = { bytes: Uint8Array; mimeType: 'audio/mpeg' | 'audio/wav' };

/** 同 cacheKey 的在途合成共享（等待者计数，见 synthesisHub 注释） */
const synthesisHub = new SynthesisHub<SynthResult>();

function synthesizeLine(
  plan: VoicePlan,
  line: ScriptLine,
  signal: AbortSignal,
  options: SynthesizeOptions = {},
): Promise<SynthResult> {
  if (plan.engine === 'custom_tts') {
    return synthesizeCustomTts(
      { text: line.text, voice: plan.presetVoice, signal },
      loadSettings().customTts,
    ).then((result) => ({ bytes: result.bytes, mimeType: result.mimeType }));
  }
  const mode = engineToMode(plan.engine);
  if (!mode) return Promise.reject(new Error('当前音色不支持在线合成'));

  return mimoTtsClient
    .synthesize(
      {
        mode,
        text: line.text,
        styleTag: line.styleTag,
        inlineTag: line.inlineTag,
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
      options.settings ?? loadSettings().mimo,
    )
    .then((result) => ({ bytes: result.bytes, mimeType: result.mimeType }));
}

function cacheKeyFor(plan: VoicePlan, line: ScriptLine): string {
  return buildCacheKey({
    engine: plan.engine,
    voiceKey: plan.voiceKey,
    style: plan.styleKey,
    text: line.text,
  });
}

/** 合成一段合并文本（多句合并块专用；无 styleTag/directingHint） */
function synthesizeSegmentText(
  plan: VoicePlan,
  text: string,
  signal: AbortSignal,
  options: SynthesizeOptions = {},
): Promise<SynthResult> {
  if (plan.engine === 'custom_tts') {
    return synthesizeCustomTts(
      { text, voice: plan.presetVoice, signal },
      loadSettings().customTts,
    ).then((result) => ({ bytes: result.bytes, mimeType: result.mimeType }));
  }
  const mode = engineToMode(plan.engine);
  if (!mode) return Promise.reject(new Error('当前音色不支持在线合成'));

  return mimoTtsClient
    .synthesize(
      {
        mode,
        text,
        roleStyle: plan.roleStyle,
        clonedVoice: plan.clonedVoice,
        presetVoice: plan.presetVoice,
        designPrompt: plan.designPrompt,
        sceneMode: plan.sceneMode,
        priority: options.priority ?? 'realtime',
        onRateLimitCooldown: options.onRateLimitCooldown,
        signal,
      },
      options.settings ?? loadSettings().mimo,
    )
    .then((result) => ({ bytes: result.bytes, mimeType: result.mimeType }));
}

function segmentCacheKey(plan: VoicePlan, segment: LineSegment): string {
  return buildCacheKey({
    engine: plan.engine,
    voiceKey: plan.voiceKey,
    style: plan.styleKey,
    text: segment.text,
  });
}

/** 供播放与原生后台缓存共享的唯一段级缓存键计算（确保前后台缓存键零漂移） */
export function computeSegmentCacheKey(plan: VoicePlan, segment: LineSegment): string {
  return segment.lines.length > 1
    ? segmentCacheKey(plan, segment)
    : cacheKeyFor(plan, segment.lines[0]);
}

/**
 * 后台缓存与播放交接（P2 并发去重 / 交接超时与取消）：
 * 若 Android 原生 Worker 正在合成同一段，等待其落盘而不是再发一次请求。
 * 在途查询、读缓存、末次补查**全部**受同一个可取消截止时间约束（单次操作另有上限，防桥接卡死）；
 * 超时/取消时若原生仍持有该段，先做取消交接（暂停后台缓存接管该段），再把控制权交回前台自行合成。
 */
export async function waitForNativeInFlightSegment(
  key: string,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<CachedAudioHit | undefined> {
  const bridge = getNativeIdleCacheBridge();
  const getInFlight = bridge?.getInFlightCacheKey?.bind(bridge);
  if (!getInFlight) return undefined;
  const deadline = Date.now() + timeoutMs;
  // 单次操作守卫：超时取「本次预算」与「硬截止」较小者，并可被 signal 立即取消
  const withBudget = <T>(task: Promise<T>, budgetMs: number, hardDeadline: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void => finish(() => reject(new Error('aborted')));
      const budget = Math.max(0, Math.min(budgetMs, hardDeadline - Date.now()));
      const timer = setTimeout(() => finish(() => reject(new Error('timeout'))), budget);
      if (signal) {
        if (signal.aborted) {
          finish(() => reject(new Error('aborted')));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      task.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  const readInFlightResult = async (
    hardDeadline: number,
  ): Promise<{ timedOut: boolean; value: string | null }> => {
    try {
      const res = await withBudget(getInFlight(), 5000, hardDeadline);
      return { timedOut: false, value: res?.cacheKey ?? null };
    } catch {
      // 超时/取消/异常：无法判定原生是否仍在途 → 标记 timedOut，进 teardown 交接而非误判“已结束”
      return { timedOut: true, value: null };
    }
  };
  const readCache = async (hardDeadline: number, capMs = 3000): Promise<CachedAudioHit | undefined> => {
    try {
      return await withBudget(getCachedAudioWithSource(key), capMs, hardDeadline);
    } catch {
      return undefined;
    }
  };
  const sleepInterruptible = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const onAbort = (): void => finish();
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  const handoff = playbackHandoff();
  if (handoff) {
    await handoff;
    signal?.throwIfAborted();
    return getCachedAudioWithSource(key);
  }
  const first = await readInFlightResult(deadline);
  if (first.timedOut || first.value !== key) return undefined;
  while (Date.now() < deadline) {
    if (signal?.aborted) break;
    const hit = await readCache(deadline);
    if (hit) return hit;
    // 命中不到缓存且已接近/到达截止或已取消：直接进 teardown，避免在循环内误判“原生已结束”而漏掉 pause
    if (signal?.aborted || Date.now() >= deadline) break;
    const state = await readInFlightResult(deadline);
    if (state.timedOut) break; // 无法判定原生是否仍在途 → 进 teardown 交接
    if (state.value !== key) return await readCache(deadline, 2000);
    await sleepInterruptible(150);
  }
  // 用户取消（停止播放）：不打断后台缓存，直接交回前台
  if (signal?.aborted) return undefined;
  // 真正超时：用「独立短预算」（不复用已过期的 deadline）做取消交接，确保 pause 真能执行
  const teardownDeadline = Date.now() + 1500;
  const teardown = await readInFlightResult(teardownDeadline);
  if (!teardown.timedOut && teardown.value === key && bridge?.pause) {
    try {
      await withBudget(
        bridge.pause({ forPlayback: true, reason: '前台播放优先，暂停后台缓存以接管该段' }),
        1500,
        teardownDeadline,
      );
    } catch {
      // 交接取消失败不阻断前台合成
    }
  }
  return await readCache(teardownDeadline, 2000);
}

/** 构造与前台实时播放 100% 一致的段级 MiMo 合成请求（供原生后台 Worker 复用） */
export function buildSegmentMimoRequest(
  plan: VoicePlan,
  segment: LineSegment,
): MimoSynthesisRequest | null {
  const mode = engineToMode(plan.engine);
  if (!mode) return null;
  const single = segment.lines.length === 1 ? segment.lines[0] : null;
  if (single) {
    return {
      mode,
      text: single.text,
      styleTag: single.styleTag,
      inlineTag: single.inlineTag,
      roleStyle: plan.roleStyle,
      directingHint: plan.directingHint,
      clonedVoice: plan.clonedVoice,
      presetVoice: plan.presetVoice,
      designPrompt: plan.designPrompt,
      sceneMode: plan.sceneMode,
      priority: 'batch',
    };
  }
  return {
    mode,
    text: segment.text,
    roleStyle: plan.roleStyle,
    clonedVoice: plan.clonedVoice,
    presetVoice: plan.presetVoice,
    designPrompt: plan.designPrompt,
    sceneMode: plan.sceneMode,
    priority: 'batch',
  };
}

/** 段级合成：单句（可能含 styleTag/directingHint）走 synthesizeLine，多句块走整段文本 */
function synthSegment(
  plan: VoicePlan,
  segment: LineSegment,
  signal: AbortSignal,
  options: SynthesizeOptions = {},
): Promise<SynthResult> {
  const single = segment.lines.length === 1 ? segment.lines[0] : null;
  if (single) return synthesizeLine(plan, single, signal, options);
  return synthesizeSegmentText(plan, segment.text, signal, options);
}

function requestSegmentSynthesis(
  key: string,
  plan: VoicePlan,
  segment: LineSegment,
  signal: AbortSignal | undefined,
  options: SynthesizeOptions = {},
): Promise<SynthResult> {
  return synthesisHub.request(key, (inner) => synthSegment(plan, segment, inner, options), signal);
}

/**
 * 把当前章节按「同说话人 + 同解析音色 + 无独立标签」合并成段，并返回每行解析出的配音计划。
 * 每次开播前重算（O(lines)），音色绑定变化后立即生效，无需重建解析结果。
 */
export function planChapterSegments(
  lines: readonly ScriptLine[] = playerEngine.getSnapshot().lines,
  resolveVoice: VoiceResolver = voiceResolver,
): { segments: LineSegment[]; plans: VoicePlan[] } {
  const plans = lines.map(resolveVoice);
  const keyOf = (line: ScriptLine, i: number): string => {
    const plan = plans[i];
    if (line.skip) return ''; // 跳过行不参与合并
    if (!isOnlineAudioEngine(plan.engine)) return ''; // 离线音色不合并
    return `${plan.engine}|${plan.voiceKey}|${plan.styleKey}`;
  };
  const segments = coalesceLines(lines, keyOf, { maxChars: SEGMENT_MAX_CHARS });
  return { segments, plans };
}

/** 走 HTMLAudio 播放一个「段」（1 句或多句合并块），按字符占比推进句级高亮。 */
async function playSegmentWithAudio(
  plan: VoicePlan,
  segment: LineSegment,
  lineIndex: number,
  startAtSec: number,
  aborter: AbortController,
): Promise<void> {
  const multi = segment.lines.length > 1;
  const key = multi ? segmentCacheKey(plan, segment) : cacheKeyFor(plan, segment.lines[0]);
  const writeEpoch = readCacheWriteEpoch(key);

  const hit = await getCachedAudioWithSource(key);
  let entry = hit?.entry;
  let cacheSource: CachedAudioSource | undefined = hit?.source;
  if (!entry) {
    // 后台原生 Worker 可能正在合成同一段：等待其落盘，避免并发送两份请求
    const inFlight = await waitForNativeInFlightSegment(key, aborter.signal);
    if (inFlight) {
      entry = inFlight.entry;
      cacheSource = inFlight.source;
    }
  }
  const cached = Boolean(entry);
  if (!entry) {
    const result = await requestSegmentSynthesis(key, plan, segment, aborter.signal, {
      onRateLimitCooldown: (waitSec, attempt) => startRealtimeCooldown(waitSec, attempt),
    });
    if (readCacheWriteEpoch(key) === writeEpoch) {
      entry = await putCachedAudioIfCurrent({
        key,
        bookId: plan.bookId || 'unknown',
        bytes: result.bytes,
        mimeType: result.mimeType,
  }, () => readCacheWriteEpoch(key) === writeEpoch && !aborter.signal.aborted);
      if (entry) cacheSource = 'indexeddb';
      else {
        const latest = await getCachedAudioWithSource(key);
        if (latest) {
          entry = latest.entry;
          cacheSource = latest.source;
        } else {
          entry = ephemeralAudioEntry(key, plan.bookId || 'unknown', result);
          cacheSource = undefined;
        }
      }
    } else {
      // 此请求早于强制重合成，优先播放更正后的 IDB 版本且绝不回写旧结果。
      const latest = await getCachedAudioWithSource(key);
      if (latest) {
        entry = latest.entry;
        cacheSource = latest.source;
      } else {
        entry = ephemeralAudioEntry(key, plan.bookId || 'unknown', result);
        cacheSource = undefined;
      }
    }
  }
  if (aborter.signal.aborted) return;

  // 段音频已就绪：清掉可能残留的限流倒计时横幅，再预取下一段（不抢队头）
  stopRealtimeCooldown();
  schedulePrefetch(segment.endIndex + 1);

  playerEngine.setSupportsPreciseSeek(true);
  // 从段内某一句中途开始：按该句字符起点比例 seek，避免重放整块之前的句子
  const startFraction = lineIndex > segment.startIndex ? lineStartRatio(segment, lineIndex) : 0;
  playbackProgress.set({ positionSec: startAtSec, durationSec: null, engine: plan.engine, cached });

  // 段内中途起播时，元数据 ready 前 position≈0 会把高亮拉回段首；等初始 seek 落地后再回写高亮
  let initialSeekPending = startFraction > 0;
  const progressTimer = setInterval(() => {
    const position = audioBackend.positionSec;
    const duration = audioBackend.durationSec;
    if (duration > 0) recordKnownSegmentDuration(key, duration);
    if (initialSeekPending) {
      if (position > 0) initialSeekPending = false;
    } else if (multi && duration > 0) {
      // 块内按字符占比把播放位置映射回「当前高亮句」
      const targetLine = lineAtRatio(segment, position / duration);
      if (playerEngine.getSnapshot().lineIndex !== targetLine) playerEngine.goToLine(targetLine);
    }
    playbackProgress.set({
      positionSec: position,
      durationSec: duration || null,
      engine: plan.engine,
      cached,
    });
  }, 200);

  const onAbort = (): void => audioBackend.stop();
  aborter.signal.addEventListener('abort', onAbort, { once: true });

  try {
    // 合成等待期间用户可能拖过倍速：开播时读最新值
    const liveRate = playerEngine.getSnapshot().rate;
    const playOptions = {
      rate: liveRate,
      startAtSec,
      startAtFraction: startFraction > 0 ? startFraction : undefined,
    };
    const myGeneration = generation;
    const stale = (): boolean => aborter.signal.aborted || generation !== myGeneration;
    const shortKey = key.slice(0, 8);

    type PlayResult = { ok: true } | { ok: false; kind: AudioPlaybackFailureKind; error: unknown };

    // 单次播放的完整事件统一在这一个方法里记录：主来源与备用来源语义完全一致
    // requested → started → ended / interrupted / decode_failed / playback_failed
    const playOnce = async (
      blob: Blob,
      source: CachedAudioSource | undefined,
      fallback: boolean,
    ): Promise<PlayResult> => {
      const sourceName = source ?? 'unknown';
      bumpTelemetry('audioRequested');
      logDiag('info', 'player.audio.requested', { lineIndex, source: sourceName, cacheKey: shortKey, fallback });
      try {
        await audioBackend.play(blob, {
          ...playOptions,
          onPlaying: () => {
            bumpTelemetry('audioStarted');
            logDiag('info', 'player.audio.started', {
              lineIndex,
              source: sourceName,
              cacheKey: shortKey,
              fallback,
            });
          },
        });
        bumpTelemetry('audioEnded');
        logDiag('info', 'player.audio.ended', { lineIndex, source: sourceName, cacheKey: shortKey, fallback });
        return { ok: true };
      } catch (error) {
        const kind = error instanceof AudioPlaybackError ? error.kind : 'unknown';
        if (kind === 'interrupted' || aborter.signal.aborted) {
          bumpTelemetry('audioInterrupted');
          logDiag('info', 'player.audio.interrupted', {
            lineIndex,
            source: sourceName,
            cacheKey: shortKey,
            fallback,
          });
        } else if (kind === 'decode') {
          bumpTelemetry('audioDecodeFailed');
          logDiag('warn', 'player.audio.decode_failed', {
            lineIndex,
            source: sourceName,
            cacheKey: shortKey,
            fallback,
            bytes: blob.size,
            mimeType: blob.type,
            errorKind: kind,
          });
        } else {
          bumpTelemetry('audioPlaybackFailed');
          logDiag('warn', 'player.audio.playback_failed', {
            lineIndex,
            source: sourceName,
            cacheKey: shortKey,
            fallback,
            errorKind: kind,
          });
        }
        return { ok: false, kind, error };
      }
    };

    const first = await playOnce(entry.blob, cacheSource, false);
    if (first.ok) return;
    if (stale()) return;
    // 只有「确认解码失败」才进入坏缓存处理；permission/unsupported/unknown 不得删缓存
    if (first.kind !== 'decode') throw first.error;

    const failedSource = cacheSource;
    const alternate = failedSource ? await getAlternateCachedAudioSource(key, failedSource) : undefined;
    if (stale()) return;
    if (!alternate) throw first.error;
    bumpTelemetry('audioFallback');
    logDiag('info', 'player.audio.fallback', {
      lineIndex,
      from: failedSource,
      to: alternate.source,
      cacheKey: shortKey,
    });
    // 先验证备用音频真的能播完，再清理原副本（避免在备用可用前就删除有效数据）；最多回退一次
    const second = await playOnce(alternate.entry.blob, alternate.source, true);
    if (stale()) return;
    if (!second.ok) throw second.error;
    // 清理是独立维护操作：失败只告警，绝不能让已成功播完的播放因清理异常中断
    try {
      // 只清已确认坏的单侧记录，绝不能用 deleteCachedAudio（会连另一侧有效副本一起删）
      if (failedSource === 'indexeddb') await deleteIndexedDbCachedAudioOnly(key);
      else await deleteNativeCachedAudioStrict(key);
    } catch (cleanupError) {
      logDiag('warn', 'player.cache.cleanup_failed', {
        cacheKey: shortKey,
        source: failedSource,
        errorKind: cleanupError instanceof Error ? cleanupError.name : 'unknown',
      });
    }
    if (stale()) return;
    entry = alternate.entry;
    cacheSource = alternate.source;
  } finally {
    clearInterval(progressTimer);
    aborter.signal.removeEventListener('abort', onAbort);
    playbackProgress.set({ positionSec: 0, durationSec: null, engine: null, cached: false });
  }
}

/** 在途预取任务：key → 该任务独占的取消句柄（不影响正在被播放复用的请求） */
const prefetchTasks = new Map<string, AbortController>();

function cancelPrefetches(): void {
  for (const controller of prefetchTasks.values()) controller.abort();
  prefetchTasks.clear();
}

/**
 * 后台串行预取后续「段」。
 * - 从 fromLineIndex 起的若干段（按 prefetchCount）；克隆段最多预取 1 段，避免突发
 * - 只保留仍在目标集合内的预取，离开集合立即取消
 * - 失败（含 429 冷却与主动取消）静默，真正播到时会重试并提示
 */
function schedulePrefetch(fromLineIndex: number): void {
  const prefetchCount = Math.max(0, Math.min(3, loadSettings().playback.prefetchCount));
  const wanted = new Map<string, { plan: VoicePlan; segment: LineSegment }>();

  if (prefetchCount > 0) {
    const { segments, plans } = planChapterSegments();
    const found = segmentIndexOf(segments, fromLineIndex);
    const startSeg = found < 0 ? segments.length : found;
    let cloneAdded = 0;
    let added = 0;
    for (let s = startSeg; s < segments.length && added < prefetchCount; s += 1) {
      const segment = segments[s];
      const plan = plans[segment.startIndex];
      if (!isOnlineAudioEngine(plan.engine)) continue;
      // 克隆每次请求都要重传参考音频，后台最多预取 1 段，避免突发打穿限流
      if (plan.engine === 'mimo_clone') {
        if (cloneAdded >= 1) continue;
        cloneAdded += 1;
      }
      const key =
        segment.lines.length > 1
          ? segmentCacheKey(plan, segment)
          : cacheKeyFor(plan, segment.lines[0]);
      wanted.set(key, { plan, segment });
      added += 1;
    }
  }

  for (const [key, controller] of prefetchTasks) {
    if (wanted.has(key)) continue;
    controller.abort();
    prefetchTasks.delete(key);
  }

  for (const [key, job] of wanted) {
    if (prefetchTasks.has(key)) continue;
    const controller = new AbortController();
    const writeEpoch = readCacheWriteEpoch(key);
    prefetchTasks.set(key, controller);

    void (async () => {
      try {
        if (await getCachedAudio(key)) return;
        // 预取也参与原生在途请求协调：原生 Worker 正在合成同一段时等待落盘，避免重复提交
        if (await waitForNativeInFlightSegment(key, controller.signal)) return;
        const result = await requestSegmentSynthesis(key, job.plan, job.segment, controller.signal, {
          priority: 'prefetch',
        });
        if (readCacheWriteEpoch(key) === writeEpoch) {
          await putCachedAudioIfCurrent({
            key,
            bookId: job.plan.bookId || 'unknown',
            bytes: result.bytes,
            mimeType: result.mimeType,
          }, () => readCacheWriteEpoch(key) === writeEpoch && !controller.signal.aborted);
        }
      } catch {
        // 预取失败不影响当前播放
      } finally {
        if (prefetchTasks.get(key) === controller) prefetchTasks.delete(key);
      }
    })();
  }
}

export interface ChapterExportabilityReport {
  exportableLines: number;
  offlineLines: number;
  offlineCharacters: Array<{ speakerId: string; name: string; count: number }>;
}

/** 导出前预检：提前列出使用系统离线音色（不可导出）的角色与句数，避免先消耗在线额度 */
export function inspectChapterExportability(
  chapter: Chapter,
  speakerNameLookup?: (speakerId: string) => string,
): ChapterExportabilityReport {
  let exportableLines = 0;
  let offlineLines = 0;
  const offlineMap = new Map<string, { speakerId: string; name: string; count: number }>();

  for (const line of chapter.lines) {
    if (line.skip || !line.text.trim()) continue;
    const plan = voiceResolver(line);
    if (isOnlineAudioEngine(plan.engine)) {
      exportableLines += 1;
    } else {
      offlineLines += 1;
      const spId = line.speakerId || 'narrator';
      const existing = offlineMap.get(spId);
      if (existing) {
        existing.count += 1;
      } else {
        const label =
          speakerNameLookup?.(spId) ??
          (spId === 'narrator' || spId === 'unknown' || spId.endsWith(':narrator') ? '旁白' : spId);
        offlineMap.set(spId, { speakerId: spId, name: label, count: 1 });
      }
    }
  }

  return {
    exportableLines,
    offlineLines,
    offlineCharacters: [...offlineMap.values()].sort((a, b) => b.count - a.count),
  };
}

/** 导出用：把章节按段规划（与播放一致的合并规则） */
export function planChapterExportSegments(chapter: Chapter): LineSegment[] {
  return planChapterSegments(chapter.lines).segments;
}

/** 导出用：取一段音频（缓存优先，未命中现合成并回写），走 batch 冷却策略 */
export async function synthesizeSegmentAudio(
  segment: LineSegment,
  signal: AbortSignal,
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void,
): Promise<{ bytes: Uint8Array; mimeType: 'audio/mpeg' | 'audio/wav'; cached: boolean }> {
  const plan = voiceResolver(segment.lines[0]);
  if (!isOnlineAudioEngine(plan.engine)) {
    throw new Error('当前离线音色无法导出音频，请先为角色绑定 MiMo 或自定义 TTS 音色');
  }
  const result = await cacheSegmentAudio(plan, segment, signal, { onRateLimitCooldown });
  if (!result.cached) return { ...result.audio, cached: false };
  const bytes = new Uint8Array(await result.entry.blob.arrayBuffer());
  return { bytes, mimeType: result.entry.mimeType as 'audio/mpeg' | 'audio/wav', cached: true };
}

/** 批量任务共用：已缓存时只取记录，只有导出才需读取音频字节。 */
export async function cacheSegmentAudio(
  plan: VoicePlan,
  segment: LineSegment,
  signal: AbortSignal,
  options: Pick<SynthesizeOptions, 'onRateLimitCooldown' | 'settings'> = {},
) {
  const multi = segment.lines.length > 1;
  const key = multi ? segmentCacheKey(plan, segment) : cacheKeyFor(plan, segment.lines[0]);
  const writeEpoch = readCacheWriteEpoch(key);

  signal.throwIfAborted();
  const hit = await getCachedAudio(key);
  signal.throwIfAborted();
  if (hit) return { entry: hit, cached: true as const };

  // 若原生后台 Worker 正在合成同一段，等待其结果而非重复提交（P2 并发去重）
  const inFlight = await waitForNativeInFlightSegment(key, signal);
  if (inFlight) return { entry: inFlight.entry, cached: true as const };

  const result = await requestSegmentSynthesis(key, plan, segment, signal, {
    ...options,
    priority: 'batch',
  });
  signal.throwIfAborted();
  if (readCacheWriteEpoch(key) !== writeEpoch) {
    const latest = await getCachedAudio(key);
    signal.throwIfAborted();
    return latest ? { entry: latest, cached: true as const } : { audio: result, cached: false as const };
  }
  const entry = await putCachedAudioIfCurrent({
    key,
    bookId: plan.bookId || 'unknown',
    bytes: result.bytes,
    mimeType: result.mimeType,
  }, () => readCacheWriteEpoch(key) === writeEpoch && !signal.aborted);
  if (!entry) {
    const latest = await getCachedAudio(key);
    signal.throwIfAborted();
    return latest ? { entry: latest, cached: true as const } : { audio: result, cached: false as const };
  }
  return { audio: result, cached: false as const };
}

/**
 * 强制为单句重新合成，供逐句试听与「保存并重新合成」使用。
 *
 * 该路径有意不经过普通缓存命中、原生在途交接或 SynthesisHub：用户明确要求
 * 即使正常 cache key 已存在，也要产生一次新的在线请求。有效响应先校验格式，
 * 再按模式决定是否覆盖同一个单句缓存键；preview 永远不写缓存。
 */
export async function forceSynthesizeLineAudio(
  line: ScriptLine,
  options: {
    cacheMode?: 'preview' | 'replace';
    signal?: AbortSignal;
    settings?: MimoSettings;
  } = {},
): Promise<{
  key: string;
  bytes: Uint8Array;
  mimeType: 'audio/wav' | 'audio/mpeg';
  cacheUpdated: boolean;
}> {
  const plan = voiceResolver(line);
  if (!isOnlineAudioEngine(plan.engine)) throw new Error('当前离线音色无法强制合成音频');

  const key = cacheKeyFor(plan, line);
  const cacheMode = options.cacheMode ?? 'preview';
  // Advance before awaiting the network so normal playback/prefetch/export writes
  // that are already in flight cannot commit their stale response afterwards.
  const writeEpoch = cacheMode === 'replace' ? advanceCacheWriteEpoch(key) : readCacheWriteEpoch(key);
  const result = await synthesizeLine(plan, line, options.signal ?? new AbortController().signal, {
    priority: 'preview',
    settings: options.settings,
  });
  if (!isValidAudioBytes(result.bytes, result.mimeType)) {
    throw new Error('MiMo 返回了无效音频，原缓存未替换');
  }
  if (options.signal?.aborted) throw new Error('请求已取消，原缓存未替换');
  await validateAudioBlobPlayable(audioBlob(result.bytes, result.mimeType), { signal: options.signal });
  if (options.signal?.aborted) throw new Error('请求已取消，原缓存未替换');

  if (cacheMode === 'preview') {
    return { key, bytes: result.bytes, mimeType: result.mimeType, cacheUpdated: false };
  }

  const entry = await putCachedAudioIfCurrent({
    key,
    bookId: plan.bookId || 'unknown',
    bytes: result.bytes,
    mimeType: result.mimeType,
  }, () => readCacheWriteEpoch(key) === writeEpoch && !options.signal?.aborted, options.signal);
  if (!entry) throw new Error('该句音频已被更新或请求已取消，未覆盖缓存');
  try {
    // IDB 已成功写入后再清理同键原生副本，避免原生旧副本遮蔽新结果；
    // 清理失败只告警，不能把已经成功替换的前台缓存判成失败。
    await deleteNativeCachedAudioStrict(key);
  } catch (cleanupError) {
    logDiag('warn', 'player.cache.cleanup_failed', {
      cacheKey: key.slice(0, 8),
      source: 'native',
      errorKind: cleanupError instanceof Error ? cleanupError.name : 'unknown',
    });
  }
  return { key, bytes: result.bytes, mimeType: result.mimeType, cacheUpdated: true };
}

/** 句内进度跳转（仅音频模式，ratio ∈ [0,1]） */
export function seekWithinLine(ratio: number): void {
  if (!playerEngine.supportsPreciseSeek || !audioBackend.available) return;
  const duration = audioBackend.durationSec;
  if (duration <= 0) return;
  const clamped = Math.min(1, Math.max(0, ratio));
  const target = duration * clamped;
  audioBackend.seek(target);
  // 合并段内拖动进度条：立即按字符占比回写高亮句，避免 200ms 采样滞后
  if (activePlayback && activePlayback.segments.length > 0) {
    const seg =
      activePlayback.segments[Math.min(activePlayback.segmentIndex, activePlayback.segments.length - 1)];
    const lineIdx = lineAtRatio(seg, clamped);
    if (playerEngine.getSnapshot().lineIndex !== lineIdx) playerEngine.goToLine(lineIdx);
  }
  // 立刻回写进度：200ms 采样间隔会让点击后的 UI 明显滞后
  const current = playbackProgress.get();
  playbackProgress.set({ ...current, positionSec: target, durationSec: duration });
}

async function speakCurrentLine(startAtSec = 0): Promise<void> {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.status !== 'playing' || !snapshot.currentLine) return;

  const myGeneration = generation;
  const aborter = new AbortController();
  controller?.abort();
  controller = aborter;

  const line = snapshot.currentLine;
  // 当前行所在的「合成段」（相邻同说话人/同音色短句会合并成块只发一次请求）
  const { segments, plans } = planChapterSegments();
  const segIdx = Math.max(0, segmentIndexOf(segments, snapshot.lineIndex));
  const segment: LineSegment =
    segments[segIdx] ?? {
      startIndex: snapshot.lineIndex,
      endIndex: snapshot.lineIndex,
      lines: [line],
      text: line.text,
      charCounts: [line.text.length],
      totalChars: line.text.length,
    };
  const plan = plans[segment.startIndex] ?? voiceResolver(line);
  const mode = engineToMode(plan.engine);
  // 离线兜底：若该模型仍在限流冷却则继续离线连读；冷却已解除（或本就是离线句）则恢复原绑定
  if (systemFallback && (mode === null || mimoTtsClient.getCooldownRemainingSec(mode) <= 0)) {
    systemFallback = false;
  }
  const useAudio = isOnlineAudioEngine(plan.engine) && !systemFallback;
  const skipLine = line.skip === true;

  // M2-1 可选章节标题朗读：仅在章首第 0 句起播时由旁白独立朗读标题，不修改原书行号与 AI 断点
  const shouldReadTitle =
    Boolean(loadSettings().playback.readChapterTitle) &&
    snapshot.lineIndex === 0 &&
    startAtSec === 0 &&
    Boolean(snapshot.chapterTitle.trim()) &&
    spokenTitleChapterId !== snapshot.chapterId;
  if (shouldReadTitle) {
    spokenTitleChapterId = snapshot.chapterId;
    const titleLine: ScriptLine = {
      id: `${snapshot.chapterId}:__title__`,
      index: -1,
      text: snapshot.chapterTitle.trim(),
      isDialogue: false,
      speakerId: 'narrator',
    };
    const titlePlan = voiceResolver(titleLine);
    try {
      if (isOnlineAudioEngine(titlePlan.engine) && !systemFallback) {
        const titleSeg: LineSegment = {
          startIndex: 0,
          endIndex: 0,
          lines: [titleLine],
          text: titleLine.text,
          charCounts: [titleLine.text.length],
          totalChars: titleLine.text.length,
        };
        await playSegmentWithAudio(titlePlan, titleSeg, 0, 0, aborter);
      } else {
        await ttsManager.speak(
          { text: titleLine.text, engine: 'system_tts', rate: snapshot.rate },
          aborter.signal,
        );
      }
    } catch {
      // 标题朗读异常不阻断正文播放
      if (myGeneration !== generation || aborter.signal.aborted) return;
    }
    if (myGeneration !== generation || aborter.signal.aborted) return;
  }

  try {
    if (skipLine) {
      // 跳过行（音效 / 纯标点 / 指导为「跳过」）：不送 TTS，直接前进
      audioLineActive = false;
      activePlayback = null;
    } else if (useAudio) {
      // 合成等待期也属于「本条正在用音频链路」：此时改倍速不应重启本句
      audioLineActive = true;
      activePlayback = segments.length > 0 ? { segments, segmentIndex: segIdx, plans } : null;
      await playSegmentWithAudio(plan, segment, snapshot.lineIndex, startAtSec, aborter);
    } else {
      audioLineActive = false;
      activePlayback = null;
      playerEngine.setSupportsPreciseSeek(false);
      if (systemFallback) {
        bumpTelemetry('systemTtsFallback');
        logDiag('info', 'player.audio.system_tts_fallback', { lineIndex: snapshot.lineIndex });
      }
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

    // 音频块整段读完：把游标推进到段末，再走「读完本句」逻辑（含章末判定）
    if (!skipLine && useAudio && playerEngine.getSnapshot().lineIndex !== segment.endIndex) {
      playerEngine.goToLine(segment.endIndex);
    }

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
      cancelPrefetches();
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
    stopRealtimeCooldown();
    playerEngine.pause();
    releaseWakeLock();
    const message = error instanceof Error ? error.message : '语音合成失败，请重试';
    // 只记录状态码/错误类别，服务端正文留在界面提示里，避免随日志导出
    logDiag('error', 'player.speak.failed', {
      ...describeError(error),
      engine: plan.engine,
      lineIndex: snapshot.lineIndex,
    });
    notify(message, 'error');
  } finally {
    if (controller === aborter) {
      controller = null;
      audioLineActive = false;
    }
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
  cancelPrefetches();
  audioLineActive = false;
  pausedSeekOffsetSec = 0;
  if (playerEngine.getSnapshot().chapterId !== chapter.id) {
    spokenTitleChapterId = '';
  }
  playerEngine.loadChapter(chapter, startLineIndex);
  if (playerEngine.getSnapshot().sleepTimer.mode === 'duration') ensureTicker();
}

/**
 * 当前已加载章的内容被就地修改（逐句校正「仅保存修改」）后，只同步章节数据：
 * 不 bumpGeneration、不重设当前句/播放态、不触发任何合成请求。
 */
export function syncLoadedChapter(chapter: Chapter): void {
  if (playerEngine.getSnapshot().chapterId !== chapter.id) return;
  playerEngine.replaceChapter(chapter);
}

export function play(): void {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.lines.length === 0) return;
  if (snapshot.status === 'playing') return;

  if (snapshot.status === 'finished') {
    playerEngine.goToLine(0);
    pausedSeekOffsetSec = 0;
  }
  const startOffset = pausedSeekOffsetSec;
  pausedSeekOffsetSec = 0;
  playerEngine.play();
  void speakCurrentLine(startOffset);
  void acquireWakeLock();
  ensureTicker();
}

/** 恢复播放到指定句内的原秒数（试听返回原进度）。 */
export function playFromOffset(startAtSec: number): void {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.lines.length === 0) return;
  if (snapshot.status === 'playing') return;
  if (snapshot.status === 'finished') playerEngine.goToLine(0);
  playerEngine.play();
  void speakCurrentLine(startAtSec);
  void acquireWakeLock();
  ensureTicker();
}

/** 限流冷却期间一键兜底：冷却未清除前持续改用系统离线音色连读，冷却归零后自动切回原音色 */
export function resumeWithSystemTts(): void {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.status !== 'playing' || !snapshot.currentLine) return;
  systemFallback = true;
  // bump 会中止在途合成 / 冷却等待并清横幅；随后重走一遍本句
  bumpGeneration();
  cancelPrefetches();
  void speakCurrentLine();
}

export function pause(): void {
  if (playerEngine.getSnapshot().status !== 'playing') return;
  bumpGeneration();
  // 暂停后后台不应继续消耗合成额度
  cancelPrefetches();
  audioLineActive = false;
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
  // 任意跳句：原位置的预取目标已失效，先释放再开播，避免新句排到旧预取之后
  cancelPrefetches();
  playerEngine.goToLine(index);
  if (wasPlaying) void speakCurrentLine();
}

/** 时间位移：音频模式走真·秒级跨段精确跳转（含暂停态定位），系统离线 TTS 降级为切句 */
export function skipBy(deltaSec: number, positionSec = 0): SkipResult {
  const snapshot = playerEngine.getSnapshot();
  const wasPlaying = snapshot.status === 'playing';
  const livePlan = activePlayback ?? (() => {
    const { segments, plans } = planChapterSegments();
    const segIdx = segmentIndexOf(segments, snapshot.lineIndex);
    return segIdx >= 0 ? { segments, segmentIndex: segIdx, plans } : null;
  })();

  const activeSeg = livePlan ? livePlan.segments[livePlan.segmentIndex] : null;
  const activeKey =
    livePlan && activeSeg
      ? computeSegmentCacheKey(livePlan.plans[activeSeg.startIndex], activeSeg)
      : '';
  const knownActiveDur = activeKey ? knownSegmentDurations.get(activeKey) ?? 0 : 0;
  const duration = audioBackend.durationSec > 0 ? audioBackend.durationSec : knownActiveDur;
  const canPrecise =
    (playerEngine.supportsPreciseSeek || knownActiveDur > 0) &&
    (audioBackend.available || (!wasPlaying && knownActiveDur > 0)) &&
    duration > 0;

  // 合并段内的精确快进 / 快退：传入所有已知段时长，支持多段正向/反向精确跨段定位
  if (canPrecise && livePlan && livePlan.segments.length > 0) {
    const { segments, segmentIndex, plans } = livePlan;
    const segmentDurations = segments.map((s, i) => {
      if (i === segmentIndex && duration > 0) return duration;
      const k = computeSegmentCacheKey(plans[s.startIndex], s);
      return knownSegmentDurations.get(k) ?? null;
    });
    const position = wasPlaying
      ? audioBackend.positionSec || positionSec
      : positionSec || pausedSeekOffsetSec || playbackProgress.get().positionSec;
    const plan = resolveSegmentSkip({
      segments,
      segmentIndex,
      positionSec: position,
      deltaSec,
      durationSec: duration,
      segmentDurations,
    });
    const seg = segments[Math.min(segmentIndex, segments.length - 1)];

    if (plan.kind === 'seek') {
      if (wasPlaying && audioBackend.available) {
        audioBackend.seek(plan.seekSec);
      } else {
        pausedSeekOffsetSec = plan.seekSec;
      }
      const lineIdx = plan.targetLineIndex;
      if (playerEngine.getSnapshot().lineIndex !== lineIdx) playerEngine.goToLine(lineIdx);
      const cur = playbackProgress.get();
      playbackProgress.set({ ...cur, positionSec: plan.seekSec, durationSec: duration });
      return {
        plan: { lineIndex: playerEngine.getSnapshot().lineIndex, offsetSec: plan.seekSec, kind: 'in-line', crossedLines: 0 },
        degraded: false,
      };
    }

    if (plan.kind === 'end') {
      if (wasPlaying && audioBackend.available) audioBackend.seek(duration);
      else pausedSeekOffsetSec = duration;
      return {
        plan: { lineIndex: seg.endIndex, offsetSec: duration, kind: 'forward-cross', crossedLines: 0 },
        degraded: false,
      };
    }

    // next-segment / prev-segment：精确落到目标段与目标秒数
    bumpGeneration();
    cancelPrefetches();
    playerEngine.goToLine(plan.targetLineIndex);
    const targetDur = segmentDurations[plan.targetSegmentIndex] ?? null;
    const cur = playbackProgress.get();
    playbackProgress.set({ ...cur, positionSec: plan.offsetSec, durationSec: targetDur });
    if (wasPlaying) {
      void speakCurrentLine(plan.offsetSec);
    } else {
      pausedSeekOffsetSec = plan.offsetSec;
    }
    return {
      plan: {
        lineIndex: playerEngine.getSnapshot().lineIndex,
        offsetSec: plan.offsetSec,
        kind: plan.kind === 'next-segment' ? 'forward-cross' : 'backward-cross',
        crossedLines: plan.crossedSegments,
      },
      degraded: false,
    };
  }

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
    // 跨句跳转（含大幅快进/回退）：旧预取队列已失效，先释放
    cancelPrefetches();
    if (wasPlaying) void speakCurrentLine(result.plan.offsetSec);
    return result;
  }

  bumpGeneration();
  cancelPrefetches();
  const result = playerEngine.skip(deltaSec, [], positionSec);
  if (wasPlaying) void speakCurrentLine();
  return result;
}

export function setRate(rate: number): number {
  const applied = playerEngine.setRate(rate);
  patchSettings({ playback: { rate: applied } });

  const action = resolveRateChangeAction({
    status: playerEngine.getSnapshot().status,
    audioAvailable: audioBackend.available,
    audioPending: audioLineActive,
  });

  if (action === 'in-place') {
    // 音频链路可实时变速（含「合成中」窗口）：绝不打断当前句。
    // 合成中的那句会在 audioBackend.play() 时读取最新倍速。
    audioBackend.setRate(applied);
  } else if (action === 'restart') {
    // 系统离线 TTS 无法中途变速，只能从本句开头按新倍速重读
    bumpGeneration();
    void speakCurrentLine();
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
  cancelPrefetches();
  systemFallback = false;
  audioLineActive = false;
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
