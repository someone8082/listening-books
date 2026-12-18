/**
 * Android 原生加密自动备份桥接层（Capacitor NativeBackup + 后台 AI WebView AnnotationHost 兜底）。
 *
 * 设计要点：
 * - Web 浏览器与非 Android 环境默认返回不可用；
 * - 主页面走 Capacitor NativeBackup 插件，后台独立 AI WebView（annotation.html）自动走 createAnnotationHostBridge；
 * - 导出 createAnnotationHostBridge 供单测覆盖真实后台适配路径（D08-15）；
 * - 提供 registerNativeBackupBridgeForTest 与 createInMemoryEncryptedBackupBridge（真实 WebCrypto AES-256-GCM）
 *   供 Vitest 覆盖完整加密/双版本/损坏分片/并发冲突/空间不足/密钥故障/索引重建测试。
 */

import { registerPlugin } from '@capacitor/core';
import { sha256Hex } from './backupValidation';
import { nowMs, recordPerfSpan } from './perfMonitor';

export type BackupChunkCategory = 'books' | 'voices' | 'progress';

export interface BackupChunkRef {
  key: string;
  sha256: string;
}

export interface BackupBookManifestRef {
  bookId: string;
  meta: BackupChunkRef;
  characters: BackupChunkRef;
  aiHistory?: BackupChunkRef;
  chapters: BackupChunkRef[];
}

export interface BackupVoicesManifestRef {
  meta: BackupChunkRef;
  audioBlobs: BackupChunkRef[];
}

export interface BackupSummary {
  bookCount: number;
  chapterCount: number;
  characterCount: number;
  clonedVoiceCount: number;
  aiHistoryCount: number;
  totalLines: number;
  totalChars: number;
  bookTitles: string[];
}

export interface BackupGenerationManifest {
  schemaVersion: 1;
  generation?: number;
  createdAt: number;
  reason: string;
  contentDigest: string;
  emptyLibraryIntent: boolean;
  summary: BackupSummary;
  books: BackupBookManifestRef[];
  voices: BackupVoicesManifestRef;
  progress?: BackupChunkRef;
}

export interface BackupGenerationMeta {
  schemaVersion: number;
  generation: number;
  createdAt: number;
  reason: string;
  contentDigest: string;
  emptyLibraryIntent: boolean;
  summary: BackupSummary;
  recoverable?: boolean;
}

export type BackupOperationType = 'delete_book' | 'clear_library' | 'delete_voice' | 'restore_generation';
export type BackupOperationStatus = 'pending' | 'committed' | 'aborted';
export type RestorePhase =
  | 'prepared'
  | 'snapshot_saved'
  | 'applying'
  | 'applied'
  | 'verified'
  | 'committed'
  | 'rolled_back'
  | 'rollback_failed'
  | 'superseded'
  | 'aborted';

export interface BackupOperationExtra {
  phase?: RestorePhase;
  targetGeneration?: number;
  targetDigest?: string;
  previousDigest?: string;
  baselineGeneration?: number;
  targetBookIds?: string[];
  targetVoiceIds?: string[];
  preBookIds?: string[];
  preVoiceIds?: string[];
}

export interface BackupOperationRecord {
  opId: string;
  type: BackupOperationType;
  targetId: string;
  status: BackupOperationStatus;
  phase?: RestorePhase;
  targetGeneration?: number;
  targetDigest?: string;
  previousDigest?: string;
  baselineGeneration?: number;
  targetBookIds?: string[];
  targetVoiceIds?: string[];
  preBookIds?: string[];
  preVoiceIds?: string[];
  createdAt: number;
  updatedAt?: number;
}

export interface BackupOperationLog {
  emptyLibraryIntent: boolean;
  operations: BackupOperationRecord[];
}

export interface BackupVerifyReport {
  generation: number;
  valid: boolean;
  verifiedChunks?: number;
  totalChunks?: number;
  failedChunks?: string[];
  contentDigest?: string;
  keystoreUnavailable?: boolean;
  error?: string;
}

export interface NativeBackupStatus {
  available: boolean;
  encrypted: boolean;
  keystoreHealthy: boolean;
  lastError: string | null;
  storageBytes: number;
  freeSpaceBytes: number;
  generations: BackupGenerationMeta[];
  /** 磁盘上已分配的最高世代号（包含可能损坏的文件，用于并发提交基线防持续冲突） */
  latestAllocatedGeneration?: number;
  /** 最新经完整分片校验可恢复的世代号 */
  latestRecoverableGeneration?: number;
  corruptManifestCount: number;
  rescanned?: boolean;
  hasPreRestoreSnapshot: boolean;
  emptyLibraryIntent: boolean;
  pendingOperations: BackupOperationRecord[];
  restoreInProgress: boolean;
  restoreEpoch: number;
}

export interface CommitGenerationOptions {
  expectedLatestGeneration?: number;
  expectedRestoreEpoch?: number;
  allowMissingOverride?: boolean;
}

/** 并发世代冲突（另一 WebView 已提交更新世代，需重新读取最新 IndexedDB 后重试） */
export class StaleGenerationError extends Error {
  readonly code = 'STALE_GENERATION';
  constructor(message = '检测到并发新备份世代，需刷新后重试') {
    super(message);
    this.name = 'StaleGenerationError';
  }
}

/** 恢复屏障冲突（恢复进行中或备份计算期间已完成恢复，拒绝提交过期快照） */
export class RestoreBarrierError extends Error {
  readonly code = 'RESTORE_BARRIER';
  constructor(message = '备份计算期间已完成数据恢复或恢复进行中，已拒绝过期提交') {
    super(message);
    this.name = 'RestoreBarrierError';
  }
}

/** 原生防覆盖保护错误（历史书籍/克隆音色未经授权意外消失，拒绝覆盖历史备份） */
export class UnexpectedDataLossError extends Error {
  readonly code = 'UNEXPECTED_DATA_LOSS';
  constructor(message = '原生防覆盖保护：检测到历史数据意外消失，已拒绝覆盖历史备份') {
    super(message);
    this.name = 'UnexpectedDataLossError';
  }
}

function normalizeCommitOptions(
  expectedOrOptions?: number | CommitGenerationOptions,
): CommitGenerationOptions {
  if (typeof expectedOrOptions === 'number') {
    return { expectedLatestGeneration: expectedOrOptions };
  }
  return expectedOrOptions ?? {};
}

