/**
 * 闲时缓存持久队列（第一批前台队列改造）
 *
 * 设计要点：
 * - 单一持久去重队列：运行中或暂停中均可随时追加章节，绝不拒绝追加也不打断正在合成的段
 * - 试听已缓存章节时仅「暂停」队列（保留待办章节与已写音频），不再销毁任务
 * - 进度条严格按「可缓存的 MiMo 句数」计算，不把跳过的系统离线句算进已就绪
 * - 启动前提供纯函数 analyzeIdleCacheChapters，明确展示旁白音色与句数
 */

import { credentialRef } from '../storage/settings';
import { credentialBackend } from '../core/secureCredentials';
import type { AppSettings, Book, Chapter, CharacterProfile, ClonedVoice, TtsEngine } from '../types/models';
import { getCachedAudio, hashKey, indexedAudioKeys } from '../core/audioCache';
import { findSpeakerCharacter, resolveVoiceForLine } from '../core/characterBinding';
import { logDiag } from '../core/diagnostics';
import { drainAbandonedNativeRequests, isTimeoutError } from '../core/httpClient';
import {
  MimoApiError,
  MimoNetworkError,
  MimoRateLimitError,
  buildMimoPayload,
  findMimoPresetVoice,
  parseApiKeys,
} from '../core/mimoTts';
import {
  getNativeIdleCacheBridge,
  hasNativeCachedAudioBatch,
  holdPlaybackHandoff,
  playbackHandoff,
  isNativeIdleCacheAvailable,
  type NotificationPermissionState,
  type NativeIdleCacheChapterPayload,
  type NativeIdleCacheEnqueuePayload,
  type NativeIdleCacheMimoConfig,
  type NativeIdleCacheSegmentPayload,
  type NativeIdleCacheStateSnapshot,
} from '../core/nativeIdleCache';
import {
  buildSegmentMimoRequest,
  cacheSegmentAudio,
  computeSegmentCacheKey,
  engineToMode,
  isOnlineAudioEngine,
  planChapterSegments,
  playerEngine,
} from './player';
import { isCustomTtsReady } from '../core/customTts';
import { createStore } from './signal';
import { listChapters } from '../storage/db';
import { bytesToBase64 } from '../core/voiceRecorder';

const QUEUE_STORAGE_KEY = 'qinggu_idle_cache_queue_v1';

/** 归一化端点：与 characterBinding 内保持一致的极简实现（去尾斜杠、主机小写），用于逐段绑定请求端点 */
function normalizeMimoEndpoint(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export interface IdleCacheInput {
  book: Book;
  chapters: readonly Chapter[];
  characters: readonly CharacterProfile[];
  clonedVoices: readonly ClonedVoice[];
  settings: AppSettings;
}

export type IdleCachePhase =
  | 'queued'
  | 'synthesizing'
  | 'cooldown'
  | 'paused'
  | 'retry_wait'
  | 'done'
  | 'stopped'
  | 'error';

export interface IdleCacheChapterItem {
  chapterId: string;
  chapterIndex: number;
  title: string;
  state: 'queued' | 'running' | 'done';
  totalLines: number;
  cacheableLines: number;
  readyLines: number;
  offlineLines: number;
}

export interface IdleCacheProgress {
  status: 'running' | 'paused' | 'done' | 'stopped' | 'error';
  phase: IdleCachePhase;
  bookId: string;
  bookTitle: string;
  chapterTitle: string;
  chapterNumber: number;
  chapterCount: number;
  /** 所选全部非跳过句数 */
  total: number;
  /** 其中可通过 MiMo 提前缓存的句数（不含系统离线跳过句） */
  cacheableTotal: number;
  /** 已缓存/已合成的 MiMo 句数 */
  ready: number;
  /** 命中既有缓存的句数 */
  hits: number;
  /** 系统离线语音句数（单独展示，不计入完成进度） */
  offline: number;
  /** 当前章节内段进度 */
  segmentNumber: number;
  segmentCount: number;
  cooldownUntil: number;
  message: string;
  /** 错误态是否保留了未完成队列，可供网络恢复后一键继续补齐缺段 */
  recoverable?: boolean;
  /** 用户手动停止标记（重启后也保持停止，绝不后台自启） */
  manualStopped?: boolean;
  /** 是否因实时播放而暂停（暂停播放后可继续） */
  pausedForPlayback?: boolean;
  /** 是否运行在 Android 原生 WorkManager + dataSync 前台服务上 */
  nativeBackground?: boolean;
  chapters: IdleCacheChapterItem[];
}

export interface IdleCacheChapterAnalysis {
  narrator: CharacterProfile | null;
  narratorEngine: TtsEngine;
  narratorVoiceLabel: string;
  narratorLineCount: number;
  dialogueLineCount: number;
  totalLines: number;
  cacheableLines: number;
  customTtsLines: number;
  offlineLines: number;
  offlineNarratorLines: number;
  offlineDialogueLines: number;
}

export interface PersistedIdleQueue {
  bookId: string;
  bookTitle: string;
  chapterIds: string[];
  updatedAt: number;
}

export const idleCacheProgress = createStore<IdleCacheProgress | null>(null);
/** Android 13+ 通知权限被用户拒绝时置为 true（前台服务仍正常运行，界面提示保留应用内停止入口） */
export const idleCacheNotificationDeniedStore = createStore<boolean>(false);
export const idleCacheNotificationPermissionStore = createStore<NotificationPermissionState>('prompt');
/** app 级：待打开 IdleCacheDialog 的目标 bookId（''=不限书；null=无待打开）。 */
export const pendingOpenIdleCacheDialogBookId = createStore<string | null>(null);

export async function subscribeIdleCacheOpenAction(
  listener: (action: { open: boolean; bookId: string | null }) => void,
): Promise<() => Promise<void> | void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.addOpenIdleCacheActionListener) return () => {};
  try {
    return await bridge.addOpenIdleCacheActionListener(listener);
  } catch {
    return () => {};
  }
}

export async function subscribeIdleCacheBatteryOptimization(
  listener: (ignoring: boolean) => void,
): Promise<() => Promise<void> | void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.addBatteryOptimizationListener) return () => {};
  try {
    return await bridge.addBatteryOptimizationListener(listener);
  } catch {
    return () => {};
  }
}

