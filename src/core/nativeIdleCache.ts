/**
 * Android 原生后台闲时缓存插件桥接层（Capacitor IdleCacheNative）。
 *
 * 设计要点：
 * - Web 浏览器与非 Android 环境自动返回不可用，回退到既有纯 Web 队列；
 * - Capacitor 代理对象严格同步获取或包在普通对象中，绝不直接作为 Promise 返回值（避免 Proxy.then() 陷阱）；
 * - 提供 registerNativeIdleCacheBridgeForTest 供 Vitest 注入替身，实现原生队列/断网读取/通知拒绝/手动停止全路径单测。
 */

import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { AudioCacheEntry, AudioMimeType } from '../types/models';
import { base64ToBytes, createAudioBlob } from './voiceRecorder';

export type NotificationPermissionState =
  | 'granted'
  | 'denied'
  | 'prompt'
  | 'rationale'
  | 'permanently_denied';

export interface NativeIdleCacheSegmentPayload {
  cacheKey: string;
  lineCount: number;
  mode: 'mimo_clone' | 'mimo_design' | 'mimo_preset';
  model: string;
  format: 'mp3' | 'wav';
  /** 入队时该段使用的端点（Base URL）。逐段绑定，追加/恢复绝不改写旧段发往的端点。 */
  endpoint?: string;
  presetVoice?: string;
  voiceRefId?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  preCached?: boolean;
}

export interface NativeIdleCacheChapterPayload {
  chapterId: string;
  chapterIndex: number;
  title: string;
  totalLines: number;
  cacheableLines: number;
  offlineLines: number;
  segments: NativeIdleCacheSegmentPayload[];
}

export interface NativeIdleCacheMimoConfig {
  apiKey: string;
  credentialRef?: string;
  baseUrl: string;
  /** 归一化端点：凭据绑定的键，缺省时原生回退 baseUrl。 */
  endpoint?: string;
  authHeader: 'api-key' | 'bearer';
  outputFormat: 'mp3' | 'wav';
  minIntervalMs: number;
  cloneMinIntervalMs: number;
  rateLimitCooldownSec: number;
}

export interface NativeIdleCacheEnqueuePayload {
  bookId: string;
  bookTitle: string;
  chapters: NativeIdleCacheChapterPayload[];
  mimo: NativeIdleCacheMimoConfig;
  voices: Record<string, string>;
}

export interface NativeIdleCacheChapterItem {
  chapterId: string;
  chapterIndex: number;
  title: string;
  state: 'queued' | 'running' | 'done';
  totalLines: number;
  cacheableLines: number;
  readyLines: number;
  offlineLines: number;
}

export interface NativeIdleCacheStateSnapshot {
  status: 'running' | 'paused' | 'done' | 'stopped' | 'error';
  phase: 'queued' | 'synthesizing' | 'cooldown' | 'paused' | 'retry_wait' | 'done' | 'stopped' | 'error';
  bookId: string;
  bookTitle: string;
  chapterTitle: string;
  chapterNumber: number;
  chapterCount: number;
  total: number;
  cacheableTotal: number;
  ready: number;
  hits: number;
  offline: number;
  segmentNumber: number;
  segmentCount: number;
  cooldownUntil: number;
  message: string;
  recoverable?: boolean;
  manualStopped?: boolean;
  pausedForPlayback?: boolean;
  exportOwner?: string;
  nativeBackground?: boolean;
  chapters: NativeIdleCacheChapterItem[];
}

export interface NativeReadAudioResult {
  found: boolean;
  key?: string;
  bookId?: string;
  mimeType?: AudioMimeType;
  sizeBytes?: number;
  createdAt?: number;
  base64?: string;
}

export interface NativeAudioStatsResult {
  count: number;
  sizeBytes: number;
}

export interface NativeIdleCacheHttpStats {
  requests: number;
  success: number;
  failed: number;
  retries: number;
}

export interface NativeIdleCacheDiagnostics {
  events: Array<{ at: number; event: string; detail?: string }>;
  state: NativeIdleCacheStateSnapshot | null;
  batteryOptimizationIgnored: boolean;
  notificationPermission: NotificationPermissionState;
  httpStats?: NativeIdleCacheHttpStats;
}