export interface NativeBackupBridge {
  getStatus(): Promise<NativeBackupStatus>;
  putChunk(options: {
    category: BackupChunkCategory;
    key: string;
    text: string;
    sha256?: string;
  }): Promise<{ sha256: string; sizeBytes: number }>;
  hasChunks(
    category: BackupChunkCategory,
    keys: string[],
    expectedHashes?: Record<string, string>,
  ): Promise<Set<string>>;
  readChunk(category: BackupChunkCategory, key: string): Promise<{ text: string; sha256: string; sizeBytes: number }>;
  commitGeneration(
    manifest: BackupGenerationManifest,
    retainCount?: number,
    expectedOrOptions?: number | CommitGenerationOptions,
  ): Promise<BackupGenerationMeta>;
  listGenerations(): Promise<{
    generations: BackupGenerationMeta[];
    latestAllocatedGeneration?: number;
    latestRecoverableGeneration?: number;
    corruptManifestCount: number;
    rescanned: boolean;
  }>;
  readGenerationManifest(generation: number): Promise<BackupGenerationManifest>;
  verifyGeneration(generation: number): Promise<BackupVerifyReport>;
  savePreRestoreSnapshot(manifest: BackupGenerationManifest): Promise<void>;
  readPreRestoreSnapshot(): Promise<BackupGenerationManifest | null>;
  clearPreRestoreSnapshot(): Promise<void>;
  recordOperation(
    opId: string,
    type: BackupOperationType,
    targetId: string,
    extra?: BackupOperationExtra,
  ): Promise<void>;
  updateOperationStatus(
    opId: string,
    status: BackupOperationStatus,
    emptyLibraryIntent?: boolean,
    phase?: RestorePhase,
  ): Promise<void>;
  setEmptyLibraryIntent(emptyLibraryIntent: boolean): Promise<void>;
  getOperationLog(): Promise<BackupOperationLog>;
  reportBackgroundFailure?(detail: string): Promise<void>;
  beginRestore(): Promise<{ restoreInProgress: boolean; restoreEpoch: number }>;
  endRestore(): Promise<{ restoreInProgress: boolean; restoreEpoch: number }>;
  getRestoreState(): Promise<{ restoreInProgress: boolean; restoreEpoch: number }>;
  getDiagnostics(): Promise<{ events: Array<{ at: number; event: string; detail?: string }> }>;
  getPerfMetrics?(): Promise<Record<string, unknown>>;
  /** 释放挂起异步回调与监听器（供后台 Worker 退出或测试清理） */
  dispose?(): void;
}

interface CapacitorNativeBackupPlugin {
  getStatus(): Promise<NativeBackupStatus>;
  putChunk(options: {
    category: BackupChunkCategory;
    key: string;
    text: string;
    sha256?: string;
  }): Promise<{ sha256: string; sizeBytes: number }>;
  hasChunks(options: {
    category: BackupChunkCategory;
    keys: string[];
    expectedHashes?: Record<string, string>;
  }): Promise<{ existingKeys: string[] }>;
  readChunk(options: {
    category: BackupChunkCategory;
    key: string;
    encoding?: 'utf8' | 'base64';
  }): Promise<{ text?: string; base64?: string; sha256: string; sizeBytes: number }>;
  commitGeneration(options: {
    manifest: BackupGenerationManifest;
    retainCount?: number;
    expectedLatestGeneration?: number;
    expectedRestoreEpoch?: number;
    allowMissingOverride?: boolean;
  }): Promise<BackupGenerationMeta>;
  listGenerations(): Promise<{
    generations: BackupGenerationMeta[];
    latestAllocatedGeneration?: number;
    latestRecoverableGeneration?: number;
    corruptManifestCount: number;
    rescanned: boolean;
  }>;
  readGenerationManifest(options: { generation: number }): Promise<BackupGenerationManifest>;
  verifyGeneration(options: { generation: number }): Promise<BackupVerifyReport>;
  savePreRestoreSnapshot(options: { manifest: BackupGenerationManifest }): Promise<{ saved: boolean }>;
  readPreRestoreSnapshot(): Promise<{ manifest: BackupGenerationManifest | null }>;
  clearPreRestoreSnapshot(): Promise<void>;
  recordOperation(options: {
    opId: string;
    type: BackupOperationType;
    targetId: string;
    extra?: BackupOperationExtra;
  }): Promise<void>;
  updateOperationStatus(options: {
    opId: string;
    status: BackupOperationStatus;
    emptyLibraryIntent?: boolean;
    phase?: RestorePhase;
  }): Promise<void>;
  setEmptyLibraryIntent(options: { emptyLibraryIntent: boolean }): Promise<void>;
  getOperationLog(): Promise<BackupOperationLog>;
  reportBackgroundFailure(options: { detail: string }): Promise<void>;
  beginRestore(): Promise<{ restoreInProgress: boolean; restoreEpoch: number }>;
  endRestore(): Promise<{ restoreInProgress: boolean; restoreEpoch: number }>;
  getRestoreState(): Promise<{ restoreInProgress: boolean; restoreEpoch: number }>;
  getDiagnostics(): Promise<{ events: Array<{ at: number; event: string; detail?: string }> }>;
  getPerfMetrics(): Promise<Record<string, unknown>>;
}

export interface AnnotationHostBackupSurface {
  isRestoreInProgress?: () => boolean;
  getRestoreEpoch?: () => number;
  /** RC2 真异步原生备份分发入口（非阻塞提交到独立后台线程，结果经 window.__qgBackupAsyncResult 回传） */
  backupInvokeAsync?: (requestId: string, method: string, payloadJson: string) => void;
  /** 兼容历史单元测试同步夹具（生产 Android 已全面迁移至 backupInvokeAsync） */
  backupGetStatus?: () => string;
  backupHasChunks?: (category: string, keysJson: string, expectedHashesJson: string) => string;
  backupPutChunk?: (category: string, key: string, text: string, expectedSha256: string) => string;
  backupCommitGeneration?: (
    manifestJson: string,
    retainCount: number,
    expectedLatestGeneration: number,
    expectedRestoreEpoch: number,
  ) => string;
  backupSetEmptyLibraryIntent?: (emptyIntent: boolean) => string;
  backupReportFailure?: (detail: string) => void;
}

interface CapacitorGlobalShape {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

let testBridgeOverride: NativeBackupBridge | null = null;
let cachedAndroidBridge: NativeBackupBridge | null = null;
let cachedAnnotationHostSurface: AnnotationHostBackupSurface | null = null;
let cachedAnnotationHostBridge: NativeBackupBridge | null = null;

function isAndroidNativeBackupPresent(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorGlobalShape }).Capacitor;
  try {
    if (!cap?.isNativePlatform?.()) return false;
    if (cap.getPlatform?.() !== 'android') return false;
    if (typeof cap.isPluginAvailable === 'function') {
      return Boolean(cap.isPluginAvailable('NativeBackup'));
    }
    return true;
  } catch {
    return false;
  }
}

function getAnnotationHostBackupSurface(): AnnotationHostBackupSurface | null {
  const host = (globalThis as { AnnotationHost?: AnnotationHostBackupSurface }).AnnotationHost;
  if (
    host &&
    (typeof host.backupInvokeAsync === 'function' || typeof host.backupCommitGeneration === 'function')
  ) {
    return host;
  }
  return null;
}