/** 统一记录实际权限态，并派生 denied（非 granted/prompt 即视为未开，含 rationale）。 */
function setNotificationPermissionState(state: NotificationPermissionState): void {
  idleCacheNotificationPermissionStore.set(state);
  idleCacheNotificationDeniedStore.set(state !== 'granted' && state !== 'prompt');
}

function hasStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    return false;
  }
}

export function loadPersistedIdleQueue(): PersistedIdleQueue | null {
  if (!hasStorage()) return null;
  try {
    const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedIdleQueue>;
    if (typeof parsed.bookId !== 'string' || !Array.isArray(parsed.chapterIds)) return null;
    const chapterIds = parsed.chapterIds.filter((id): id is string => typeof id === 'string' && Boolean(id));
    if (chapterIds.length === 0) return null;
    return {
      bookId: parsed.bookId,
      bookTitle: typeof parsed.bookTitle === 'string' ? parsed.bookTitle : '',
      chapterIds,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function savePersistedIdleQueue(queue: PersistedIdleQueue | null): void {
  if (!hasStorage()) return;
  try {
    if (!queue || queue.chapterIds.length === 0) {
      localStorage.removeItem(QUEUE_STORAGE_KEY);
    } else {
      localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queue));
    }
  } catch {
    // 忽略配额限制
  }
}

function describeNarratorVoice(
  narrator: CharacterProfile | null,
  book: Book,
  clonedVoices: readonly ClonedVoice[],
  settings: AppSettings,
): { engine: TtsEngine; label: string } {
  const samplePlan = resolveVoiceForLine({
    line: { id: '__probe', index: 0, text: '试听', isDialogue: false, speakerId: 'narrator' },
    book,
    characters: narrator ? [narrator] : [],
    clonedVoices,
    settings,
  });
  if (samplePlan.engine === 'mimo_clone') {
    const name = samplePlan.clonedVoice?.name ?? '克隆音色';
    return { engine: 'mimo_clone', label: `克隆 · ${name}` };
  }
  if (samplePlan.engine === 'mimo_preset') {
    const presetId = samplePlan.presetVoice ?? settings.mimo.defaultPresetVoice;
    const meta = findMimoPresetVoice(presetId);
    const label = meta
      ? meta.id === 'mimo_default'
        ? 'MiMo 预置 · MiMo-默认（随集群）'
        : `MiMo 预置 · ${meta.label}`
      : `MiMo 预置 · ${presetId}`;
    return { engine: 'mimo_preset', label };
  }
  if (samplePlan.engine === 'mimo_design') {
    return { engine: 'mimo_design', label: 'MiMo 文字捏声' };
  }
  if (samplePlan.engine === 'custom_tts') {
    return {
      engine: 'custom_tts',
      label: `自定义 TTS · ${settings.customTts.voice || settings.customTts.model || 'OpenAI 兼容'}`,
    };
  }
  return { engine: 'system_tts', label: '系统离线语音（无法缓存为音频文件）' };
}

/** 启动缓存前分析所选章节：明确算出旁白音色、旁白句数、可缓存句数与离线句数 */
export function analyzeIdleCacheChapters(input: IdleCacheInput): IdleCacheChapterAnalysis {
  const narrator = input.characters.find((c) => c.isNarrator) ?? null;
  const narratorInfo = describeNarratorVoice(narrator, input.book, input.clonedVoices, input.settings);
  let narratorLineCount = 0;
  let dialogueLineCount = 0;
  let totalLines = 0;
  let cacheableLines = 0;
  let customTtsLines = 0;
  let offlineLines = 0;
  let offlineNarratorLines = 0;
  let offlineDialogueLines = 0;

  for (const chapter of input.chapters) {
    for (const line of chapter.lines) {
      if (line.skip) continue;
      totalLines += 1;
      const speaker = findSpeakerCharacter(input.characters, line.speakerId);
      const isNarratorLine = !speaker || speaker.isNarrator;
      if (isNarratorLine) narratorLineCount += 1;
      else dialogueLineCount += 1;

      const plan = resolveVoiceForLine({ ...input, line });
      if (isOnlineAudioEngine(plan.engine)) {
        cacheableLines += 1;
        if (plan.engine === 'custom_tts') customTtsLines += 1;
      } else {
        offlineLines += 1;
        if (isNarratorLine) offlineNarratorLines += 1;
        else offlineDialogueLines += 1;
      }
    }
  }

  return {
    narrator,
    narratorEngine: narratorInfo.engine,
    narratorVoiceLabel: narratorInfo.label,
    narratorLineCount,
    dialogueLineCount,
    totalLines,
    cacheableLines,
    customTtsLines,
    offlineLines,
    offlineNarratorLines,
    offlineDialogueLines,
  };
}

interface InternalChapterEntry {
  chapter: Chapter;
  item: IdleCacheChapterItem;
}

interface ActiveSession {
  book: Book;
  characters: readonly CharacterProfile[];
  clonedVoices: readonly ClonedVoice[];
  settings: AppSettings;
  entries: InternalChapterEntry[];
  controller: AbortController | null;
  finished: Promise<void> | null;
  paused: boolean;
  pauseReason: string;
  manualStop: boolean;
  hits: number;
  segmentNumber: number;
  segmentCount: number;
  cooldownUntil: number;
  currentChapterIndexInQueue: number;
  unsubscribePlayer: (() => void) | null;
}

let session: ActiveSession | null = null;
let nativeListenerCleanup: (() => Promise<void> | void) | null = null;
let nativePlayerWatcherCleanup: (() => void) | null = null;
let nativeListenerBound = false;
let nativePermissionCleanup: (() => Promise<void> | void) | null = null;
let nativeBridgeInitialized = false;

function toNativeMimoConfig(settings: AppSettings['mimo']): NativeIdleCacheMimoConfig {
  const native = credentialBackend() === 'keystore';
  const ref = native ? credentialRef('mimo') : undefined;
  if (native && !ref) throw new Error('请先保存 MiMo 凭据');
  return {
    credentialRef: ref,
    apiKey: native ? '' : settings.apiKey,
    baseUrl: settings.baseUrl,
    endpoint: normalizeMimoEndpoint(settings.baseUrl),
    authHeader: settings.authHeader,
    outputFormat: settings.outputFormat === 'wav' ? 'wav' : 'mp3',
    minIntervalMs: settings.minIntervalMs,
    cloneMinIntervalMs: settings.cloneMinIntervalMs,
    rateLimitCooldownSec: settings.rateLimitCooldownSec,
  };
}

/**
 * 克隆参考音频的内容寻址引用：以「录音内容摘要」而非可复用的 voiceId 作为落盘键，
 * 避免同一 voiceId 更换录音后续跑旧段时命到新录音（P1 恢复/追加不得改写旧段样本）。
 */
export function voiceContentRef(voice: ClonedVoice): string {
  if (voice.audioDigest) return `d:${voice.audioDigest}`;
  return `v:${hashKey(`data:${voice.mimeType};base64,${voice.base64Data}`)}`;
}

function extractVoiceRefs(voices: readonly ClonedVoice[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const voice of voices) {
    if (voice.id && voice.base64Data) {
      map[voiceContentRef(voice)] = `data:${voice.mimeType};base64,${voice.base64Data}`;
    }
  }
  return map;
}

/**
 * 构造发送给 Android 原生后台 Worker 的入队载荷：
 * - 与 player.ts 共用同一套 planChapterSegments / computeSegmentCacheKey / buildMimoPayload，确保缓存键零漂移；
 * - 克隆参考音频按 voiceId 去重放入 voices 字典，每段只存 voiceRefId，避免大体积 base64 重复落盘。
 */
export function buildNativeEnqueuePayload(
  input: IdleCacheInput,
  preCachedKeys: ReadonlySet<string> = new Set(),
): NativeIdleCacheEnqueuePayload {
  const usedVoices: Record<string, string> = {};
  const chapters: NativeIdleCacheChapterPayload[] = [];
  // 逐段绑定入队时的端点，追加/恢复绝不把旧段发往新端点（P1）
  const endpoint = normalizeMimoEndpoint(input.settings.mimo.baseUrl);

  for (const chapter of input.chapters) {
    const { segments, plans } = planChapterSegments(chapter.lines, (line) =>
      resolveVoiceForLine({
        book: input.book,
        characters: input.characters,
        clonedVoices: input.clonedVoices,
        settings: input.settings,
        line,
      }),
    );

    let totalLines = 0;
    let cacheableLines = 0;
    let offlineLines = 0;
    const nativeSegments: NativeIdleCacheSegmentPayload[] = [];

    for (const segment of segments) {
      if (segment.lines[0]?.skip) continue;
      const lineCount = segment.lines.length;
      totalLines += lineCount;
      const plan = plans[segment.startIndex];
      const req = buildSegmentMimoRequest(plan, segment);
      if (!req) {
        offlineLines += lineCount;
        continue;
      }

      let mimoPayload;
      try {
        mimoPayload = buildMimoPayload(req, input.settings.mimo);
      } catch (error) {
        if (error instanceof Error && error.message.includes('清洗后为空')) {
          continue;
        }
        throw error;
      }

      const cacheKey = computeSegmentCacheKey(plan, segment);
      let voiceRefId: string | undefined;
      if (req.mode === 'mimo_clone' && plan.clonedVoice?.id && plan.clonedVoice.base64Data) {
        voiceRefId = voiceContentRef(plan.clonedVoice);
        if (!usedVoices[voiceRefId]) {
          usedVoices[voiceRefId] = `data:${plan.clonedVoice.mimeType};base64,${plan.clonedVoice.base64Data}`;
        }
      }

      cacheableLines += lineCount;
      nativeSegments.push({
        cacheKey,
        lineCount,
        mode: req.mode,
        model: mimoPayload.model,
        format: mimoPayload.audio.format,
        endpoint: endpoint || undefined,
        presetVoice: req.mode === 'mimo_preset' ? mimoPayload.audio.voice : undefined,
        voiceRefId,
        messages: mimoPayload.messages,
        preCached: preCachedKeys.has(cacheKey),
      });
    }

    chapters.push({
      chapterId: chapter.id,
      chapterIndex: chapter.index,
      title: chapter.title,
      totalLines,
      cacheableLines,
      offlineLines,
      segments: nativeSegments,
    });
  }

  return {
    bookId: input.book.id,
    bookTitle: input.book.title,
    chapters,
    mimo: toNativeMimoConfig(input.settings.mimo),
    voices: usedVoices,
  };
}

function applyNativeSnapshot(snapshot: NativeIdleCacheStateSnapshot | null, options?: { fromInit?: boolean }): IdleCacheProgress | null {
  if (!snapshot) {
    if (idleCacheProgress.get()?.nativeBackground) {
      idleCacheProgress.set(null);
    }
    return null;
  }
  const normalized: IdleCacheProgress = {
    ...snapshot,
    nativeBackground: true,
    chapters: Array.isArray(snapshot.chapters) ? snapshot.chapters.map((c) => ({ ...c })) : [],
  };
  // 冷启动若磁盘记录是「已手动停止」，不主动弹窗/不进入活跃态，保持停止
  if (options?.fromInit && normalized.manualStopped && normalized.status === 'stopped') {
    savePersistedIdleQueue(null);
    idleCacheProgress.set(null);
    return null;
  }
  if (normalized.status === 'stopped' || normalized.status === 'done') {
    savePersistedIdleQueue(null);
  }
  idleCacheProgress.set(normalized);
  return normalized;
}

async function ensureNativeListeners(): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return;
  if (!nativeListenerBound) {
    nativeListenerBound = true;
    try {
      nativeListenerCleanup = await bridge.addStateListener((state) => {
        applyNativeSnapshot(state);
      });
    } catch {
      nativeListenerBound = false;
    }
  }
  if (!nativePermissionCleanup && bridge.addNotificationPermissionListener) {
    try {
      nativePermissionCleanup = await bridge.addNotificationPermissionListener((state) => {
        setNotificationPermissionState(state);
      });
    } catch {
      nativePermissionCleanup = null;
    }
  }
  if (!nativePlayerWatcherCleanup) {
    nativePlayerWatcherCleanup = playerEngine.subscribe((snap) => {
      const current = idleCacheProgress.get();
      if (snap.status === 'playing' && !playbackHandoff() && current?.nativeBackground && current.status === 'running') {
        logDiag('info', 'idle_cache.pause_for_playback', {
          bookId: current.bookId,
          pendingChapters: current.chapters.filter((c) => c.state !== 'done').length,
          nativeBackground: true,
        });
        holdPlaybackHandoff(pauseIdleCache('正在播放，已自动暂停后台缓存并保留剩余队列（已缓存音频可直接试听）。', {
          forPlayback: true, drain: true,
        }).catch(error => {
          logDiag('error', 'idle_cache.playback_handoff_failed', { reason: String(error) });
        }));
      }
    });
  }
}