export interface NativeIdleCacheBridge {
  getNotificationPermissionStatus(): Promise<{ state: NotificationPermissionState }>;
  requestNotificationPermission(): Promise<{ state: NotificationPermissionState }>;
  enqueueChapters(payload: NativeIdleCacheEnqueuePayload): Promise<{
    addedCount: number;
    skippedDuplicates: number;
    state: NativeIdleCacheStateSnapshot;
  }>;
  beginExport?(): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  exportKeys?(options: { owner: string }): Promise<{ keys: string[] }>;
  endExport?(options: { owner: string }): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  pause(options: { forPlayback?: boolean; drain?: boolean; reason?: string }): Promise<{
    state: NativeIdleCacheStateSnapshot | null;
  }>;
  resume(options: {
    mimo?: NativeIdleCacheMimoConfig;
    voices?: Record<string, string>;
  }): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  stop(options: { bookId?: string }): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  getState(): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  addStateListener(
    listener: (state: NativeIdleCacheStateSnapshot | null) => void,
  ): Promise<() => Promise<void> | void>;
  hasCachedAudioBatch(keys: string[]): Promise<Set<string>>;
  /** 把 IndexedDB 已命中的音频导入原生文件缓存（双缓存交接一致性，防止原生重复合成） */
  importCachedAudio?(options: {
    key: string;
    bookId: string;
    mimeType: AudioMimeType;
    base64: string;
  }): Promise<{ stored?: boolean }>;
  readCachedAudio(key: string): Promise<NativeReadAudioResult>;
  deleteCachedAudio(key: string): Promise<void>;
  clearBookCache(bookId: string): Promise<void>;
  clearAllCache(): Promise<void>;
  getCacheStats(bookId?: string): Promise<NativeAudioStatsResult>;
  /** 查询原生后台 Worker 当前正在合成的段级缓存键（用于播放与后台缓存交接、避免重复合成）。 */
  getInFlightCacheKey?(): Promise<{ cacheKey: string | null }>;
  /** 打开系统通知设置（拒绝后的恢复入口）。 */
  openAppNotificationSettings?(): Promise<void>;
  /** 订阅系统通知权限变化（从设置返回后 handleOnResume 主动推送）。 */
  addNotificationPermissionListener?(
    listener: (state: NotificationPermissionState) => void,
  ): Promise<() => Promise<void> | void>;
  /** 订阅「点通知打开缓存面板」实时事件（热切回）。 */
  addOpenIdleCacheActionListener?(
    listener: (action: { open: boolean; bookId: string | null }) => void,
  ): Promise<() => Promise<void> | void>;
  /** 订阅电池优化放行态变化（handleOnResume 推送）。 */
  addBatteryOptimizationListener?(
    listener: (ignoring: boolean) => void,
  ): Promise<() => Promise<void> | void>;
  /** 原生诊断（脱敏事件环 + state 摘要 + 电池优化态 + 通知权限态）。 */
  getDiagnostics?(): Promise<NativeIdleCacheDiagnostics>;
  getBatteryOptimizationStatus?(): Promise<{ ignoring: boolean }>;
  /** 打开应用详情设置（引导改省电策略）。 */
  openAppSettings?(): Promise<void>;
  /** 消费一次「点通知打开缓存面板」动作。 */
  consumePendingOpenAction?(): Promise<{ open: boolean; bookId: string | null }>;
}