function createAndroidCapacitorBridge(): NativeBackupBridge {
  // 包裹在普通对象中，绝不直接返回 Capacitor Proxy（避免 Promise thenable 陷阱）
  const holder = {
    plugin: registerPlugin<CapacitorNativeBackupPlugin>('NativeBackup'),
  };
  const timed = async <T>(method: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = nowMs();
    try {
      return await fn();
    } finally {
      recordPerfSpan('native_bridge', `NativeBackup.${method}`, nowMs() - t0);
    }
  };
  return {
    getStatus: () => timed('getStatus', () => holder.plugin.getStatus()),
    putChunk: (options) => timed('putChunk', () => holder.plugin.putChunk(options)),
    hasChunks: (category, keys, expectedHashes) =>
      timed('hasChunks', async () => {
        if (keys.length === 0) return new Set();
        const res = await holder.plugin.hasChunks({ category, keys, expectedHashes });
        return new Set(Array.isArray(res?.existingKeys) ? res.existingKeys : []);
      }),
    readChunk: (category, key) =>
      timed('readChunk', async () => {
        const res = await holder.plugin.readChunk({ category, key, encoding: 'utf8' });
        return { text: res.text ?? '', sha256: res.sha256, sizeBytes: res.sizeBytes };
      }),
    commitGeneration: (manifest, retainCount = 2, expectedOrOptions) =>
      timed('commitGeneration', async () => {
        const opts = normalizeCommitOptions(expectedOrOptions);
        try {
          return await holder.plugin.commitGeneration({
            manifest,
            retainCount,
            ...(opts.expectedLatestGeneration !== undefined
              ? { expectedLatestGeneration: opts.expectedLatestGeneration }
              : {}),
            ...(opts.expectedRestoreEpoch !== undefined
              ? { expectedRestoreEpoch: opts.expectedRestoreEpoch }
              : {}),
            ...(opts.allowMissingOverride ? { allowMissingOverride: true } : {}),
          });
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'STALE_GENERATION') {
            throw new StaleGenerationError(err instanceof Error ? err.message : undefined);
          }
          if (code === 'RESTORE_BARRIER') {
            throw new RestoreBarrierError(err instanceof Error ? err.message : undefined);
          }
          if (code === 'UNEXPECTED_DATA_LOSS') {
            throw new UnexpectedDataLossError(err instanceof Error ? err.message : undefined);
          }
          throw err;
        }
      }),
    listGenerations: () => timed('listGenerations', () => holder.plugin.listGenerations()),
    readGenerationManifest: (generation) =>
      timed('readGenerationManifest', () => holder.plugin.readGenerationManifest({ generation })),
    verifyGeneration: (generation) =>
      timed('verifyGeneration', () => holder.plugin.verifyGeneration({ generation })),
    savePreRestoreSnapshot: (manifest) =>
      timed('savePreRestoreSnapshot', async () => {
        await holder.plugin.savePreRestoreSnapshot({ manifest });
      }),
    readPreRestoreSnapshot: () =>
      timed('readPreRestoreSnapshot', async () => {
        const res = await holder.plugin.readPreRestoreSnapshot();
        return res?.manifest ?? null;
      }),
    clearPreRestoreSnapshot: () => timed('clearPreRestoreSnapshot', () => holder.plugin.clearPreRestoreSnapshot()),
    recordOperation: (opId, type, targetId, extra) =>
      timed('recordOperation', () =>
        holder.plugin.recordOperation({ opId, type, targetId, ...(extra ? { extra } : {}) }),
      ),
    updateOperationStatus: (opId, status, emptyLibraryIntent, phase) =>
      timed('updateOperationStatus', () =>
        holder.plugin.updateOperationStatus({
          opId,
          status,
          ...(emptyLibraryIntent !== undefined ? { emptyLibraryIntent } : {}),
          ...(phase !== undefined ? { phase } : {}),
        }),
      ),
    setEmptyLibraryIntent: (emptyLibraryIntent) =>
      timed('setEmptyLibraryIntent', () => holder.plugin.setEmptyLibraryIntent({ emptyLibraryIntent })),
    getOperationLog: () => timed('getOperationLog', () => holder.plugin.getOperationLog()),
    reportBackgroundFailure: (detail) =>
      timed('reportBackgroundFailure', () => holder.plugin.reportBackgroundFailure({ detail })),
    beginRestore: () => timed('beginRestore', () => holder.plugin.beginRestore()),
    endRestore: () => timed('endRestore', () => holder.plugin.endRestore()),
    getRestoreState: () => holder.plugin.getRestoreState(),
    getDiagnostics: () => holder.plugin.getDiagnostics(),
    getPerfMetrics: () => holder.plugin.getPerfMetrics(),
  };
}

interface AsyncBackupEnvelope {
  requestId?: string;
  ok?: boolean;
  code?: string;
  data?: unknown;
  error?: string;
}

interface PendingAsyncBackupCall {
  method: string;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

export interface CreateAnnotationHostBridgeOptions {
  /** 默认单次异步调用超时（ms），便于测试注入短超时验证 */
  timeoutMs?: number;
}

function mapAsyncBridgeError(code: string | undefined, message: string | undefined, fallback: string): Error {
  const msg = message || fallback;
  if (code === 'STALE_GENERATION') return new StaleGenerationError(msg);
  if (code === 'RESTORE_BARRIER') return new RestoreBarrierError(msg);
  if (code === 'UNEXPECTED_DATA_LOSS') return new UnexpectedDataLossError(msg);
  const err = new Error(msg) as Error & { code?: string };
  if (code) err.code = code;
  return err;
}

/**
 * 后台 AI 解析 WebView 专用适配器（RC2 真异步升级）：
 * - 当原生注入 `backupInvokeAsync` 时，走 requestId + 异步回调（`window.__qgBackupAsyncResult`），
 *   JS 线程零阻塞等待，并带防重复回调、防过期串扰、超时、页面卸载清理；
 * - 兼容仅注入旧同步方法的历史单测夹具。
 */
export function createAnnotationHostBridge(
  host: AnnotationHostBackupSurface,
  options: CreateAnnotationHostBridgeOptions = {},
): NativeBackupBridge {
  const unsupported = (): Promise<never> =>
    Promise.reject(new Error('后台解析 WebView 仅支持增量备份写入、空库意图同步与恢复状态查询'));

  const useAsyncProtocol = typeof host.backupInvokeAsync === 'function';
  let seq = 0;
  let disposed = false;
  const pending = new Map<string, PendingAsyncBackupCall>();
  const globalTarget = globalThis as unknown as {
    __qgBackupAsyncResult?: (rawJson: string) => void;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };

  const handleAsyncResult = (rawJson: string): void => {
    let parsed: AsyncBackupEnvelope;
    try {
      parsed = JSON.parse(rawJson) as AsyncBackupEnvelope;
    } catch {
      return;
    }
    const reqId = parsed.requestId;
    if (!reqId) return;
    const entry = pending.get(reqId);
    // 忽略重复回调或已超时/已释放的旧任务回传，防止污染新任务
    if (!entry) return;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    recordPerfSpan('native_bridge', `AnnotationHost.${entry.method}`, nowMs() - entry.startedAt);
    if (parsed.ok) {
      entry.resolve(parsed.data);
    } else {
      entry.reject(mapAsyncBridgeError(parsed.code, parsed.error, `后台备份操作失败(${entry.method})`));
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('后台解析上下文已销毁，已取消未完成的备份调用'));
      pending.delete(id);
    }
    if (globalTarget.__qgBackupAsyncResult === handleAsyncResult) {
      delete globalTarget.__qgBackupAsyncResult;
    }
    if (typeof globalTarget.removeEventListener === 'function') {
      globalTarget.removeEventListener('pagehide', dispose);
      globalTarget.removeEventListener('beforeunload', dispose);
    }
  };

  if (useAsyncProtocol) {
    globalTarget.__qgBackupAsyncResult = handleAsyncResult;
    if (typeof globalTarget.addEventListener === 'function') {
      globalTarget.addEventListener('pagehide', dispose);
      globalTarget.addEventListener('beforeunload', dispose);
    }
  }