/** 应用冷启动或弹窗打开时同步 Android 原生后台缓存状态（含系统强行停止后的滞留态校准） */
export async function syncIdleCacheFromNative(): Promise<IdleCacheProgress | null> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return idleCacheProgress.get();
  const isFirstInit = !nativeBridgeInitialized;
  nativeBridgeInitialized = true;
  await ensureNativeListeners();
  try {
    const [{ state }, perm] = await Promise.all([
      bridge.getState(),
      bridge.getNotificationPermissionStatus().catch(() => ({ state: 'granted' as const })),
    ]);
    setNotificationPermissionState(perm.state);
    if (isFirstInit && state?.exportOwner && !exportActive) {
      await finishExport(state);
      return idleCacheProgress.get();
    }
    return applyNativeSnapshot(state, { fromInit: isFirstInit });
  } catch {
    return idleCacheProgress.get();
  }
}

/** 打开系统通知设置（拒绝后的恢复入口）；非原生/不支持时安全 no-op。 */
export async function openIdleCacheNotificationSettings(): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.openAppNotificationSettings) return;
  try {
    await bridge.openAppNotificationSettings();
  } catch {
    // 打不开系统设置时忽略，不影响缓存运行
  }
}

/** 用户显式点击「开启通知权限」时申请（rationale 场景）；结果刷新四态 store。 */
export async function requestIdleCacheNotificationPermission(): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return;
  try {
    const requested = await bridge.requestNotificationPermission();
    setNotificationPermissionState(requested.state);
  } catch {
    // 申请异常不阻断缓存
  }
}