interface CapacitorIdleCachePlugin {
  getNotificationPermissionStatus(): Promise<{ state: NotificationPermissionState }>;
  requestNotificationPermission(): Promise<{ state: NotificationPermissionState }>;
  enqueueChapters(payload: NativeIdleCacheEnqueuePayload): Promise<{
    addedCount: number;
    skippedDuplicates: number;
    state: NativeIdleCacheStateSnapshot;
  }>;
  beginExport(): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  exportKeys(options: { owner: string }): Promise<{ keys: string[] }>;
  endExport(options: { owner: string }): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  pause(options: { forPlayback?: boolean; drain?: boolean; reason?: string }): Promise<{
    state: NativeIdleCacheStateSnapshot | null;
  }>;
  resume(options: {
    mimo?: NativeIdleCacheMimoConfig;
    voices?: Record<string, string>;
  }): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  stop(options: { bookId?: string }): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  getState(): Promise<{ state: NativeIdleCacheStateSnapshot | null }>;
  addListener(
    eventName: 'stateChange',
    listenerFunc: (event: { state: NativeIdleCacheStateSnapshot | null }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'notificationPermissionChange',
    listenerFunc: (event: { state: NotificationPermissionState }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'openIdleCacheAction',
    listenerFunc: (event: { open: boolean; bookId: string | null }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'batteryOptimizationChange',
    listenerFunc: (event: { ignoring: boolean }) => void,
  ): Promise<PluginListenerHandle>;
  hasCachedAudioBatch(options: { keys: string[] }): Promise<{ existingKeys: string[] }>;
  importCachedAudio(options: { key: string; bookId: string; mimeType: AudioMimeType; base64: string }): Promise<{ stored?: boolean }>;
  readCachedAudio(options: { key: string }): Promise<NativeReadAudioResult>;
  deleteCachedAudio(options: { key: string }): Promise<void>;
  clearBookCache(options: { bookId: string }): Promise<void>;
  clearAllCache(): Promise<void>;
  getCacheStats(options: { bookId?: string }): Promise<NativeAudioStatsResult>;
  getInFlightCacheKey(): Promise<{ cacheKey: string | null }>;
  openAppNotificationSettings(): Promise<void>;
  getDiagnostics(): Promise<NativeIdleCacheDiagnostics>;
  getBatteryOptimizationStatus(): Promise<{ ignoring: boolean }>;
  openAppSettings(): Promise<void>;
  consumePendingOpenAction(): Promise<{ open: boolean; bookId: string | null }>;
}

interface CapacitorAndroidGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

let testBridgeOverride: NativeIdleCacheBridge | null = null;
let cachedAndroidBridge: NativeIdleCacheBridge | null = null;

function isAndroidCapacitorPluginPresent(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorAndroidGlobal }).Capacitor;
  try {
    if (!cap?.isNativePlatform?.()) return false;
    if (cap.getPlatform?.() !== 'android') return false;
    if (typeof cap.isPluginAvailable === 'function') {
      return Boolean(cap.isPluginAvailable('IdleCacheNative'));
    }
    return true;
  } catch {
    return false;
  }
}

function createAndroidBridge(): NativeIdleCacheBridge {
  // 同步注册并包裹在普通对象内，绝不把 Capacitor Proxy 作为 Promise 结果直接返回
  const holder = {
    plugin: registerPlugin<CapacitorIdleCachePlugin>('IdleCacheNative'),
  };
  return {
    getNotificationPermissionStatus: () => holder.plugin.getNotificationPermissionStatus(),
    requestNotificationPermission: () => holder.plugin.requestNotificationPermission(),
    enqueueChapters: (payload) => holder.plugin.enqueueChapters(payload),
    beginExport: () => holder.plugin.beginExport(),
    exportKeys: (options) => holder.plugin.exportKeys(options),
    endExport: (options) => holder.plugin.endExport(options),
    pause: (options) => holder.plugin.pause(options),
    resume: (options) => holder.plugin.resume(options),
    stop: (options) => holder.plugin.stop(options),
    getState: () => holder.plugin.getState(),
    addStateListener: async (listener) => {
      const handle = await holder.plugin.addListener('stateChange', (event) => {
        listener(event?.state ?? null);
      });
      return () => handle.remove();
    },
    hasCachedAudioBatch: async (keys) => {
      if (keys.length === 0) return new Set<string>();
      const res = await holder.plugin.hasCachedAudioBatch({ keys });
      return new Set(Array.isArray(res?.existingKeys) ? res.existingKeys : []);
    },
    importCachedAudio: (options) => holder.plugin.importCachedAudio(options),
    readCachedAudio: (key) => holder.plugin.readCachedAudio({ key }),
    deleteCachedAudio: (key) => holder.plugin.deleteCachedAudio({ key }),
    clearBookCache: (bookId) => holder.plugin.clearBookCache({ bookId }),
    clearAllCache: () => holder.plugin.clearAllCache(),
    getCacheStats: (bookId) => holder.plugin.getCacheStats(bookId ? { bookId } : {}),
    getInFlightCacheKey: () => holder.plugin.getInFlightCacheKey(),
    openAppNotificationSettings: () => holder.plugin.openAppNotificationSettings(),
    addNotificationPermissionListener: async (listener) => {
      const handle = await holder.plugin.addListener('notificationPermissionChange', (event) => {
        listener(event?.state ?? 'prompt');
      });
      return () => handle.remove();
    },
    addOpenIdleCacheActionListener: async (listener) => {
      const handle = await holder.plugin.addListener('openIdleCacheAction', (event) => {
        listener({ open: Boolean(event?.open), bookId: event?.bookId ?? null });
      });
      return () => handle.remove();
    },
    addBatteryOptimizationListener: async (listener) => {
      const handle = await holder.plugin.addListener('batteryOptimizationChange', (event) => {
        listener(Boolean(event?.ignoring));
      });
      return () => handle.remove();
    },
    getDiagnostics: () => holder.plugin.getDiagnostics(),
    getBatteryOptimizationStatus: () => holder.plugin.getBatteryOptimizationStatus(),
    openAppSettings: () => holder.plugin.openAppSettings(),
    consumePendingOpenAction: () => holder.plugin.consumePendingOpenAction(),
  };
}

export function getNativeIdleCacheBridge(): NativeIdleCacheBridge | null {
  if (testBridgeOverride) return testBridgeOverride;
  if (!isAndroidCapacitorPluginPresent()) return null;
  if (!cachedAndroidBridge) {
    cachedAndroidBridge = createAndroidBridge();
  }
  return cachedAndroidBridge;
}

export function isNativeIdleCacheAvailable(): boolean {
  return getNativeIdleCacheBridge() !== null;
}

/** 测试用：注入或清除 Android 原生后台缓存桥接替身 */
export function registerNativeIdleCacheBridgeForTest(bridge: NativeIdleCacheBridge | null): void {
  testBridgeOverride = bridge;
}

/** 从 Android 原生文件缓存读取音频并还原为标准 AudioCacheEntry（供播放与导出离线无缝复用） */
export async function readNativeCachedAudioEntry(key: string): Promise<AudioCacheEntry | undefined> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return undefined;
  try {
    const res = await bridge.readCachedAudio(key);
    if (!res?.found || !res.base64) return undefined;
    const bytes = base64ToBytes(res.base64);
    if (bytes.byteLength === 0) return undefined;
    const mimeType: AudioMimeType = res.mimeType === 'audio/wav' ? 'audio/wav' : 'audio/mpeg';
    return {
      key: res.key || key,
      bookId: res.bookId || 'unknown',
      mimeType,
      blob: createAudioBlob(bytes, mimeType),
      sizeBytes: res.sizeBytes ?? bytes.byteLength,
      createdAt: res.createdAt ?? Date.now(),
    };
  } catch {
    return undefined;
  }
}