  const invokeAsync = <T>(
    method: string,
    payload: Record<string, unknown>,
    defaultTimeoutMs: number,
  ): Promise<T> => {
    if (disposed) {
      return Promise.reject(new Error('后台备份桥已释放'));
    }
    const fn = host.backupInvokeAsync;
    if (typeof fn !== 'function') {
      return Promise.reject(new Error('后台异步备份桥不可用'));
    }
    const requestId = `bgbk-${++seq}-${Math.random().toString(16).slice(2, 8)}`;
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const startedAt = nowMs();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        recordPerfSpan('native_bridge', `AnnotationHost.${method}.timeout`, nowMs() - startedAt);
        reject(new Error(`后台备份异步调用超时（${method}，${timeoutMs}ms）`));
      }, timeoutMs);
      pending.set(requestId, {
        method,
        startedAt,
        timer,
        resolve: resolve as (data: unknown) => void,
        reject,
      });
      try {
        fn.call(host, requestId, method, JSON.stringify(payload));
      } catch (err) {
        if (pending.delete(requestId)) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  };

  return {
    getStatus: async () => {
      if (useAsyncProtocol) {
        return invokeAsync<NativeBackupStatus>('getStatus', {}, 30_000);
      }
      return JSON.parse(host.backupGetStatus?.() ?? '{"available":false}') as NativeBackupStatus;
    },
    putChunk: async ({ category, key, text, sha256 }) => {
      if (useAsyncProtocol) {
        const res = await invokeAsync<{ sha256?: string; sizeBytes?: number }>(
          'putChunk',
          { category, key, text, sha256: sha256 ?? '' },
          30_000,
        );
        if (!res?.sha256) throw new Error('后台备份分片写入失败');
        return { sha256: res.sha256, sizeBytes: res.sizeBytes ?? text.length };
      }
      const res = JSON.parse(host.backupPutChunk?.(category, key, text, sha256 ?? '') ?? '{}') as {
        ok?: boolean;
        sha256?: string;
        sizeBytes?: number;
        error?: string;
      };
      if (!res.ok || !res.sha256) throw new Error(res.error || '后台备份分片写入失败');
      return { sha256: res.sha256, sizeBytes: res.sizeBytes ?? text.length };
    },
    hasChunks: async (category, keys, expectedHashes) => {
      if (keys.length === 0) return new Set();
      if (useAsyncProtocol) {
        const res = await invokeAsync<{ existingKeys?: string[] }>(
          'hasChunks',
          { category, keys, ...(expectedHashes ? { expectedHashes } : {}) },
          60_000,
        );
        return new Set(Array.isArray(res?.existingKeys) ? res.existingKeys : []);
      }
      const res = JSON.parse(
        host.backupHasChunks?.(
          category,
          JSON.stringify(keys),
          expectedHashes ? JSON.stringify(expectedHashes) : '',
        ) ?? '{}',
      ) as {
        ok?: boolean;
        existingKeys?: string[];
        error?: string;
      };
      if (!res.ok) throw new Error(res.error || '后台备份分片查询失败');
      return new Set(Array.isArray(res.existingKeys) ? res.existingKeys : []);
    },
    readChunk: unsupported,
    commitGeneration: async (manifest, retainCount = 2, expectedOrOptions) => {
      const opts = normalizeCommitOptions(expectedOrOptions);
      if (useAsyncProtocol) {
        return invokeAsync<BackupGenerationMeta>(
          'commitGeneration',
          {
            manifest,
            retainCount,
            expectedLatestGeneration:
              opts.expectedLatestGeneration !== undefined ? opts.expectedLatestGeneration : -1,
            expectedRestoreEpoch:
              opts.expectedRestoreEpoch !== undefined ? opts.expectedRestoreEpoch : -1,
          },
          60_000,
        );
      }
      const res = JSON.parse(
        host.backupCommitGeneration?.(
          JSON.stringify(manifest),
          retainCount,
          opts.expectedLatestGeneration !== undefined ? opts.expectedLatestGeneration : -1,
          opts.expectedRestoreEpoch !== undefined ? opts.expectedRestoreEpoch : -1,
        ) ?? '{}',
      ) as { ok?: boolean; code?: string; generation?: BackupGenerationMeta; error?: string };
      if (!res.ok || !res.generation) {
        throw mapAsyncBridgeError(res.code, res.error, '后台备份提交世代失败');
      }
      return res.generation;
    },
    listGenerations: unsupported,
    readGenerationManifest: unsupported,
    verifyGeneration: unsupported,
    savePreRestoreSnapshot: unsupported,
    readPreRestoreSnapshot: unsupported,
    clearPreRestoreSnapshot: unsupported,
    recordOperation: unsupported,
    updateOperationStatus: unsupported,
    setEmptyLibraryIntent: async (emptyLibraryIntent) => {
      if (useAsyncProtocol) {
        await invokeAsync('setEmptyLibraryIntent', { emptyLibraryIntent }, 20_000);
        return;
      }
      const res = JSON.parse(host.backupSetEmptyLibraryIntent?.(emptyLibraryIntent) ?? '{"ok":true}') as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok) throw new Error(res.error || '后台更新空库意图失败');
    },
    getOperationLog: unsupported,
    reportBackgroundFailure: async (detail) => {
      if (typeof host.backupReportFailure === 'function') {
        host.backupReportFailure(detail);
        return;
      }
      if (useAsyncProtocol) {
        await invokeAsync('reportFailure', { detail }, 10_000).catch(() => {});
      }
    },
    beginRestore: unsupported,
    endRestore: unsupported,
    getRestoreState: async () => ({
      restoreInProgress: Boolean(host.isRestoreInProgress?.()),
      restoreEpoch: Number(host.getRestoreEpoch?.() ?? 0),
    }),
    getDiagnostics: async () => ({ events: [] }),
    dispose,
  };
}

export function getNativeBackupBridge(): NativeBackupBridge | null {
  if (testBridgeOverride) return testBridgeOverride;
  if (isAndroidNativeBackupPresent()) {
    if (!cachedAndroidBridge) cachedAndroidBridge = createAndroidCapacitorBridge();
    return cachedAndroidBridge;
  }
  const host = getAnnotationHostBackupSurface();
  if (host) {
    if (cachedAnnotationHostSurface !== host || !cachedAnnotationHostBridge) {
      cachedAnnotationHostBridge?.dispose?.();
      cachedAnnotationHostSurface = host;
      cachedAnnotationHostBridge = createAnnotationHostBridge(host);
    }
    return cachedAnnotationHostBridge;
  }
  return null;
}

export function isNativeBackupAvailable(): boolean {
  return getNativeBackupBridge() !== null;
}

export function registerNativeBackupBridgeForTest(bridge: NativeBackupBridge | null): void {
  testBridgeOverride = bridge;
}

// ---------------------------------------------------------------------------
// 内存 AES-256-GCM 仿真存储（专供 Vitest 完整验证加密/双版本/故障场景）
// ---------------------------------------------------------------------------

export interface InMemoryBackupFaults {
  keystoreUnavailable: boolean;
  diskFull: boolean;
  crashNextCommit: boolean;
  corruptIndexOnNextRead: boolean;
  failPreRestoreSnapshot: boolean;
  failNextReadPreRestoreSnapshot: boolean;
  failNextRecordOperation: boolean;
  failNextPutChunk: boolean;
  corruptOpLog: boolean;
}