/** 是否已把本应用加入电池优化白名单（小米/HyperOS 建议设为「无限制」，否则划掉最近任务易被强杀）。 */
export async function getIdleCacheBatteryOptimizationIgnored(): Promise<boolean> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.getBatteryOptimizationStatus) return true;
  try {
    return (await bridge.getBatteryOptimizationStatus()).ignoring;
  } catch {
    return true;
  }
}

/** 打开应用详情设置（引导改省电策略；不申请忽略电池优化权限）。 */
export async function openIdleCacheAppSettings(): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.openAppSettings) return;
  try {
    await bridge.openAppSettings();
  } catch {
    // 打不开设置时忽略
  }
}

/** 消费一次「点通知打开缓存面板」动作（含目标 bookId）。 */
export async function consumeIdleCacheOpenAction(): Promise<{ open: boolean; bookId: string | null }> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.consumePendingOpenAction) return { open: false, bookId: null };
  try {
    return await bridge.consumePendingOpenAction();
  } catch {
    return { open: false, bookId: null };
  }
}

async function collectPreCachedKeys(input: IdleCacheInput): Promise<Set<string>> {
  const allKeys = new Set<string>();
  for (const chapter of input.chapters) {
    const { segments, plans } = planChapterSegments(chapter.lines, (line) =>
      resolveVoiceForLine({
        book: input.book,
        characters: input.characters,
        clonedVoices: input.clonedVoices,
        settings: input.settings,
        line,
      }),
    );
    for (const segment of segments) {
      if (segment.lines[0]?.skip) continue;
      const plan = plans[segment.startIndex];
      if (!engineToMode(plan.engine)) continue;
      allKeys.add(computeSegmentCacheKey(plan, segment));
    }
  }

  const keyList = [...allKeys];
  const preCached = await hasNativeCachedAudioBatch(keyList);
  // 同步检查既有 IndexedDB 缓存，避免第一批已缓存的音频被原生 Worker 重复合成
  for (const key of keyList) {
    if (preCached.has(key)) continue;
    try {
      const hit = await getCachedAudio(key);
      if (hit) preCached.add(key);
    } catch {
      // 忽略单条读库异常
    }
  }
  return preCached;
}

/**
 * 双缓存交接修复：把 IndexedDB 已命中、但原生文件缓存尚不存在的音频导入原生缓存，
 * 并核实原生已存在。避免“播放器前台合成 → 只写 IndexedDB → 继续闲时缓存 → 原生看不到 → 重复合成”。
 */
async function importIndexedDbAudioToNative(input: IdleCacheInput): Promise<number> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.importCachedAudio) return 0;
  const payload = buildNativeEnqueuePayload(input);
  const keys: string[] = [];
  for (const ch of payload.chapters) for (const seg of ch.segments) keys.push(seg.cacheKey);
  return importAudioKeys(keys, input.book.id);
}