export async function hasNativeCachedAudioBatch(keys: string[]): Promise<Set<string>> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge || keys.length === 0) return new Set();
  try {
    return await bridge.hasCachedAudioBatch(keys);
  } catch {
    return new Set();
  }
}

/**
 * 尽力清理单条原生音频缓存（供明确允许静默降级的维护路径使用）。
 * 需要感知删除失败并记录诊断的调用方（如播放器坏缓存回退清理）请使用 {@link deleteNativeCachedAudioStrict}。
 */
export async function deleteNativeCachedAudio(key: string): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return;
  try {
    await bridge.deleteCachedAudio(key);
  } catch {
    // 尽力清理路径忽略单个删除失败
  }
}

/** 严格删除单条原生音频缓存：底层桥接异常向上抛出，供播放器记录 player.cache.cleanup_failed */
export async function deleteNativeCachedAudioStrict(key: string): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return;
  await bridge.deleteCachedAudio(key);
}

export async function clearNativeBookAudioCache(bookId: string): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return;
  try {
    await bridge.clearBookCache(bookId);
  } catch {
    // 忽略原生清理失败，不阻断删书
  }
}

export async function clearAllNativeAudioCache(): Promise<void> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return;
  try {
    await bridge.clearAllCache();
  } catch {
    // 忽略原生清理失败
  }
}

export async function getNativeAudioCacheStats(bookId?: string): Promise<NativeAudioStatsResult> {
  const bridge = getNativeIdleCacheBridge();
  if (!bridge) return { count: 0, sizeBytes: 0 };
  try {
    const stats = await bridge.getCacheStats(bookId);
    return {
      count: Number.isFinite(stats?.count) ? stats.count : 0,
      sizeBytes: Number.isFinite(stats?.sizeBytes) ? stats.sizeBytes : 0,
    };
  } catch {
    return { count: 0, sizeBytes: 0 };
  }
}

let handoff: Promise<void> | undefined;

export function playbackHandoff(): Promise<void> | undefined {
  return handoff;
}

export function holdPlaybackHandoff(task: Promise<void>): void {
  handoff = task;
  const clear = () => { if (handoff === task) handoff = undefined; };
  void task.then(clear, clear);
}