export interface InMemoryEncryptedBackupTestHandle {
  bridge: NativeBackupBridge;
  faults: InMemoryBackupFaults;
  /** 查看原始密文 Map（用于断言落盘字节不含任何明文） */
  rawEncryptedChunks: Map<string, Uint8Array>;
  rawEncryptedManifests: Map<number, Uint8Array>;
  corruptGeneration(generation: number): void;
  corruptChunk(category: BackupChunkCategory, key: string, preserveLength?: boolean): void;
  corruptIndex(): void;
  getPreRestoreRaw(): Uint8Array | null;
}

export function createInMemoryEncryptedBackupBridge(): InMemoryEncryptedBackupTestHandle {
  const chunks = new Map<string, Uint8Array>();
  const manifests = new Map<number, Uint8Array>();
  let indexCipher: Uint8Array | null = null;
  let preRestoreCipher: Uint8Array | null = null;
  let opLog: BackupOperationLog = { emptyLibraryIntent: false, operations: [] };
  let maxGen = 0;
  let restoreInProgress = false;
  let restoreEpoch = 0;
  let lastError: string | null = null;
  const diagEvents: Array<{ at: number; event: string; detail?: string }> = [];

  const faults: InMemoryBackupFaults = {
    keystoreUnavailable: false,
    diskFull: false,
    crashNextCommit: false,
    corruptIndexOnNextRead: false,
    failPreRestoreSnapshot: false,
    failNextReadPreRestoreSnapshot: false,
    failNextRecordOperation: false,
    failNextPutChunk: false,
    corruptOpLog: false,
  };

  let aesKeyPromise: Promise<CryptoKey> | null = null;
  const getAesKey = async (): Promise<CryptoKey> => {
    if (faults.keystoreUnavailable) {
      lastError = 'Keystore 不可用，已保留现有历史备份';
      throw new Error(lastError);
    }
    if (!aesKeyPromise) {
      const raw = new Uint8Array(32);
      globalThis.crypto.getRandomValues(raw);
      aesKeyPromise = globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
        'encrypt',
        'decrypt',
      ]);
    }
    return aesKeyPromise;
  };

  const encrypt = async (plainText: string): Promise<Uint8Array> => {
    const key = await getAesKey();
    const iv = new Uint8Array(12);
    globalThis.crypto.getRandomValues(iv);
    const plainBytes = new TextEncoder().encode(plainText);
    const ct = new Uint8Array(
      await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes),
    );
    const out = new Uint8Array(6 + 12 + ct.length);
    out.set([0x51, 0x47, 0x42, 0x4b, 1, 12], 0);
    out.set(iv, 6);
    out.set(ct, 18);
    return out;
  };

  const decrypt = async (encoded: Uint8Array): Promise<string> => {
    const key = await getAesKey();
    if (encoded.length <= 34 || encoded[0] !== 0x51 || encoded[1] !== 0x47) {
      throw new Error('备份密文已损坏');
    }
    const iv = encoded.slice(6, 18);
    const ct = encoded.slice(18);
    const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(plain);
  };

  const collectRefs = (
    manifest: BackupGenerationManifest,
  ): Array<{ category: BackupChunkCategory; ref: BackupChunkRef }> => {
    const refs: Array<{ category: BackupChunkCategory; ref: BackupChunkRef }> = [];
    for (const b of manifest.books) {
      refs.push({ category: 'books', ref: b.meta });
      refs.push({ category: 'books', ref: b.characters });
      if (b.aiHistory) refs.push({ category: 'books', ref: b.aiHistory });
      for (const c of b.chapters) refs.push({ category: 'books', ref: c });
    }
    refs.push({ category: 'voices', ref: manifest.voices.meta });
    for (const a of manifest.voices.audioBlobs) refs.push({ category: 'voices', ref: a });
    if (manifest.progress) refs.push({ category: 'progress', ref: manifest.progress });
    return refs;
  };

  const checkManifestChunksRecoverable = async (
    manifest: BackupGenerationManifest,
  ): Promise<boolean> => {
    for (const item of collectRefs(manifest)) {
      const cipher = chunks.get(`${item.category}/${item.ref.key}`);
      if (!cipher) return false;
      try {
        const plain = await decrypt(cipher);
        if ((await sha256Hex(plain)) !== item.ref.sha256) return false;
      } catch (err) {
        if (faults.keystoreUnavailable) throw err;
        return false;
      }
    }
    return true;
  };

  const toMeta = (m: BackupGenerationManifest): BackupGenerationMeta => ({
    schemaVersion: m.schemaVersion,
    generation: m.generation ?? 0,
    createdAt: m.createdAt,
    reason: m.reason,
    contentDigest: m.contentDigest,
    emptyLibraryIntent: m.emptyLibraryIntent,
    summary: m.summary,
    recoverable: true,
  });

  const scanManifests = async (): Promise<{
    recoverable: BackupGenerationManifest[];
    corruptCount: number;
  }> => {
    const gens = [...manifests.keys()].sort((a, b) => b - a);
    const recoverable: BackupGenerationManifest[] = [];
    let corruptCount = 0;
    for (const g of gens) {
      const cipher = manifests.get(g)!;
      try {
        const text = await decrypt(cipher);
        const parsed = JSON.parse(text) as BackupGenerationManifest;
        if (parsed.schemaVersion !== 1 || !parsed.summary || !Array.isArray(parsed.books)) {
          corruptCount += 1;
          continue;
        }
        const ok = await checkManifestChunksRecoverable(parsed);
        if (!ok) {
          corruptCount += 1;
          continue;
        }
        recoverable.push(parsed);
      } catch (error) {
        if (faults.keystoreUnavailable) throw error;
        corruptCount += 1;
      }
    }
    return { recoverable, corruptCount };
  };

  const computeStorageBytes = (): number => {
    let total = indexCipher ? indexCipher.byteLength : 0;
    if (preRestoreCipher) total += preRestoreCipher.byteLength;
    for (const v of chunks.values()) total += v.byteLength;
    for (const v of manifests.values()) total += v.byteLength;
    return total;
  };

  const hasPendingRestoreOp = (): boolean =>
    opLog.operations.some((o) => o.type === 'restore_generation' && o.status === 'pending');

  const hasActivePreRestoreOwner = (): boolean =>
    opLog.operations.some(
      (o) => o.type === 'restore_generation' && o.status === 'pending' && o.phase !== 'prepared',
    );

  const computeHighestAllocatedGen = (): number => {
    let highest = maxGen;
    for (const g of manifests.keys()) {
      if (g > highest) highest = g;
    }
    return highest;
  };

  const extractVoiceIdsFromManifest = async (
    manifest: BackupGenerationManifest,
    strictIfExpected: boolean,
  ): Promise<Set<string>> => {
    const ids = new Set<string>();
    const key = manifest.voices?.meta?.key;
    if (!key) {
      if (strictIfExpected) {
        throw new UnexpectedDataLossError('历史备份缺少克隆音色元数据引用，已暂停覆盖');
      }
      return ids;
    }
    const cipher = chunks.get(`voices/${key}`);
    if (!cipher) {
      if (strictIfExpected) {
        throw new UnexpectedDataLossError('无法读取历史克隆音色元数据分片，已暂停覆盖');
      }
      return ids;
    }
    try {
      const text = await decrypt(cipher);
      const parsed = JSON.parse(text) as Array<{ id?: string }>;
      for (const item of parsed) {
        if (item?.id) ids.add(item.id);
      }
      return ids;
    } catch (err) {
      if (faults.keystoreUnavailable) throw err;
      if (strictIfExpected) {
        throw new UnexpectedDataLossError('无法解密或解析历史克隆音色元数据，已暂停覆盖');
      }
      return ids;
    }
  };

  const isOpAfterPrev = (op: BackupOperationRecord, prevGen: number, prevCreatedAt: number): boolean => {
    if (typeof op.baselineGeneration === 'number') {
      return op.baselineGeneration >= prevGen;
    }
    return (op.updatedAt ?? op.createdAt) >= prevCreatedAt - 5000;
  };

  const enforceNoUnexpectedDataLoss = async (nextManifest: BackupGenerationManifest): Promise<void> => {
    const preScan = await scanManifests();
    if (preScan.recoverable.length === 0) return;
    const prevManifest = preScan.recoverable[0];
    const prevGen = prevManifest.generation ?? 0;
    if (prevManifest.summary.bookCount === 0 && prevManifest.summary.clonedVoiceCount === 0) return;

    if (faults.corruptOpLog) {
      const msg = '操作意图日志无法读取，已暂停覆盖与破坏性轮转以保护历史备份';
      lastError = msg;
      diagEvents.push({ at: Date.now(), event: 'backup.commit.rejected_oplog_corrupt', detail: msg });
      throw new UnexpectedDataLossError(msg);
    }

    let baselineBooks = new Set(prevManifest.books.map((b) => b.bookId));
    let baselineVoices = await extractVoiceIdsFromManifest(
      prevManifest,
      prevManifest.summary.clonedVoiceCount > 0,
    );
    const authorizedDeletedBooks = new Set<string>();
    const authorizedDeletedVoices = new Set<string>();

    const ops = opLog.operations;
    let startIdx = 0;
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const op = ops[i];
      if (op.status !== 'committed') continue;
      if (!isOpAfterPrev(op, prevGen, prevManifest.createdAt)) continue;
      if (op.type === 'clear_library') {
        baselineBooks = new Set();
        baselineVoices = new Set();
        startIdx = i + 1;
        break;
      }
      if (op.type === 'restore_generation') {
        let restoredBooks = op.targetBookIds ? new Set(op.targetBookIds) : null;
        let restoredVoices = op.targetVoiceIds ? new Set(op.targetVoiceIds) : null;
        if ((!restoredBooks || !restoredVoices) && op.targetGeneration) {
          const targetCipher = manifests.get(op.targetGeneration);
          if (!targetCipher) {
            throw new UnexpectedDataLossError(`无法读取已恢复目标版本 v${op.targetGeneration}，已暂停覆盖`);
          }
          const targetManifest = JSON.parse(await decrypt(targetCipher)) as BackupGenerationManifest;
          if (!restoredBooks) restoredBooks = new Set(targetManifest.books.map((b) => b.bookId));
          if (!restoredVoices) {
            restoredVoices = await extractVoiceIdsFromManifest(
              targetManifest,
              targetManifest.summary.clonedVoiceCount > 0,
            );
          }
        }
        if (restoredBooks) baselineBooks = restoredBooks;
        if (restoredVoices) baselineVoices = restoredVoices;
        startIdx = i + 1;
        break;
      }
    }

    for (let i = startIdx; i < ops.length; i += 1) {
      const op = ops[i];
      if (op.status !== 'committed' && op.status !== 'pending') continue;
      if (!isOpAfterPrev(op, prevGen, prevManifest.createdAt)) continue;
      if (op.type === 'delete_book' && op.targetId) authorizedDeletedBooks.add(op.targetId);
      if (op.type === 'delete_voice' && op.targetId) authorizedDeletedVoices.add(op.targetId);
    }

    const nextBooks = new Set(nextManifest.books.map((b) => b.bookId));
    const nextVoices = await extractVoiceIdsFromManifest(nextManifest, false);

    for (const bookId of baselineBooks) {
      if (!nextBooks.has(bookId) && !authorizedDeletedBooks.has(bookId)) {
        const msg = `原生防覆盖保护：检测到书籍 ${bookId} 意外消失（上次有效备份 v${prevGen} 中存在且无正常删除或恢复记录），已拒绝覆盖历史备份`;
        lastError = msg;
        diagEvents.push({ at: Date.now(), event: 'backup.commit.rejected_unexpected_missing', detail: bookId });
        throw new UnexpectedDataLossError(msg);
      }
    }
    for (const voiceId of baselineVoices) {
      if (!nextVoices.has(voiceId) && !authorizedDeletedVoices.has(voiceId)) {
        const msg = `原生防覆盖保护：检测到克隆音色 ${voiceId} 意外消失（上次有效备份 v${prevGen} 中存在且无正常删除或恢复记录），已拒绝覆盖历史备份`;
        lastError = msg;
        diagEvents.push({ at: Date.now(), event: 'backup.commit.rejected_unexpected_missing', detail: voiceId });
        throw new UnexpectedDataLossError(msg);
      }
    }
  };

  const bridge: NativeBackupBridge = {
    async putChunk({ category, key, text, sha256 }) {
      if (faults.diskFull) {
        lastError = '本地剩余存储空间不足，已保留原有有效备份';
        throw new Error(lastError);
      }
      if (faults.failNextPutChunk) {
        faults.failNextPutChunk = false;
        lastError = '模拟分片写入失败';
        throw new Error(lastError);
      }
      const actualSha = await sha256Hex(text);
      if (sha256 && sha256 !== actualSha) throw new Error('分片 SHA-256 校验失败');
      const fullKey = `${category}/${key}`;
      const existing = chunks.get(fullKey);
      if (existing) {
        try {
          const prevPlain = await decrypt(existing);
          const prevSha = await sha256Hex(prevPlain);
          if (prevSha === actualSha) {
            return { sha256: actualSha, sizeBytes: new TextEncoder().encode(text).byteLength };
          }
          throw new Error(`不可变分片已存在不同摘要内容，拒绝覆盖: ${fullKey}`);
        } catch (err) {
          if (faults.keystoreUnavailable) throw err;
          if (err instanceof Error && err.message.includes('拒绝覆盖')) throw err;
          // 既有分片密文已损坏，允许自愈重写
          diagEvents.push({ at: Date.now(), event: 'backup.chunk.healing', detail: fullKey });
        }
      }
      const cipher = await encrypt(text);
      const verified = await decrypt(cipher);
      if ((await sha256Hex(verified)) !== actualSha) throw new Error('写后回读校验失败');
      chunks.set(fullKey, cipher);
      return { sha256: actualSha, sizeBytes: new TextEncoder().encode(text).byteLength };
    },

    async hasChunks(category, keys, expectedHashes) {
      await getAesKey();
      const set = new Set<string>();
      for (const key of keys) {
        const cipher = chunks.get(`${category}/${key}`);
        if (!cipher) continue;
        try {
          const plain = await decrypt(cipher);
          const expected = expectedHashes?.[key];
          if (expected && (await sha256Hex(plain)) !== expected) {
            continue;
          }
          set.add(key);
        } catch (err) {
          if (faults.keystoreUnavailable) throw err;
          // 损坏分片不计入 existing，迫使重新写入自愈
        }
      }
      return set;
    },

    async readChunk(category, key) {
      const cipher = chunks.get(`${category}/${key}`);
      if (!cipher) throw new Error(`分片不存在: ${category}/${key}`);
      const text = await decrypt(cipher);
      return {
        text,
        sha256: await sha256Hex(text),
        sizeBytes: new TextEncoder().encode(text).byteLength,
      };
    },

    async commitGeneration(manifestInput, retainCount = 2, expectedOrOptions) {
      const opts = normalizeCommitOptions(expectedOrOptions);
      if (faults.diskFull) {
        lastError = '本地剩余存储空间不足，已保留原有有效备份';
        throw new Error(lastError);
      }
      const keep = Math.max(2, retainCount);
      await getAesKey();

      // P1-4：在统一提交点检查恢复进行中状态与恢复纪元
      if (restoreInProgress) {
        diagEvents.push({ at: Date.now(), event: 'backup.commit.rejected_restore_active', detail: `epoch=${restoreEpoch}` });
        throw new RestoreBarrierError(`当前正在执行数据恢复，已拦截备份提交（epoch=${restoreEpoch}）`);
      }
      if (opts.expectedRestoreEpoch !== undefined && restoreEpoch !== opts.expectedRestoreEpoch) {
        diagEvents.push({
          at: Date.now(),
          event: 'backup.commit.rejected_restore_epoch',
          detail: `expected=${opts.expectedRestoreEpoch} actual=${restoreEpoch}`,
        });
        throw new RestoreBarrierError(
          `备份计算期间已完成数据恢复（期望 epoch=${opts.expectedRestoreEpoch}，当前 epoch=${restoreEpoch}），已丢弃过期快照`,
        );
      }
      // M0-3：存在未解决的挂起恢复操作时，拒绝后台/自动提交，防止轮转掉可恢复版本
      if (hasPendingRestoreOp()) {
        diagEvents.push({ at: Date.now(), event: 'backup.commit.rejected_pending_restore', detail: `epoch=${restoreEpoch}` });
        throw new RestoreBarrierError('存在未解决的恢复失败记录，已拦截备份提交并禁止轮转可恢复版本');
      }

      // P2-1：以磁盘最高已分配世代号作为并发提交基线
      const currentAllocated = computeHighestAllocatedGen();
      if (opts.expectedLatestGeneration !== undefined && currentAllocated > opts.expectedLatestGeneration) {
        throw new StaleGenerationError(
          `检测到并发新备份世代（期望基线 v${opts.expectedLatestGeneration}，当前最新 v${currentAllocated}）`,
        );
      }
      const nextGen = currentAllocated + 1;
      const manifest: BackupGenerationManifest = {
        ...manifestInput,
        schemaVersion: 1,
        generation: nextGen,
      };
      for (const item of collectRefs(manifest)) {
        const cipher = chunks.get(`${item.category}/${item.ref.key}`);
        if (!cipher) throw new Error(`缺少分片: ${item.category}/${item.ref.key}`);
        const plain = await decrypt(cipher);
        if ((await sha256Hex(plain)) !== item.ref.sha256) {
          throw new Error(`分片摘要不匹配: ${item.category}/${item.ref.key}`);
        }
      }

      // P1-1：原生提交层统一执行历史书籍与克隆音色意外消失保护
      if (!opts.allowMissingOverride) {
        await enforceNoUnexpectedDataLoss(manifest);
      }

      const cipher = await encrypt(JSON.stringify(manifest));
      if (faults.crashNextCommit) {
        faults.crashNextCommit = false;
        throw new Error('模拟写入期间进程中断');
      }
      await decrypt(cipher);
      maxGen = nextGen;
      manifests.set(nextGen, cipher);

      // 原子更新空库意图：仅在新世代提交成功后更新
      const hasData = manifest.summary.bookCount > 0 || manifest.summary.clonedVoiceCount > 0;
      if (!faults.corruptOpLog) {
        if (hasData) opLog.emptyLibraryIntent = false;
        else if (manifest.emptyLibraryIntent) opLog.emptyLibraryIntent = true;
      }

      // 仅按「完整可恢复版本」计数，确保至少保留 keep (>=2) 个真正可恢复版本；日志损坏或存在挂起恢复时暂停 GC
      const scanned = await scanManifests();
      if (!faults.corruptOpLog && !hasPendingRestoreOp() && scanned.recoverable.length > keep) {
        for (const old of scanned.recoverable.slice(keep)) {
          if (old.generation) manifests.delete(old.generation);
        }
        const reachable = new Set<string>();
        for (const m of scanned.recoverable.slice(0, keep)) {
          for (const r of collectRefs(m)) reachable.add(`${r.category}/${r.ref.key}`);
        }
        let preReadable = true;
        if (preRestoreCipher) {
          try {
            const pre = JSON.parse(await decrypt(preRestoreCipher)) as BackupGenerationManifest;
            for (const r of collectRefs(pre)) reachable.add(`${r.category}/${r.ref.key}`);
          } catch {
            preReadable = false;
          }
        }
        if (preReadable) {
          for (const k of [...chunks.keys()]) {
            if (!reachable.has(k)) chunks.delete(k);
          }
        }
      }

      const after = await scanManifests();
      const latestAllocatedGeneration = computeHighestAllocatedGen();
      indexCipher = await encrypt(
        JSON.stringify({
          generations: after.recoverable.map(toMeta),
          latestAllocatedGeneration,
          latestRecoverableGeneration: after.recoverable[0]?.generation ?? 0,
        }),
      );
      lastError = null;
      diagEvents.push({ at: Date.now(), event: 'backup.generation_committed', detail: `gen=${nextGen}` });
      return toMeta(manifest);
    },

    async listGenerations() {
      await getAesKey();
      const latestAllocatedGeneration = computeHighestAllocatedGen();
      if (faults.corruptIndexOnNextRead) {
        faults.corruptIndexOnNextRead = false;
        indexCipher = new Uint8Array([1, 2, 3, 4]);
      }
      if (indexCipher) {
        try {
          const parsed = JSON.parse(await decrypt(indexCipher)) as { generations: BackupGenerationMeta[] };
          if (
            Array.isArray(parsed.generations) &&
            parsed.generations.length === manifests.size &&
            parsed.generations.every((g) => manifests.has(g.generation))
          ) {
            return {
              generations: parsed.generations,
              latestAllocatedGeneration,
              latestRecoverableGeneration: parsed.generations[0]?.generation ?? 0,
              corruptManifestCount: 0,
              rescanned: false,
            };
          }
        } catch (err) {
          if (faults.keystoreUnavailable) throw err;
        }
      }
      const scanned = await scanManifests();
      const metas = scanned.recoverable.map(toMeta);
      if (metas.length > 0) {
        indexCipher = await encrypt(
          JSON.stringify({
            generations: metas,
            latestAllocatedGeneration,
            latestRecoverableGeneration: metas[0]?.generation ?? 0,
          }),
        );
      }
      return {
        generations: metas,
        latestAllocatedGeneration,
        latestRecoverableGeneration: metas[0]?.generation ?? 0,
        corruptManifestCount: scanned.corruptCount,
        rescanned: true,
      };
    },

    async readGenerationManifest(generation) {
      const cipher = manifests.get(generation);
      if (!cipher) throw new Error(`世代不存在: ${generation}`);
      return JSON.parse(await decrypt(cipher)) as BackupGenerationManifest;
    },

    async verifyGeneration(generation) {
      try {
        const manifest = await bridge.readGenerationManifest(generation);
        const refs = collectRefs(manifest);
        const failed: string[] = [];
        let verified = 0;
        for (const item of refs) {
          try {
            const read = await bridge.readChunk(item.category, item.ref.key);
            if (read.sha256 === item.ref.sha256) verified += 1;
            else failed.push(`${item.category}/${item.ref.key}:sha_mismatch`);
          } catch (err) {
            if (faults.keystoreUnavailable) throw err;
            failed.push(`${item.category}/${item.ref.key}:read_failed`);
          }
        }
        return {
          generation,
          valid: failed.length === 0,
          verifiedChunks: verified,
          totalChunks: refs.length,
          failedChunks: failed,
          contentDigest: manifest.contentDigest,
        };
      } catch (err) {
        return {
          generation,
          valid: false,
          keystoreUnavailable: faults.keystoreUnavailable,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async savePreRestoreSnapshot(manifest) {
      if (faults.diskFull) {
        lastError = '本地剩余存储空间不足，无法保存恢复前快照';
        throw new Error(lastError);
      }
      if (faults.failPreRestoreSnapshot) {
        lastError = '模拟恢复前快照保存失败';
        throw new Error(lastError);
      }
      // M0-3：存在已越过 prepared 阶段的未解决恢复操作且已有合法原库快照时，禁止覆写唯一原库快照
      if (preRestoreCipher && hasActivePreRestoreOwner()) {
        let existingValid = false;
        try {
          const existing = JSON.parse(await decrypt(preRestoreCipher)) as BackupGenerationManifest;
          existingValid = Boolean(existing?.schemaVersion === 1 && existing?.summary);
        } catch (err) {
          if (faults.keystoreUnavailable) throw err;
          existingValid = false;
        }
        if (existingValid) {
          diagEvents.push({ at: Date.now(), event: 'backup.pre_restore.protected_existing', detail: 'pending_restore_present' });
          throw new Error('存在未解决的恢复操作，拒绝覆盖唯一原库恢复前快照');
        }
      }
      const ok = await checkManifestChunksRecoverable(manifest);
      if (!ok) {
        throw new Error('恢复前快照引用分片不完整或已损坏');
      }
      const cipher = await encrypt(JSON.stringify(manifest));
      // 写后回读验证
      const parsed = JSON.parse(await decrypt(cipher)) as BackupGenerationManifest;
      if (!(await checkManifestChunksRecoverable(parsed))) {
        throw new Error('恢复前快照写后回读校验失败');
      }
      preRestoreCipher = cipher;
    },

    async readPreRestoreSnapshot() {
      if (faults.failNextReadPreRestoreSnapshot) {
        faults.failNextReadPreRestoreSnapshot = false;
        throw new Error('模拟恢复前快照读取失败');
      }
      if (!preRestoreCipher) return null;
      return JSON.parse(await decrypt(preRestoreCipher)) as BackupGenerationManifest;
    },

    async clearPreRestoreSnapshot() {
      preRestoreCipher = null;
    },

    async recordOperation(opId, type, targetId, extra) {
      if (faults.failNextRecordOperation) {
        faults.failNextRecordOperation = false;
        throw new Error('模拟删除/恢复意图记录写入失败');
      }
      opLog.operations.push({
        opId,
        type,
        targetId,
        status: 'pending',
        baselineGeneration: computeHighestAllocatedGen(),
        ...(extra ?? {}),
        createdAt: Date.now(),
      });
    },

    async updateOperationStatus(opId, status, emptyLibraryIntent, phase) {
      for (let i = opLog.operations.length - 1; i >= 0; i -= 1) {
        if (opLog.operations[i].opId === opId) {
          opLog.operations[i].status = status;
          if (phase) opLog.operations[i].phase = phase;
          opLog.operations[i].updatedAt = Date.now();
          break;
        }
      }
      if (typeof emptyLibraryIntent === 'boolean') {
        opLog.emptyLibraryIntent = emptyLibraryIntent;
      }
    },

    async setEmptyLibraryIntent(emptyLibraryIntent) {
      opLog.emptyLibraryIntent = emptyLibraryIntent;
    },

    async getOperationLog() {
      return {
        emptyLibraryIntent: opLog.emptyLibraryIntent,
        operations: opLog.operations.map((o) => ({ ...o })),
      };
    },

    async reportBackgroundFailure(detail) {
      lastError = detail;
      diagEvents.push({ at: Date.now(), event: 'backup.background.failed', detail });
    },

    async beginRestore() {
      restoreInProgress = true;
      restoreEpoch += 1;
      return { restoreInProgress, restoreEpoch };
    },

    async endRestore() {
      restoreInProgress = false;
      return { restoreInProgress, restoreEpoch };
    },

    async getRestoreState() {
      return { restoreInProgress, restoreEpoch };
    },

    async getDiagnostics() {
      return { events: [...diagEvents] };
    },

    async getStatus() {
      if (faults.keystoreUnavailable) {
        return {
          available: true,
          encrypted: true,
          keystoreHealthy: false,
          lastError: 'Keystore 不可用，已保留现有历史备份',
          storageBytes: computeStorageBytes(),
          freeSpaceBytes: faults.diskFull ? 0 : 1024 * 1024 * 512,
          generations: [],
          latestAllocatedGeneration: computeHighestAllocatedGen(),
          latestRecoverableGeneration: 0,
          corruptManifestCount: 0,
          hasPreRestoreSnapshot: preRestoreCipher !== null,
          emptyLibraryIntent: opLog.emptyLibraryIntent,
          pendingOperations: opLog.operations.filter((o) => o.status === 'pending'),
          restoreInProgress,
          restoreEpoch,
        };
      }
      const listed = await bridge.listGenerations();
      return {
        available: true,
        encrypted: true,
        keystoreHealthy: true,
        lastError,
        storageBytes: computeStorageBytes(),
        freeSpaceBytes: faults.diskFull ? 0 : 1024 * 1024 * 512,
        generations: listed.generations,
        latestAllocatedGeneration: listed.latestAllocatedGeneration,
        latestRecoverableGeneration: listed.latestRecoverableGeneration,
        corruptManifestCount: listed.corruptManifestCount,
        rescanned: listed.rescanned,
        hasPreRestoreSnapshot: preRestoreCipher !== null,
        emptyLibraryIntent: opLog.emptyLibraryIntent,
        pendingOperations: opLog.operations.filter((o) => o.status === 'pending'),
        restoreInProgress,
        restoreEpoch,
      };
    },
  };

  return {
    bridge,
    faults,
    rawEncryptedChunks: chunks,
    rawEncryptedManifests: manifests,
    corruptGeneration(generation: number) {
      manifests.set(generation, new Uint8Array([0x00, 0x01, 0x02, 0x03]));
    },
    corruptChunk(category: BackupChunkCategory, key: string, preserveLength = true) {
      const fullKey = `${category}/${key}`;
      const existing = chunks.get(fullKey);
      if (existing && preserveLength) {
        const corrupted = new Uint8Array(existing);
        corrupted[corrupted.length - 1] ^= 0xff;
        corrupted[corrupted.length - 2] ^= 0xaa;
        chunks.set(fullKey, corrupted);
      } else {
        chunks.set(fullKey, new Uint8Array([0x51, 0x47, 0x42, 0x4b, 1, 12, ...new Uint8Array(40)]));
      }
    },
    corruptIndex() {
      indexCipher = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    },
    getPreRestoreRaw() {
      return preRestoreCipher;
    },
  };
}