async function importAudioKeys(keys: string[], bookId: string): Promise<number> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge?.importCachedAudio || keys.length === 0) return 0;
  const inNative = await hasNativeCachedAudioBatch(keys);
  const importedKeys: string[] = [];
  const failures: Array<{ key: string; message: string }> = [];
  for (const key of keys) {
    if (inNative.has(key)) continue;
    try {
      const entry = await getCachedAudio(key);
      if (!entry || !entry.blob || entry.blob.size <= 0) continue;
      const bytes = new Uint8Array(await entry.blob.arrayBuffer());
      if (bytes.byteLength === 0) continue;
      const result = await bridge.importCachedAudio({
        key,
        bookId: entry.bookId || bookId,
        mimeType: entry.mimeType === 'audio/wav' ? 'audio/wav' : 'audio/mpeg',
        base64: bytesToBase64(bytes),
      });
      if (!result || result.stored !== true) {
        throw new Error('importCachedAudio 未确认 stored=true');
      }
      importedKeys.push(key);
    } catch (error) {
      failures.push({ key, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (importedKeys.length > 0) {
    const verified = await hasNativeCachedAudioBatch(importedKeys);
    const missing = importedKeys.filter((key) => !verified.has(key));
    if (missing.length > 0) {
      throw new Error(`音频缓存同步复核失败：${missing.length}/${importedKeys.length} 段未在原生缓存中确认`);
    }
  }
  if (failures.length > 0) {
    const storageShortage = failures.some((f) => /space|ENOSPC|存储空间|No space/i.test(f.message));
    if (storageShortage) {
      throw new Error('原生音频缓存存储空间不足，音频缓存同步失败；请清理空间后重试');
    }
    throw new Error(`音频缓存同步失败：${failures.length} 段导入原生缓存失败，请重试`);
  }
  if (importedKeys.length > 0) {
    logDiag('info', 'idle_cache.indexeddb_to_native', {
      imported: importedKeys.length,
      verified: importedKeys.length,
      total: keys.length,
    });
  }
  return importedKeys.length;
}

function buildChapterEntry(
  chapter: Chapter,
  ctx: Pick<IdleCacheInput, 'book' | 'characters' | 'clonedVoices' | 'settings'>,
): InternalChapterEntry {
  let totalLines = 0;
  let cacheableLines = 0;
  let offlineLines = 0;
  for (const line of chapter.lines) {
    if (line.skip) continue;
    totalLines += 1;
    const plan = resolveVoiceForLine({ ...ctx, line });
    if (isOnlineAudioEngine(plan.engine)) cacheableLines += 1;
    else offlineLines += 1;
  }
  return {
    chapter,
    item: {
      chapterId: chapter.id,
      chapterIndex: chapter.index,
      title: chapter.title,
      state: 'queued',
      totalLines,
      cacheableLines,
      readyLines: 0,
      offlineLines,
    },
  };
}

function persistPendingQueue(current: ActiveSession | null): void {
  if (!current) {
    savePersistedIdleQueue(null);
    return;
  }
  const pendingIds = current.entries
    .filter((entry) => entry.item.state !== 'done')
    .map((entry) => entry.chapter.id);
  if (pendingIds.length === 0) {
    savePersistedIdleQueue(null);
    return;
  }
  savePersistedIdleQueue({
    bookId: current.book.id,
    bookTitle: current.book.title,
    chapterIds: pendingIds,
    updatedAt: Date.now(),
  });
}

function buildSnapshot(
  current: ActiveSession,
  status: IdleCacheProgress['status'],
  phase: IdleCachePhase,
  message: string,
  recoverable = false,
): IdleCacheProgress {
  const total = current.entries.reduce((sum, e) => sum + e.item.totalLines, 0);
  const cacheableTotal = current.entries.reduce((sum, e) => sum + e.item.cacheableLines, 0);
  const ready = current.entries.reduce((sum, e) => sum + e.item.readyLines, 0);
  const offline = current.entries.reduce((sum, e) => sum + e.item.offlineLines, 0);
  const activeIdx = Math.min(
    Math.max(0, current.currentChapterIndexInQueue),
    Math.max(0, current.entries.length - 1),
  );
  const activeEntry = current.entries[activeIdx];
  return {
    status,
    phase,
    bookId: current.book.id,
    bookTitle: current.book.title,
    chapterTitle: activeEntry?.item.title ?? '',
    chapterNumber: activeIdx + 1,
    chapterCount: current.entries.length,
    total,
    cacheableTotal,
    ready,
    hits: current.hits,
    offline,
    segmentNumber: current.segmentNumber,
    segmentCount: current.segmentCount,
    cooldownUntil: current.cooldownUntil,
    message,
    recoverable,
    chapters: current.entries.map((e) => ({ ...e.item })),
  };
}

function publishSession(
  current: ActiveSession,
  status: IdleCacheProgress['status'],
  phase: IdleCachePhase,
  message = '',
  recoverable = false,
): void {
  idleCacheProgress.set(buildSnapshot(current, status, phase, message, recoverable));
}

function detachPlayerWatcher(current: ActiveSession): void {
  current.unsubscribePlayer?.();
  current.unsubscribePlayer = null;
}

/** 暂停闲时缓存：中断当前在途等待，但保留剩余待办章节队列（供试听已缓存段或稍后继续） */
export async function pauseIdleCache(
  reason = '已暂停缓存，待办章节与已缓存音频均已保留。',
  options?: { forPlayback?: boolean; drain?: boolean },
): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (bridge && idleCacheProgress.get()?.nativeBackground) {
    const res = await bridge.pause({ forPlayback: Boolean(options?.forPlayback), drain: options?.drain, reason });
    applyNativeSnapshot(res.state);
    return;
  }
  const current = session;
  if (!current || !current.controller) return;
  current.paused = true;
  current.pauseReason = reason;
  if (!current.controller.signal.aborted) {
    current.controller.abort(reason);
  }
  await current.finished;
}

/** 彻底停止闲时缓存并清空待办队列（已写入的音频缓存保留；手动停止后重启也保持停止） */
export async function stopIdleCache(bookId?: string): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (bridge) {
    const res = await bridge.stop(bookId ? { bookId } : {});
    if (res.state) {
      applyNativeSnapshot(res.state);
    } else if (!bookId) {
      idleCacheProgress.set(null);
    }
    logDiag('info', 'idle_cache.stopped', { bookId: bookId ?? res.state?.bookId ?? '', nativeBackground: true });
  }

  const current = session;
  if (!current || (bookId && current.book.id !== bookId)) {
    const persisted = loadPersistedIdleQueue();
    if (persisted && (!bookId || persisted.bookId === bookId)) {
      savePersistedIdleQueue(null);
    }
    return;
  }
  current.manualStop = true;
  current.paused = false;
  detachPlayerWatcher(current);
  if (current.controller && !current.controller.signal.aborted) {
    current.controller.abort('已停止，已缓存的音频会保留。');
  }
  if (current.finished) {
    await current.finished;
  } else {
    // 原本处于 paused 状态，直接结束并清空队列
    publishSession(current, 'stopped', 'stopped', '已停止，已缓存的音频会保留。');
    savePersistedIdleQueue(null);
    session = null;
  }
}

export function classifyIdleCacheError(
  error: unknown,
  cacheableTotal: number,
): { reason: string; status?: number } {
  if (cacheableTotal === 0) return { reason: 'no_cacheable_voice' };
  if (error instanceof MimoRateLimitError) return { reason: 'rate_limit', status: 429 };
  if (error instanceof MimoApiError) {
    if (error.status === 401 || error.status === 403) return { reason: 'auth', status: error.status };
    return { reason: 'http', status: error.status };
  }
  if (error instanceof MimoNetworkError) {
    return { reason: error.kind };
  }
  if (isTimeoutError(error)) return { reason: 'timeout' };
  const msg = error instanceof Error ? error.message : String(error);
  if (/超时|timeout|timed[\s_-]?out|etimedout/i.test(msg)) return { reason: 'timeout' };
  if (/连接|网络|network|fetch/i.test(msg)) return { reason: 'network' };
  return { reason: 'unknown' };
}

function launchRunner(current: ActiveSession): void {
  if (current.controller) return;
  const controller = new AbortController();
  current.controller = controller;
  current.paused = false;
  current.manualStop = false;
  current.pauseReason = '';
  current.cooldownUntil = 0;

  detachPlayerWatcher(current);
  current.unsubscribePlayer = playerEngine.subscribe((snapshot) => {
    if (snapshot.status === 'playing' && !controller.signal.aborted && !current.paused && !current.manualStop) {
      current.paused = true;
      current.pauseReason = '正在播放，已自动暂停缓存并保留剩余队列（已缓存音频可直接试听）。';
      logDiag('info', 'idle_cache.pause_for_playback', {
        bookId: current.book.id,
        pendingChapters: current.entries.filter((e) => e.item.state !== 'done').length,
      });
      controller.abort(current.pauseReason);
    }
  });

  const finished = Promise.resolve().then(async () => {
    const { signal } = controller;
    let terminalStatus: IdleCacheProgress['status'] = 'done';
    let terminalPhase: IdleCachePhase = 'done';
    let terminalMessage = '';
    let keepQueueOnError = false;

    try {
      while (true) {
        signal.throwIfAborted();
        const nextIndex = current.entries.findIndex((entry) => entry.item.state !== 'done');
        if (nextIndex < 0) break;

        current.currentChapterIndexInQueue = nextIndex;
        const entry = current.entries[nextIndex];
        entry.item.state = 'running';
        entry.item.readyLines = 0;
        current.segmentNumber = 0;

        const { segments, plans } = planChapterSegments(entry.chapter.lines, (line) =>
          resolveVoiceForLine({
            book: current.book,
            characters: current.characters,
            clonedVoices: current.clonedVoices,
            settings: current.settings,
            line,
          }),
        );
        const cacheableSegments = segments.filter(
          (segment) => !segment.lines[0]?.skip && isOnlineAudioEngine(plans[segment.startIndex].engine),
        );
        current.segmentCount = cacheableSegments.length;
        publishSession(current, 'running', cacheableSegments.length > 0 ? 'synthesizing' : 'queued');

        let segNo = 0;
        for (const segment of segments) {
          signal.throwIfAborted();
          if (segment.lines[0]?.skip) continue;
          const plan = plans[segment.startIndex];
          if (!isOnlineAudioEngine(plan.engine)) {
            // 离线句不计入 ready，但实时 publish 让用户看到章节仍在推进
            publishSession(current, 'running', 'synthesizing');
            continue;
          }
          segNo += 1;
          current.segmentNumber = segNo;
          current.cooldownUntil = 0;
          publishSession(current, 'running', 'synthesizing');

          const result = await cacheSegmentAudio(plan, segment, signal, {
            settings: current.settings,
            onRateLimitCooldown(waitSec) {
              if (signal.aborted) return;
              current.cooldownUntil = Date.now() + waitSec * 1000;
              logDiag('warn', 'idle_cache.cooldown', {
                bookId: current.book.id,
                chapterIndex: entry.chapter.index,
                waitSec,
              });
              publishSession(current, 'running', 'cooldown');
            },
          });

          entry.item.readyLines += segment.lines.length;
          if (result.cached) current.hits += segment.lines.length;
          current.cooldownUntil = 0;
          publishSession(current, 'running', 'synthesizing');
        }

        entry.item.state = 'done';
        persistPendingQueue(current);
        publishSession(current, 'running', 'queued');
      }

      signal.throwIfAborted();
      const totalReady = current.entries.reduce((sum, e) => sum + e.item.readyLines, 0);
      if (totalReady === 0) {
        throw new Error('所选章节没有可缓存的 MiMo 配音，请先为旁白或角色绑定 MiMo 音色。');
      }
      terminalStatus = 'done';
      terminalPhase = 'done';
      terminalMessage = '';
      logDiag('info', 'idle_cache.done', {
        bookId: current.book.id,
        chapters: current.entries.length,
        ready: totalReady,
        hits: current.hits,
      });
    } catch (error) {
      if (signal.aborted && current.paused && !current.manualStop) {
        // 暂停：把正在跑的那一章回退为 queued，下次恢复会复用已落盘的段并只补缺段
        for (const entry of current.entries) {
          if (entry.item.state === 'running') entry.item.state = 'queued';
        }
        terminalStatus = 'paused';
        terminalPhase = 'paused';
        terminalMessage = current.pauseReason || '已暂停缓存，待办章节已保留。';
      } else if (signal.aborted) {
        terminalStatus = 'stopped';
        terminalPhase = 'stopped';
        terminalMessage =
          typeof signal.reason === 'string' ? signal.reason : '已停止，已缓存的音频会保留。';
        logDiag('info', 'idle_cache.stopped', { bookId: current.book.id });
      } else {
        const rawMsg = error instanceof Error ? error.message : '音频缓存失败';
        const cacheableTotal = current.entries.reduce((sum, e) => sum + e.item.cacheableLines, 0);
        const hasPending = current.entries.some((e) => e.item.state !== 'done');
        // 可恢复错误（网络超时 / 限流耗尽 / 瞬时错误）：保留当前章与后续排队章进入等待重试，
        // 绝不清空持久队列；恢复时已落盘的段会命中缓存，只补缺段。
        keepQueueOnError = cacheableTotal > 0 && hasPending;
        if (keepQueueOnError) {
          for (const entry of current.entries) {
            if (entry.item.state === 'running') entry.item.state = 'queued';
          }
          current.paused = true;
          const pendingChapters = current.entries.filter((e) => e.item.state !== 'done').length;
          terminalStatus = 'error';
          terminalPhase = 'retry_wait';
          terminalMessage = `${rawMsg}（已保留剩余 ${pendingChapters} 章待办与已写音频，可点击「重试继续」只补缺段）`;
        } else {
          terminalStatus = 'error';
          terminalPhase = 'error';
          terminalMessage = rawMsg;
        }
        const classified = classifyIdleCacheError(error, cacheableTotal);
        logDiag('error', 'idle_cache.error', {
          bookId: current.book.id,
          name: error instanceof Error ? error.name : typeof error,
          reason: classified.reason,
          status: classified.status,
          recoverable: keepQueueOnError,
        });
      }
    } finally {
      detachPlayerWatcher(current);
      current.controller = null;
      current.finished = null;
      current.cooldownUntil = 0;

      if (terminalStatus === 'paused' || keepQueueOnError) {
        persistPendingQueue(current);
        publishSession(current, terminalStatus, terminalPhase, terminalMessage, keepQueueOnError);
      } else {
        savePersistedIdleQueue(null);
        publishSession(current, terminalStatus, terminalPhase, terminalMessage, false);
        if (session === current) session = null;
      }
    }
  });

  current.finished = finished;
  publishSession(current, 'running', 'queued');
}

export interface AppendResult {
  addedCount: number;
  skippedDuplicates: number;
}

/**
 * 启动或向同一条持久队列追加章节：
 * - 若本书已有运行中或暂停中的队列，直接去重追加到末尾（不中断当前正在合成的段）
 * - 若没有活动队列，新建队列并开始串行合成
 */
export function startIdleCache(input: IdleCacheInput): AppendResult {
  const hasMimoKey = parseApiKeys(input.settings.mimo.apiKey).length > 0;
  const hasCustom = isCustomTtsReady(input.settings.customTts);
  if (!hasMimoKey && !hasCustom) {
    throw new Error('请先在设置中填写 MiMo API Key 或启用自定义 OpenAI 兼容 TTS');
  }
  if (!input.chapters.length) {
    throw new Error('请选择要缓存的章节');
  }

  // 同书已有运行中或暂停中的队列：直接去重追加，绝不拒绝
  if (session) {
    if (session.book.id !== input.book.id) {
      throw new Error(`已有《${session.book.title}》的闲时缓存队列，请先停止后再缓存另一本书`);
    }
    session.book = input.book;
    session.characters = input.characters;
    session.clonedVoices = input.clonedVoices;
    session.settings = input.settings;

    let addedCount = 0;
    let skippedDuplicates = 0;
    for (const chapter of input.chapters) {
      const existing = session.entries.find((e) => e.chapter.id === chapter.id);
      if (existing) {
        if (existing.item.state === 'done') {
          // 已完成章节再次被主动勾选：重新入队校验/补齐（已缓存段自动秒过）
          const rebuilt = buildChapterEntry(chapter, input);
          existing.chapter = rebuilt.chapter;
          existing.item = rebuilt.item;
          addedCount += 1;
        } else {
          skippedDuplicates += 1;
        }
        continue;
      }
      session.entries.push(buildChapterEntry(chapter, input));
      addedCount += 1;
    }

    persistPendingQueue(session);
    logDiag('info', 'idle_cache.append', {
      bookId: input.book.id,
      addedCount,
      skippedDuplicates,
      totalQueued: session.entries.length,
    });

    if (session.controller) {
      const snap = idleCacheProgress.get();
      publishSession(
        session,
        'running',
        snap?.phase === 'cooldown' ? 'cooldown' : 'synthesizing',
        addedCount > 0 ? `已追加 ${addedCount} 章到缓存队列` : '所选章节已在队列中',
      );
    } else if (session.paused) {
      if (playerEngine.getSnapshot().status === 'playing') {
        publishSession(
          session,
          'paused',
          'paused',
          addedCount > 0
            ? `已追加 ${addedCount} 章到队列，暂停播放后可继续缓存`
            : '所选章节已在待办队列中',
        );
      } else {
        launchRunner(session);
      }
    }
    return { addedCount, skippedDuplicates };
  }

  if (playerEngine.getSnapshot().status === 'playing') {
    throw new Error('请暂停播放后再开始闲时缓存');
  }

  const entries = input.chapters.map((chapter) => buildChapterEntry(chapter, input));
  const nextSession: ActiveSession = {
    book: input.book,
    characters: input.characters,
    clonedVoices: input.clonedVoices,
    settings: input.settings,
    entries,
    controller: null,
    finished: null,
    paused: false,
    pauseReason: '',
    manualStop: false,
    hits: 0,
    segmentNumber: 0,
    segmentCount: 0,
    cooldownUntil: 0,
    currentChapterIndexInQueue: 0,
    unsubscribePlayer: null,
  };
  session = nextSession;
  persistPendingQueue(nextSession);
  logDiag('info', 'idle_cache.start', {
    bookId: input.book.id,
    chapters: entries.length,
  });
  launchRunner(nextSession);
  return { addedCount: entries.length, skippedDuplicates: 0 };
}

/** 恢复已暂停的闲时缓存队列（刷新最新角色与设置） */
export function resumeIdleCache(
  refresh?: Pick<IdleCacheInput, 'book' | 'characters' | 'clonedVoices' | 'settings'>,
): void {
  const current = session;
  if (!current) throw new Error('当前没有可恢复的缓存队列');
  if (current.controller) return;
  if (playerEngine.getSnapshot().status === 'playing') {
    throw new Error('请先暂停播放再继续缓存');
  }
  if (refresh && refresh.book.id === current.book.id) {
    current.book = refresh.book;
    current.characters = refresh.characters;
    current.clonedVoices = refresh.clonedVoices;
    current.settings = refresh.settings;
  }
  launchRunner(current);
}

/**
 * 跨端入口：Android 原生端走 WorkManager + dataSync 前台服务后台续跑（首次按需申请通知权限，拒绝仍启动）；
 * Web / 桌面浏览器端走既有前台队列。
 */
export async function startIdleCacheAsync(input: IdleCacheInput): Promise<AppendResult> {
  if (!isNativeIdleCacheAvailable()) {
    return startIdleCache(input);
  }
  if (!input.chapters.length) {
    throw new Error('请选择要缓存的章节');
  }
  const analysis = analyzeIdleCacheChapters(input);
  const mimoCacheableLines = analysis.cacheableLines - analysis.customTtsLines;
  // Android 原生 WorkManager 仅支持 MiMo 协议；若所选章节全是自定义 TTS，直接回退到前台队列缓存
  if (mimoCacheableLines <= 0 && analysis.customTtsLines > 0 && isCustomTtsReady(input.settings.customTts)) {
    return startIdleCache(input);
  }
  if (!parseApiKeys(input.settings.mimo.apiKey).length) {
    throw new Error('请先在设置中填写 MiMo API Key');
  }

  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return startIdleCache(input);

  await ensureNativeListeners();

  // 检查是否属于「新建队列」且正在播放（同书追加允许在播放暂停期间挂入队列）
  const existing = (await bridge.getState()).state;
  const hasSameBookActive =
    existing &&
    existing.bookId === input.book.id &&
    (existing.status === 'running' ||
      existing.status === 'paused' ||
      (existing.status === 'error' && Boolean(existing.recoverable)));

  if (!hasSameBookActive && playerEngine.getSnapshot().status === 'playing') {
    throw new Error('请暂停播放后再开始闲时缓存');
  }

  // Android 13+ 首次开启后台缓存时按需申请 POST_NOTIFICATIONS；即使被拒绝，服务仍可启动且应用内保留停止入口
  try {
    const perm = await bridge.getNotificationPermissionStatus();
    setNotificationPermissionState(perm.state);
    // 仅在从未询问过（prompt）时自动请求一次；rationale/denied/permanently_denied 一律不自动弹系统框，避免循环/直接打成永久拒绝
    if (perm.state === 'prompt') {
      const requested = await bridge.requestNotificationPermission();
      setNotificationPermissionState(requested.state);
    }
  } catch {
    // 通知权限查询/申请异常不阻断启动后台缓存服务
  }

  const preCachedKeys = await collectPreCachedKeys(input);
  const payload = buildNativeEnqueuePayload(input, preCachedKeys);
  const res = await bridge.enqueueChapters(payload);
  savePersistedIdleQueue(null);
  applyNativeSnapshot(res.state);

  logDiag('info', hasSameBookActive ? 'idle_cache.append' : 'idle_cache.start', {
    bookId: input.book.id,
    addedCount: res.addedCount,
    skippedDuplicates: res.skippedDuplicates,
    totalQueued: res.state.chapterCount,
    nativeBackground: true,
  });

  return {
    addedCount: res.addedCount,
    skippedDuplicates: res.skippedDuplicates,
  };
}

/** 跨端恢复已暂停或系统中断的闲时缓存队列 */
export async function resumeIdleCacheAsync(
  refresh?: Pick<IdleCacheInput, 'book' | 'characters' | 'clonedVoices' | 'settings'> & { chapters?: readonly Chapter[] },
): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) {
    resumeIdleCache(refresh);
    return;
  }
  if (playerEngine.getSnapshot().status === 'playing') {
    throw new Error('请先暂停播放再继续缓存');
  }
  await ensureNativeListeners();
  if (refresh) {
    const snap = (await bridge.getState()).state;
    const pending = new Set((snap?.chapters ?? []).filter((c) => c.state !== 'done').map((c) => c.chapterId));
    const allChapters = refresh.chapters ?? (await listChapters(refresh.book.id));
    const chapters = pending.size > 0 ? allChapters.filter((c) => pending.has(c.id)) : allChapters;
    // 同步失败不得悄悄继续 bridge.resume，否则原生会把已存在于 IndexedDB 的段再付费合成一次
    await importIndexedDbAudioToNative({ ...refresh, chapters });
  }
  const res = await bridge.resume(
    refresh
      ? {
          mimo: toNativeMimoConfig(refresh.settings.mimo),
          voices: extractVoiceRefs(refresh.clonedVoices),
        }
      : {},
  );
  applyNativeSnapshot(res.state);
}

/** 测试用：彻底清空会话与持久化队列 */
export function resetIdleCacheForTest(): void {
  if (session) detachPlayerWatcher(session);
  session = null;
  if (nativeListenerCleanup) {
    void nativeListenerCleanup();
    nativeListenerCleanup = null;
  }
  if (nativePlayerWatcherCleanup) {
    nativePlayerWatcherCleanup();
    nativePlayerWatcherCleanup = null;
  }
  nativeListenerBound = false;
  if (nativePermissionCleanup) {
    void nativePermissionCleanup();
    nativePermissionCleanup = null;
  }
  nativeBridgeInitialized = false;
  setNotificationPermissionState('prompt');
  savePersistedIdleQueue(null);
  idleCacheProgress.set(null);
}


let exportActive = false;

async function finishExport(state: NativeIdleCacheStateSnapshot): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  const owner = state.exportOwner;
  if (!owner || !bridge?.endExport || !bridge.exportKeys) return;
  try {
    const { keys } = await bridge.exportKeys({ owner });
    const local = await indexedAudioKeys();
    const imported = await importAudioKeys(keys.filter(key => local.has(key)), state.bookId);
    await drainAbandonedNativeRequests();
    if (playerEngine.getSnapshot().status === 'playing') {
      await pauseIdleCache('播放优先，暂停缓存并保留进度', { forPlayback: true });
      return;
    }
    const result = await bridge.endExport({ owner });
    applyNativeSnapshot(result.state);
    logDiag('info', 'export.cache_released', { imported, status: result.state?.status });
  } catch (error) {
    logDiag('error', 'export.cache_release_failed', { reason: String(error) });
    if ((await bridge.getState()).state?.exportOwner === owner) {
      await pauseIdleCache('同步缓存失败，进度已保存，请稍后继续缓存');
    }
  }
}

/** Only the task which suspended this queue may release it. */
export async function holdCacheForExport(): Promise<() => Promise<void>> {
  const bridge = getNativeIdleCacheBridge();
  if (bridge?.beginExport) {
    exportActive = true;
    try {
      await playbackHandoff();
      const { state } = await bridge.beginExport();
      if (state?.exportOwner) {
        applyNativeSnapshot(state);
        logDiag('info', 'export.cache_held');
      }
      return async () => {
        try { if (state?.exportOwner) await finishExport(state); }
        finally { exportActive = false; }
      };
    } catch (error) {
      exportActive = false;
      throw error;
    }
  }
  const current = session;
  const reason = '正在导出，稍后自动继续缓存';
  const running = current && idleCacheProgress.get()?.status === 'running';
  if (running) await pauseIdleCache(reason);
  return async () => {
    if (running && current === session && !current.manualStop && current.pauseReason === reason &&
        playerEngine.getSnapshot().status !== 'playing') resumeIdleCache();
  };
}
