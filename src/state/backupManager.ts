/**
 * 本地数据保护与异常恢复管理器（Batch 4.2.1 加固版）。
 *
 * 职责与安全保障：
 * 1. 增量分片自动备份：按书籍/章节/音频摘要去重分片，带优先级与 maxWait 防抖调度；
 *    仅在世代提交成功后才清除本次已处理的变更标记，并基于原生世代号检测跨 WebView 并发冲突（防旧缓存倒退）。
 * 2. 可恢复删除意图跟踪：删书/清库/删音色先落原生 pending 意图（失败则中止破坏性删除），成功后 committed。
 * 3. 完整性与整书/音色意外消失检测：严格核验章节数/序号/归属/音色/断点，并对照最近有效备份与删除日志识别意外消失。
 * 4. 强制恢复前快照与分阶段持久化恢复事务（prepared → snapshot_saved → applying → applied → verified → committed）：
 *    健康数据存在时恢复前快照失败必须中止；恢复中途崩溃后启动时按实际摘要决定提交、回滚或冻结；
 *    明确指定的恢复版本不存在时直接报错，绝不静默切换其他版本。
 */

import type { AiHistoryRecord, BackupDbSnapshot } from '../storage/db';
import {
  exportBackupDbSnapshot,
  inspectDatabaseIntegrity,
  inspectDatabaseIntegrityFast,
  listBooks,
  listClonedVoices,
  readBookBackupBundle,
  readBookMetaAndCharacters,
  readBookPartialChapters,
  restoreExactSnapshot,
  setDbWritesBlocked,
  waitForInFlightDbWrites,
  type DbIntegrityReport,
} from '../storage/db';
import { nowMs, recordPerfSpan } from '../core/perfMonitor';
import type { Book, Chapter, CharacterProfile, ClonedVoice } from '../types/models';
import {
  buildBackupSummary,
  computeSnapshotContentDigest,
  sha256Hex,
  splitClonedVoiceForBackup,
  toSafePathSegment,
  validateBackupDbSnapshot,
  type BackupVoiceMeta,
  type ProgressEntry,
} from '../core/backupValidation';
import { logDiag } from '../core/diagnostics';
import {
  getNativeBackupBridge,
  RestoreBarrierError,
  StaleGenerationError,
  UnexpectedDataLossError,
  type BackupBookManifestRef,
  type BackupChunkRef,
  type BackupGenerationManifest,
  type BackupGenerationMeta,
  type BackupOperationRecord,
  type BackupSummary,
  type BackupVerifyReport,
  type NativeBackupBridge,
  type NativeBackupStatus,
} from '../core/nativeBackup';
import { createStore } from './signal';

export interface BackupStatusView {
  available: boolean;
  encrypted: boolean;
  keystoreHealthy: boolean;
  autoBackupFrozen: boolean;
  freezeReason: string | null;
  lastBackupAt: number | null;
  lastError: string | null;
  storageBytes: number;
  freeSpaceBytes: number;
  generations: BackupGenerationMeta[];
  corruptManifestCount: number;
  hasPreRestoreSnapshot: boolean;
  busy: boolean;
  lastVerifyReport: BackupVerifyReport | null;
}

export type RecoveryAnomalyKind = 'abnormal_empty' | 'read_error' | 'partial_missing';

export interface RecoveryPromptState {
  anomalyKind: RecoveryAnomalyKind;
  message: string;
  issues: string[];
  recommendedGeneration: BackupGenerationMeta;
  availableGenerations: BackupGenerationMeta[];
  dismissed: boolean;
}

export interface BackupRuntimeHooks {
  pauseWriters: () => Promise<void>;
  reloadState: () => Promise<void>;
  notify?: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

export interface BackupTriggerResult {
  committed: boolean;
  generation?: BackupGenerationMeta;
  skippedReason?: string;
}

export interface RestoreExecutionResult {
  generation: number;
  summary: BackupSummary;
  contentDigest: string;
  usedFallbackGeneration: boolean;
}

export interface RestoreOptions {
  /** 仅当当前库已部分损坏且用户显式确认放弃未救出数据时允许覆盖 */
  forceDisasterOverwrite?: boolean;
}

const DEFAULT_STATUS: BackupStatusView = {
  available: false,
  encrypted: true,
  keystoreHealthy: true,
  autoBackupFrozen: false,
  freezeReason: null,
  lastBackupAt: null,
  lastError: null,
  storageBytes: 0,
  freeSpaceBytes: 0,
  generations: [],
  corruptManifestCount: 0,
  hasPreRestoreSnapshot: false,
  busy: false,
  lastVerifyReport: null,
};

export const backupStatusStore = createStore<BackupStatusView>(DEFAULT_STATUS);
export const recoveryPromptStore = createStore<RecoveryPromptState | null>(null);

let runtimeHooks: BackupRuntimeHooks = {
  pauseWriters: async () => {},
  reloadState: async () => {},
};

/** 供 store.ts 注入运行时暂停与状态重载钩子（避免循环依赖） */
export function registerBackupRuntimeHooks(hooks: BackupRuntimeHooks): void {
  runtimeHooks = hooks;
}

// ---------------------------------------------------------------------------
// 内部增量缓存、恢复纪元、事务性脏追踪与优先级/maxWait 调度
// ---------------------------------------------------------------------------

interface CachedBookBackupState {
  book: Book;
  chapters: Chapter[];
  characters: CharacterProfile[];
  aiHistory?: AiHistoryRecord;
  manifestRef: BackupBookManifestRef;
  chapterHashes: Map<string, { ref: BackupChunkRef; serialized: string }>;
}

interface CachedVoicesBackupState {
  voices: ClonedVoice[];
  metaRef: BackupChunkRef;
  audioBlobs: BackupChunkRef[];
}

const bookCache = new Map<string, CachedBookBackupState>();
let voicesCache: CachedVoicesBackupState | null = null;
let cacheInitialized = false;
/** 当前 WebView 本地缓存对应的最新原生世代号，用于识别另一 WebView 的并发写入 */
let lastSyncedGeneration = 0;

let localRestoreEpoch = 0;
let autoBackupFrozen = false;
let freezeReason: string | null = null;
let backupChain: Promise<unknown> = Promise.resolve();

// 事务性脏标记：每个变更带单调序号与受影响粒度（meta_chars / chapters / full），仅在提交成功后清除本次已处理的变更
type BookDirtyScope = 'meta_chars' | 'chapters' | 'full';
type BackupExecutionContext = 'main' | 'background_worker';
let backupExecutionContext: BackupExecutionContext = 'main';
let mutationSeq = 0;
const dirtyBookSeq = new Map<string, number>();
const dirtyBookScope = new Map<string, BookDirtyScope>();
const dirtyBookChapterIds = new Map<string, Set<string>>();
const deletedBookSeq = new Map<string, number>();
let dirtyVoicesSeq = 0;
let dirtyProgressSeq = 0;
let dirtyAll = true;
let hasPendingDirty = false;

/** 区分主 WebView 与后台 AI 解析 Worker 的自动备份调度策略（避免双 WebView 高频抢锁） */
export function setBackupExecutionContext(context: BackupExecutionContext): void {
  backupExecutionContext = context;
}

function markBookDirty(bookId: string, scope: BookDirtyScope, chapterIds?: readonly string[]): void {
  mutationSeq += 1;
  dirtyBookSeq.set(bookId, mutationSeq);
  const existingScope = dirtyBookScope.get(bookId);
  if (scope === 'full' || existingScope === 'full') {
    dirtyBookScope.set(bookId, 'full');
    dirtyBookChapterIds.delete(bookId);
  } else if (scope === 'chapters' || existingScope === 'chapters') {
    dirtyBookScope.set(bookId, 'chapters');
    if (chapterIds && chapterIds.length > 0) {
      let set = dirtyBookChapterIds.get(bookId);
      if (!set) {
        set = new Set<string>();
        dirtyBookChapterIds.set(bookId, set);
      }
      for (const cid of chapterIds) {
        if (cid) set.add(cid);
      }
    } else if (scope === 'chapters') {
      // 未指定具体章节时升级为整书刷新
      dirtyBookScope.set(bookId, 'full');
      dirtyBookChapterIds.delete(bookId);
    }
  } else {
    dirtyBookScope.set(bookId, 'meta_chars');
  }
}

type BackupPriority = 'high' | 'low';
let pendingReason = 'auto';
let pendingPriority: BackupPriority = 'low';
let firstPendingAt: number | null = null;
let activeMaxWaitMs = 60_000;
let scheduledFireAt: number | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** 仅用于测试：注入恢复阶段失败（before_apply 触发回滚 / after_applied 模拟确认前强杀 / verify_mismatch 模拟落盘后校验失败） */
export type RestoreFailurePhaseInjection = 'before_apply' | 'after_applied' | 'verify_mismatch' | null;
let testRestoreFailurePhase: RestoreFailurePhaseInjection = null;
/** 仅用于测试（D08-32）：在计算完备份清单后、调用原生 commitGeneration 前插入并发钩子 */
let testBeforeCommitHook: (() => Promise<void>) | null = null;

export function injectRestoreWriteFailureOnceForTest(enable: boolean): void {
  testRestoreFailurePhase = enable ? 'before_apply' : null;
}

export function injectRestoreFailurePhaseOnceForTest(phase: RestoreFailurePhaseInjection): void {
  testRestoreFailurePhase = phase;
}

export function setBeforeCommitHookForTest(hook: (() => Promise<void>) | null): void {
  testBeforeCommitHook = hook;
}

export function getRestoreEpoch(): number {
  return localRestoreEpoch;
}

export function isAutoBackupFrozen(): boolean {
  return autoBackupFrozen;
}

export function hasPendingBackupMutations(): boolean {
  return (
    hasPendingDirty ||
    dirtyBookSeq.size > 0 ||
    deletedBookSeq.size > 0 ||
    dirtyVoicesSeq > 0 ||
    dirtyProgressSeq > 0
  );
}

/** 等待当前正在执行的串行备份/恢复链完成 */
export async function waitForBackupIdle(): Promise<void> {
  await backupChain;
}

function enqueueSerialized<T>(task: () => Promise<T>): Promise<T> {
  const run = backupChain.then(task, task);
  backupChain = run.catch(() => {});
  return run;
}

function makeOpId(prefix: string): string {
  const rand = Math.random().toString(16).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

function clearPendingDebounce(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  scheduledFireAt = null;
}

function resetScheduleTracking(): void {
  clearPendingDebounce();
  firstPendingAt = null;
  pendingPriority = 'low';
  activeMaxWaitMs = 60_000;
}

function invalidateIncrementalCache(): void {
  bookCache.clear();
  voicesCache = null;
  cacheInitialized = false;
  dirtyAll = true;
}

// ---------------------------------------------------------------------------
// 整书 / 音色意外消失检测（P1-1 + P1-4 + D08-34）
// ---------------------------------------------------------------------------

function isOpApplicableAfterGen(op: BackupOperationRecord, prevGen: number, prevCreatedAt: number): boolean {
  if (typeof op.baselineGeneration === 'number') {
    return op.baselineGeneration >= prevGen;
  }
  return (op.updatedAt ?? op.createdAt) >= prevCreatedAt - 5000;
}

function isBackgroundBridgeUnsupportedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes('后台解析 WebView 仅支持');
}

async function detectUnexpectedMissingFromLatestBackup(
  bridge: NativeBackupBridge,
  integrity: DbIntegrityReport,
  status: NativeBackupStatus,
): Promise<string[]> {
  if (integrity.status !== 'healthy') return [];
  const latestMeta = status.generations[0];
  if (!latestMeta) return [];
  if (latestMeta.summary.bookCount === 0 && latestMeta.summary.clonedVoiceCount === 0) return [];

  let latestManifest: BackupGenerationManifest;
  let opLogOps: BackupOperationRecord[] = [];
  try {
    latestManifest = await bridge.readGenerationManifest(latestMeta.generation);
    const opLog = await bridge.getOperationLog();
    opLogOps = opLog.operations;
  } catch (err) {
    // 后台 AnnotationHost 不暴露只读清单/操作日志方法，由原生 commitGeneration() 在锁内强制执行同等检查
    if (isBackgroundBridgeUnsupportedError(err)) {
      return [];
    }
    const detail = err instanceof Error ? err.message : String(err);
    logDiag('warn', 'backup.missing_check.read_failed', { detail });
    return [`无法读取历史备份清单或操作日志（${detail}），已冻结自动轮转以保护历史备份`];
  }

  let baselineBooks = new Set(latestManifest.books.map((b) => b.bookId));
  let baselineVoices: Map<string, string> | null = null;
  let startIdx = 0;

  // 若在 latestMeta 之后已成功执行清空或主动恢复旧版本，按合法基线比对（避免 D08-34 误报）
  let restoredExplicitBaseline = false;
  let restoredTargetVoiceIds: Set<string> | null = null;
  for (let i = opLogOps.length - 1; i >= 0; i -= 1) {
    const op = opLogOps[i];
    if (op.status !== 'committed') continue;
    if (!isOpApplicableAfterGen(op, latestMeta.generation, latestMeta.createdAt)) continue;
    if (op.type === 'clear_library') {
      return [];
    }
    if (op.type === 'restore_generation') {
      if (op.targetBookIds) {
        baselineBooks = new Set(op.targetBookIds);
      } else if (op.targetGeneration) {
        try {
          const targetManifest = await bridge.readGenerationManifest(op.targetGeneration);
          baselineBooks = new Set(targetManifest.books.map((b) => b.bookId));
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return [`无法读取已恢复版本 v${op.targetGeneration} 清单（${detail}），已冻结自动轮转`];
        }
      }
      if (op.targetVoiceIds) {
        restoredTargetVoiceIds = new Set(op.targetVoiceIds);
        restoredExplicitBaseline = true;
      } else if (op.targetGeneration) {
        try {
          const targetManifest = await bridge.readGenerationManifest(op.targetGeneration);
          if (targetManifest.summary.clonedVoiceCount > 0) {
            const vmChunk = await bridge.readChunk('voices', targetManifest.voices.meta.key);
            const vms = JSON.parse(vmChunk.text) as BackupVoiceMeta[];
            restoredTargetVoiceIds = new Set(vms.map((v) => v.id));
          } else {
            restoredTargetVoiceIds = new Set();
          }
          restoredExplicitBaseline = true;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return [`无法读取已恢复版本 v${op.targetGeneration} 音色元数据（${detail}），已冻结自动轮转`];
        }
      }
      startIdx = i + 1;
      break;
    }
  }

  const authorizedDeletedBooks = new Set<string>();
  const authorizedDeletedVoices = new Set<string>();
  for (let i = startIdx; i < opLogOps.length; i += 1) {
    const op = opLogOps[i];
    if (op.status !== 'committed' && op.status !== 'pending') continue;
    if (!isOpApplicableAfterGen(op, latestMeta.generation, latestMeta.createdAt)) continue;
    if (op.type === 'delete_book' && op.targetId) authorizedDeletedBooks.add(op.targetId);
    if (op.type === 'delete_voice' && op.targetId) authorizedDeletedVoices.add(op.targetId);
  }

  const currentBooks = new Set(integrity.bookIds);
  const currentVoices = new Set(integrity.clonedVoiceIds);
  const issues: string[] = [];

  for (const bookId of baselineBooks) {
    if (!currentBooks.has(bookId) && !authorizedDeletedBooks.has(bookId)) {
      issues.push(
        `检测到书籍 ${bookId} 意外消失（无正常删除记录，上次备份 v${latestMeta.generation} 中存在）`,
      );
    }
  }

  if (restoredExplicitBaseline) {
    const missingIds = [...(restoredTargetVoiceIds ?? new Set<string>())].filter(
      (id) => !currentVoices.has(id) && !authorizedDeletedVoices.has(id),
    );
    if (missingIds.length > 0) {
      issues.push(
        currentVoices.size === 0
          ? `检测到克隆音色库意外清空（缺少 ${missingIds.length} 个音色，无正常删除记录）`
          : `检测到 ${missingIds.length} 个克隆音色意外消失（如 ${missingIds[0]}，无正常删除记录）`,
      );
    }
  } else if (latestMeta.summary.clonedVoiceCount > 0) {
    try {
      const voiceMetaChunk = await bridge.readChunk('voices', latestManifest.voices.meta.key);
      const voiceMetas = JSON.parse(voiceMetaChunk.text) as BackupVoiceMeta[];
      baselineVoices = new Map(voiceMetas.map((vm) => [vm.id, vm.name]));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logDiag('warn', 'backup.missing_check.voice_meta_failed', { detail });
      issues.push(`无法读取历史克隆音色元数据（${detail}），已冻结自动轮转以保护历史备份`);
    }
    if (baselineVoices) {
      const missingVoices = [...baselineVoices.entries()].filter(
        ([id]) => !currentVoices.has(id) && !authorizedDeletedVoices.has(id),
      );
      if (missingVoices.length > 0) {
        if (currentVoices.size === 0) {
          issues.push(
            `检测到克隆音色库意外清空（缺少 ${missingVoices.length} 个音色，无正常删除记录）`,
          );
        } else {
          issues.push(
            `检测到 ${missingVoices.length} 个克隆音色意外消失（如 ${missingVoices[0][1]}，无正常删除记录）`,
          );
        }
      }
    }
  }

  return issues;
}

// ---------------------------------------------------------------------------
// 分片构建与增量落盘（含分片校验自愈与事务性脏标记快照）
// ---------------------------------------------------------------------------

async function uploadBookBundleChunks(
  bridge: NativeBackupBridge,
  bundle: { book: Book; chapters: Chapter[]; characters: CharacterProfile[]; aiHistory?: AiHistoryRecord },
  prevCached?: CachedBookBackupState,
): Promise<CachedBookBackupState> {
  const safeBookDir = toSafePathSegment(bundle.book.id);

  const metaJson = JSON.stringify(bundle.book);
  const metaSha = await sha256Hex(metaJson);
  const metaKey = `${safeBookDir}/meta-${metaSha.slice(0, 16)}`;

  const charsJson = JSON.stringify(bundle.characters);
  const charsSha = await sha256Hex(charsJson);
  const charsKey = `${safeBookDir}/chars-${charsSha.slice(0, 16)}`;

  let histRef: BackupChunkRef | undefined;
  let histJson: string | undefined;
  if (bundle.aiHistory) {
    histJson = JSON.stringify(bundle.aiHistory);
    const histSha = await sha256Hex(histJson);
    histRef = { key: `${safeBookDir}/hist-${histSha.slice(0, 16)}`, sha256: histSha };
  }

  const chapterCandidates: Array<{
    chapter: Chapter;
    key: string;
    sha256: string;
    serialized: string;
  }> = [];
  const nextChapterHashes = new Map<string, { ref: BackupChunkRef; serialized: string }>();

  for (const ch of bundle.chapters) {
    const serialized = JSON.stringify(ch);
    const prev = prevCached?.chapterHashes.get(ch.id);
    if (prev && prev.serialized === serialized) {
      chapterCandidates.push({
        chapter: ch,
        key: prev.ref.key,
        sha256: prev.ref.sha256,
        serialized,
      });
      nextChapterHashes.set(ch.id, prev);
    } else {
      const sha = await sha256Hex(serialized);
      const safeCh = toSafePathSegment(ch.id);
      const key = `${safeBookDir}/ch-${safeCh}-${sha.slice(0, 16)}`;
      const ref: BackupChunkRef = { key, sha256: sha };
      chapterCandidates.push({ chapter: ch, key, sha256: sha, serialized });
      nextChapterHashes.set(ch.id, { ref, serialized });
    }
  }

  const expectedHashes: Record<string, string> = {
    [metaKey]: metaSha,
    [charsKey]: charsSha,
    ...(histRef ? { [histRef.key]: histRef.sha256 } : {}),
  };
  for (const item of chapterCandidates) {
    expectedHashes[item.key] = item.sha256;
  }

  const allKeys = Object.keys(expectedHashes);
  // 传入 expectedHashes：损坏或摘要不符的分片不会命中 existing，迫使重新上传自愈（P1-5）
  // Bound each native lock hold and yield between batches without skipping verification.
  const existing = new Set<string>();
  for (let i = 0; i < allKeys.length; i += 48) {
    const batch = allKeys.slice(i, i + 48);
    const hashes = Object.fromEntries(batch.map(key => [key, expectedHashes[key]]));
    for (const key of await bridge.hasChunks('books', batch, hashes)) existing.add(key);
    if (i + 48 < allKeys.length) await new Promise(resolve => setTimeout(resolve, 0));
  }

  if (!existing.has(metaKey)) {
    await bridge.putChunk({ category: 'books', key: metaKey, text: metaJson, sha256: metaSha });
  }
  if (!existing.has(charsKey)) {
    await bridge.putChunk({ category: 'books', key: charsKey, text: charsJson, sha256: charsSha });
  }
  if (histRef && histJson && !existing.has(histRef.key)) {
    await bridge.putChunk({ category: 'books', key: histRef.key, text: histJson, sha256: histRef.sha256 });
  }
  for (const item of chapterCandidates) {
    if (!existing.has(item.key)) {
      await bridge.putChunk({
        category: 'books',
        key: item.key,
        text: item.serialized,
        sha256: item.sha256,
      });
    }
  }

  const manifestRef: BackupBookManifestRef = {
    bookId: bundle.book.id,
    meta: { key: metaKey, sha256: metaSha },
    characters: { key: charsKey, sha256: charsSha },
    ...(histRef ? { aiHistory: histRef } : {}),
    chapters: chapterCandidates.map((c) => ({ key: c.key, sha256: c.sha256 })),
  };

  return {
    book: bundle.book,
    chapters: bundle.chapters,
    characters: bundle.characters,
    aiHistory: bundle.aiHistory,
    manifestRef,
    chapterHashes: nextChapterHashes,
  };
}

async function uploadVoicesChunks(
  bridge: NativeBackupBridge,
  voices: ClonedVoice[],
): Promise<CachedVoicesBackupState> {
  const metas: BackupVoiceMeta[] = [];
  const audioByKey = new Map<string, { base64Data: string; sha256: string }>();

  for (const v of voices) {
    const split = splitClonedVoiceForBackup(v);
    metas.push(split.meta);
    if (!audioByKey.has(split.audioChunkKey)) {
      const sha = await sha256Hex(split.base64Data);
      audioByKey.set(split.audioChunkKey, { base64Data: split.base64Data, sha256: sha });
    }
  }

  const metaJson = JSON.stringify(metas);
  const metaSha = await sha256Hex(metaJson);
  const metaKey = `meta-${metaSha.slice(0, 16)}`;

  const expectedHashes: Record<string, string> = { [metaKey]: metaSha };
  for (const [key, item] of audioByKey.entries()) {
    expectedHashes[key] = item.sha256;
  }

  const existing = await bridge.hasChunks('voices', Object.keys(expectedHashes), expectedHashes);

  if (!existing.has(metaKey)) {
    await bridge.putChunk({ category: 'voices', key: metaKey, text: metaJson, sha256: metaSha });
  }
  const audioBlobs: BackupChunkRef[] = [];
  for (const [key, item] of audioByKey.entries()) {
    if (!existing.has(key)) {
      await bridge.putChunk({ category: 'voices', key, text: item.base64Data, sha256: item.sha256 });
    }
    audioBlobs.push({ key, sha256: item.sha256 });
  }

  return {
    voices,
    metaRef: { key: metaKey, sha256: metaSha },
    audioBlobs,
  };
}

async function uploadProgressChunk(
  bridge: NativeBackupBridge,
  books: Book[],
): Promise<BackupChunkRef> {
  const entries: ProgressEntry[] = books
    .map((b) => ({
      bookId: b.id,
      lastChapterIndex: b.lastChapterIndex,
      lastLineIndex: b.lastLineIndex,
    }))
    .sort((a, b) => a.bookId.localeCompare(b.bookId));
  const json = JSON.stringify(entries);
  const sha = await sha256Hex(json);
  const key = `prog-${sha.slice(0, 16)}`;
  const existing = await bridge.hasChunks('progress', [key], { [key]: sha });
  if (!existing.has(key)) {
    await bridge.putChunk({ category: 'progress', key, text: json, sha256: sha });
  }
  return { key, sha256: sha };
}

function buildSnapshotFromMap(
  booksMap: Map<string, CachedBookBackupState>,
  voicesState: CachedVoicesBackupState | null,
): BackupDbSnapshot {
  const books: Book[] = [];
  const chapters: Chapter[] = [];
  const characters: CharacterProfile[] = [];
  const aiHistory: AiHistoryRecord[] = [];
  for (const entry of booksMap.values()) {
    books.push(entry.book);
    chapters.push(...entry.chapters);
    characters.push(...entry.characters);
    if (entry.aiHistory) aiHistory.push(entry.aiHistory);
  }
  return {
    books,
    chapters,
    characters,
    clonedVoices: voicesState ? voicesState.voices : [],
    aiHistory,
  };
}

/** 轻量分片更新：仅重算/上传 meta、characters、aiHistory，完全复用既有章节分片与哈希（不重读全书章节） */
async function uploadBookMetaAndCharactersChunks(
  bridge: NativeBackupBridge,
  partial: { book: Book; characters: CharacterProfile[]; aiHistory?: AiHistoryRecord },
  prevCached: CachedBookBackupState,
): Promise<CachedBookBackupState> {
  const safeBookDir = toSafePathSegment(partial.book.id);

  const metaJson = JSON.stringify(partial.book);
  const metaSha = await sha256Hex(metaJson);
  const metaKey = `${safeBookDir}/meta-${metaSha.slice(0, 16)}`;

  const charsJson = JSON.stringify(partial.characters);
  const charsSha = await sha256Hex(charsJson);
  const charsKey = `${safeBookDir}/chars-${charsSha.slice(0, 16)}`;

  let histRef: BackupChunkRef | undefined;
  let histJson: string | undefined;
  if (partial.aiHistory) {
    histJson = JSON.stringify(partial.aiHistory);
    const histSha = await sha256Hex(histJson);
    histRef = { key: `${safeBookDir}/hist-${histSha.slice(0, 16)}`, sha256: histSha };
  }

  const expectedHashes: Record<string, string> = {
    [metaKey]: metaSha,
    [charsKey]: charsSha,
    ...(histRef ? { [histRef.key]: histRef.sha256 } : {}),
  };
  const existing = await bridge.hasChunks('books', Object.keys(expectedHashes), expectedHashes);
  if (!existing.has(metaKey)) {
    await bridge.putChunk({ category: 'books', key: metaKey, text: metaJson, sha256: metaSha });
  }
  if (!existing.has(charsKey)) {
    await bridge.putChunk({ category: 'books', key: charsKey, text: charsJson, sha256: charsSha });
  }
  if (histRef && histJson && !existing.has(histRef.key)) {
    await bridge.putChunk({ category: 'books', key: histRef.key, text: histJson, sha256: histRef.sha256 });
  }

  return {
    book: partial.book,
    chapters: prevCached.chapters,
    characters: partial.characters,
    aiHistory: partial.aiHistory,
    manifestRef: {
      bookId: partial.book.id,
      meta: { key: metaKey, sha256: metaSha },
      characters: { key: charsKey, sha256: charsSha },
      ...(histRef ? { aiHistory: histRef } : {}),
      chapters: prevCached.manifestRef.chapters,
    },
    chapterHashes: prevCached.chapterHashes,
  };
}

/** 轻量单章/多章增量分片更新：仅序列化并上传发生变化的章节，其余数百未变章节直接复用缓存引用 */
async function uploadBookPartialChaptersChunks(
  bridge: NativeBackupBridge,
  partial: { book: Book; chapters: Chapter[]; characters: CharacterProfile[]; aiHistory?: AiHistoryRecord },
  prevCached: CachedBookBackupState,
): Promise<CachedBookBackupState> {
  const safeBookDir = toSafePathSegment(partial.book.id);

  const metaJson = JSON.stringify(partial.book);
  const metaSha = await sha256Hex(metaJson);
  const metaKey = `${safeBookDir}/meta-${metaSha.slice(0, 16)}`;

  const charsJson = JSON.stringify(partial.characters);
  const charsSha = await sha256Hex(charsJson);
  const charsKey = `${safeBookDir}/chars-${charsSha.slice(0, 16)}`;

  let histRef: BackupChunkRef | undefined;
  let histJson: string | undefined;
  if (partial.aiHistory) {
    histJson = JSON.stringify(partial.aiHistory);
    const histSha = await sha256Hex(histJson);
    histRef = { key: `${safeBookDir}/hist-${histSha.slice(0, 16)}`, sha256: histSha };
  }

  const nextChapters = [...prevCached.chapters];
  const nextChapterHashes = new Map(prevCached.chapterHashes);
  const nextChapterRefs = [...prevCached.manifestRef.chapters];
  const changedUploads: Array<{ key: string; sha256: string; serialized: string }> = [];

  for (const ch of partial.chapters) {
    const idx = nextChapters.findIndex((c) => c.id === ch.id);
    if (idx < 0) continue;
    nextChapters[idx] = ch;
    const serialized = JSON.stringify(ch);
    const prev = nextChapterHashes.get(ch.id);
    if (prev && prev.serialized === serialized) {
      nextChapterRefs[idx] = prev.ref;
    } else {
      const sha = await sha256Hex(serialized);
      const safeCh = toSafePathSegment(ch.id);
      const key = `${safeBookDir}/ch-${safeCh}-${sha.slice(0, 16)}`;
      const ref: BackupChunkRef = { key, sha256: sha };
      nextChapterHashes.set(ch.id, { ref, serialized });
      nextChapterRefs[idx] = ref;
      changedUploads.push({ key, sha256: sha, serialized });
    }
  }

  const expectedHashes: Record<string, string> = {
    [metaKey]: metaSha,
    [charsKey]: charsSha,
    ...(histRef ? { [histRef.key]: histRef.sha256 } : {}),
  };
  for (const item of changedUploads) {
    expectedHashes[item.key] = item.sha256;
  }

  const existing = await bridge.hasChunks('books', Object.keys(expectedHashes), expectedHashes);
  if (!existing.has(metaKey)) {
    await bridge.putChunk({ category: 'books', key: metaKey, text: metaJson, sha256: metaSha });
  }
  if (!existing.has(charsKey)) {
    await bridge.putChunk({ category: 'books', key: charsKey, text: charsJson, sha256: charsSha });
  }
  if (histRef && histJson && !existing.has(histRef.key)) {
    await bridge.putChunk({ category: 'books', key: histRef.key, text: histJson, sha256: histRef.sha256 });
  }
  for (const item of changedUploads) {
    if (!existing.has(item.key)) {
      await bridge.putChunk({
        category: 'books',
        key: item.key,
        text: item.serialized,
        sha256: item.sha256,
      });
    }
  }

  return {
    book: partial.book,
    chapters: nextChapters,
    characters: partial.characters,
    aiHistory: partial.aiHistory,
    manifestRef: {
      bookId: partial.book.id,
      meta: { key: metaKey, sha256: metaSha },
      characters: { key: charsKey, sha256: charsSha },
      ...(histRef ? { aiHistory: histRef } : {}),
      chapters: nextChapterRefs,
    },
    chapterHashes: nextChapterHashes,
  };
}

interface CapturedDirtyBatch {
  capturedSeq: number;
  fullRefresh: boolean;
  books: string[];
  bookScopes: Map<string, BookDirtyScope>;
  bookChapterIds: Map<string, string[]>;
  deletedBooks: string[];
  voicesDirty: boolean;
  progressDirty: boolean;
}

function captureDirtyBatch(forceFull: boolean): CapturedDirtyBatch {
  const bookScopes = new Map<string, BookDirtyScope>();
  const bookChapterIds = new Map<string, string[]>();
  for (const id of dirtyBookSeq.keys()) {
    bookScopes.set(id, dirtyBookScope.get(id) ?? 'full');
    const cids = dirtyBookChapterIds.get(id);
    if (cids && cids.size > 0) {
      bookChapterIds.set(id, [...cids]);
    }
  }
  return {
    capturedSeq: mutationSeq,
    fullRefresh: forceFull || !cacheInitialized || dirtyAll,
    books: [...dirtyBookSeq.keys()],
    bookScopes,
    bookChapterIds,
    deletedBooks: [...deletedBookSeq.keys()],
    voicesDirty: dirtyVoicesSeq > 0 || !voicesCache,
    progressDirty: dirtyProgressSeq > 0,
  };
}

function clearCommittedDirtyBatch(batch: CapturedDirtyBatch): void {
  if (batch.fullRefresh) {
    dirtyAll = false;
  }
  for (const id of batch.books) {
    const seq = dirtyBookSeq.get(id);
    if (seq !== undefined && seq <= batch.capturedSeq) {
      dirtyBookSeq.delete(id);
      dirtyBookScope.delete(id);
      dirtyBookChapterIds.delete(id);
    }
  }
  for (const id of batch.deletedBooks) {
    const seq = deletedBookSeq.get(id);
    if (seq !== undefined && seq <= batch.capturedSeq) deletedBookSeq.delete(id);
  }
  if (dirtyVoicesSeq <= batch.capturedSeq) dirtyVoicesSeq = 0;
  if (dirtyProgressSeq <= batch.capturedSeq) dirtyProgressSeq = 0;

  hasPendingDirty =
    dirtyBookSeq.size > 0 ||
    deletedBookSeq.size > 0 ||
    dirtyVoicesSeq > 0 ||
    dirtyProgressSeq > 0;
}

async function buildManifestFromCurrentDb(
  bridge: NativeBackupBridge,
  reason: string,
  batch: CapturedDirtyBatch,
  options: {
    emptyLibraryIntent?: boolean;
    allowPartialRescue?: boolean;
    liveBookIds?: Set<string>;
    liveVoiceIds?: Set<string>;
    preloadedSnapshot?: BackupDbSnapshot;
  } = {},
): Promise<{
  manifest: BackupGenerationManifest;
  snapshot: BackupDbSnapshot;
  nextBookCache: Map<string, CachedBookBackupState>;
  nextVoicesCache: CachedVoicesBackupState;
}> {
  // 在工作副本上构建，提交成功后才替换内存 cache，避免失败留下半更新缓存
  const nextBookCache = new Map<string, CachedBookBackupState>();
  if (!batch.fullRefresh) {
    for (const [k, v] of bookCache.entries()) {
      // 对齐当前 IndexedDB 真实书目集合，防止内存缓存把已从磁盘消失的书籍继续幽灵提交
      if (!options.liveBookIds || options.liveBookIds.has(k)) {
        nextBookCache.set(k, v);
      }
    }
  }
  let nextVoicesCache: CachedVoicesBackupState | null = batch.fullRefresh ? null : voicesCache;

  if (batch.fullRefresh) {
    if (options.preloadedSnapshot) {
      const snap = options.preloadedSnapshot;
      const chaptersByBook = new Map<string, Chapter[]>();
      for (const ch of snap.chapters) {
        const list = chaptersByBook.get(ch.bookId) ?? [];
        list.push(ch);
        chaptersByBook.set(ch.bookId, list);
      }
      const charsByBook = new Map<string, CharacterProfile[]>();
      for (const c of snap.characters) {
        const list = charsByBook.get(c.bookId) ?? [];
        list.push(c);
        charsByBook.set(c.bookId, list);
      }
      const histByBook = new Map(snap.aiHistory.map((h) => [h.bookId, h]));
      for (const b of snap.books) {
        const bundle = {
          book: b,
          chapters: (chaptersByBook.get(b.id) ?? []).sort((x, y) => x.index - y.index),
          characters: (charsByBook.get(b.id) ?? []).sort((x, y) => x.colorIndex - y.colorIndex),
          aiHistory: histByBook.get(b.id),
        };
        nextBookCache.set(b.id, await uploadBookBundleChunks(bridge, bundle, bookCache.get(b.id)));
      }
      nextVoicesCache = await uploadVoicesChunks(bridge, snap.clonedVoices);
    } else {
      const [allBooks, allVoices] = await Promise.all([listBooks(), listClonedVoices()]);
      for (const b of allBooks) {
        const bundle = await readBookBackupBundle(b.id);
        if (bundle) {
          nextBookCache.set(b.id, await uploadBookBundleChunks(bridge, bundle, bookCache.get(b.id)));
        }
      }
      nextVoicesCache = await uploadVoicesChunks(bridge, allVoices);
    }
  } else {
    for (const delId of batch.deletedBooks) {
      nextBookCache.delete(delId);
    }

    // 若当前 IndexedDB 中有尚未入缓存的新书，一并补齐
    const booksToRefresh = new Set<string>(batch.books);
    if (options.liveBookIds) {
      for (const liveId of options.liveBookIds) {
        if (!nextBookCache.has(liveId)) {
          booksToRefresh.add(liveId);
        }
      }
    }

    if (booksToRefresh.size > 0) {
      for (const bookId of booksToRefresh) {
        const prev = nextBookCache.get(bookId);
        const scope = batch.bookScopes.get(bookId) ?? 'full';
        const dirtyChapters = batch.bookChapterIds.get(bookId) ?? [];
        if (prev && scope === 'meta_chars') {
          const partial = await readBookMetaAndCharacters(bookId);
          if (!partial) {
            nextBookCache.delete(bookId);
          } else if (partial.book.chapterCount === prev.chapters.length) {
            nextBookCache.set(bookId, await uploadBookMetaAndCharactersChunks(bridge, partial, prev));
          } else {
            const bundle = await readBookBackupBundle(bookId);
            if (bundle) nextBookCache.set(bookId, await uploadBookBundleChunks(bridge, bundle, prev));
          }
        } else if (
          prev &&
          scope === 'chapters' &&
          dirtyChapters.length > 0 &&
          dirtyChapters.length < prev.chapters.length
        ) {
          const partial = await readBookPartialChapters(bookId, dirtyChapters);
          if (!partial) {
            nextBookCache.delete(bookId);
          } else if (
            partial.book.chapterCount === prev.chapters.length &&
            partial.chapters.length === dirtyChapters.length
          ) {
            nextBookCache.set(bookId, await uploadBookPartialChaptersChunks(bridge, partial, prev));
          } else {
            const bundle = await readBookBackupBundle(bookId);
            if (bundle) nextBookCache.set(bookId, await uploadBookBundleChunks(bridge, bundle, prev));
          }
        } else {
          const bundle = await readBookBackupBundle(bookId);
          if (!bundle) {
            nextBookCache.delete(bookId);
          } else {
            nextBookCache.set(bookId, await uploadBookBundleChunks(bridge, bundle, prev));
          }
        }
      }
    } else if (batch.progressDirty) {
      const freshBooks = await listBooks();
      for (const fresh of freshBooks) {
        const cached = nextBookCache.get(fresh.id);
        if (cached) {
          nextBookCache.set(fresh.id, {
            ...cached,
            book: {
              ...cached.book,
              lastChapterIndex: fresh.lastChapterIndex,
              lastLineIndex: fresh.lastLineIndex,
            },
          });
        } else {
          const bundle = await readBookBackupBundle(fresh.id);
          if (bundle) nextBookCache.set(fresh.id, await uploadBookBundleChunks(bridge, bundle));
        }
      }
    }

    const cachedVoiceIds = nextVoicesCache ? new Set(nextVoicesCache.voices.map((v) => v.id)) : null;
    const voicesOutOfSync =
      Boolean(options.liveVoiceIds && cachedVoiceIds) &&
      (options.liveVoiceIds!.size !== cachedVoiceIds!.size ||
        [...options.liveVoiceIds!].some((id) => !cachedVoiceIds!.has(id)));

    if (batch.voicesDirty || !nextVoicesCache || voicesOutOfSync) {
      const allVoices = await listClonedVoices();
      nextVoicesCache = await uploadVoicesChunks(bridge, allVoices);
    }
  }

  const snapshot = buildSnapshotFromMap(nextBookCache, nextVoicesCache);
  if (!options.allowPartialRescue) {
    const validation = validateBackupDbSnapshot(snapshot);
    if (!validation.valid) {
      throw new Error(`备份前数据结构校验失败：${validation.errors.slice(0, 3).join('；')}`);
    }
  }

  const progressRef = await uploadProgressChunk(bridge, snapshot.books);
  const summary = buildBackupSummary(snapshot);
  const contentDigest = await computeSnapshotContentDigest(snapshot);

  const bookRefs = [...nextBookCache.values()]
    .sort((a, b) => a.book.id.localeCompare(b.book.id))
    .map((entry) => entry.manifestRef);

  const manifest: BackupGenerationManifest = {
    schemaVersion: 1,
    createdAt: Date.now(),
    reason,
    contentDigest,
    emptyLibraryIntent: Boolean(options.emptyLibraryIntent),
    summary,
    books: bookRefs,
    voices: {
      meta: nextVoicesCache.metaRef,
      audioBlobs: nextVoicesCache.audioBlobs,
    },
    progress: progressRef,
  };
  return { manifest, snapshot, nextBookCache, nextVoicesCache };
}

// ---------------------------------------------------------------------------
// 读取、解密与验证世代快照（触碰 IndexedDB 前完成）
// ---------------------------------------------------------------------------

async function loadAndVerifyManifestSnapshot(
  bridge: NativeBackupBridge,
  manifest: BackupGenerationManifest,
  options: { allowPartial?: boolean } = {},
): Promise<BackupDbSnapshot> {
  const books: Book[] = [];
  const chapters: Chapter[] = [];
  const characters: CharacterProfile[] = [];
  const aiHistory: AiHistoryRecord[] = [];

  for (const bRef of manifest.books) {
    const metaChunk = await bridge.readChunk('books', bRef.meta.key);
    if (metaChunk.sha256 !== bRef.meta.sha256) {
      throw new Error(`书籍元数据分片摘要不匹配: ${bRef.bookId}`);
    }
    const book = JSON.parse(metaChunk.text) as Book;
    books.push(book);

    const charsChunk = await bridge.readChunk('books', bRef.characters.key);
    if (charsChunk.sha256 !== bRef.characters.sha256) {
      throw new Error(`书籍角色分片摘要不匹配: ${bRef.bookId}`);
    }
    const bookChars = JSON.parse(charsChunk.text) as CharacterProfile[];
    characters.push(...bookChars);

    if (bRef.aiHistory) {
      const histChunk = await bridge.readChunk('books', bRef.aiHistory.key);
      if (histChunk.sha256 !== bRef.aiHistory.sha256) {
        throw new Error(`书籍 AI 历史分片摘要不匹配: ${bRef.bookId}`);
      }
      aiHistory.push(JSON.parse(histChunk.text) as AiHistoryRecord);
    }

    for (const chRef of bRef.chapters) {
      const chChunk = await bridge.readChunk('books', chRef.key);
      if (chChunk.sha256 !== chRef.sha256) {
        throw new Error(`章节分片摘要不匹配: ${chRef.key}`);
      }
      chapters.push(JSON.parse(chChunk.text) as Chapter);
    }
  }

  if (manifest.progress) {
    const progChunk = await bridge.readChunk('progress', manifest.progress.key);
    if (progChunk.sha256 !== manifest.progress.sha256) {
      throw new Error('阅读进度分片摘要不匹配');
    }
    const progressEntries = JSON.parse(progChunk.text) as ProgressEntry[];
    const byBook = new Map(progressEntries.map((p) => [p.bookId, p]));
    for (let i = 0; i < books.length; i += 1) {
      const p = byBook.get(books[i].id);
      if (p) {
        books[i] = {
          ...books[i],
          lastChapterIndex: p.lastChapterIndex,
          lastLineIndex: p.lastLineIndex,
        };
      }
    }
  }

  const voiceMetaChunk = await bridge.readChunk('voices', manifest.voices.meta.key);
  if (voiceMetaChunk.sha256 !== manifest.voices.meta.sha256) {
    throw new Error('克隆音色元数据分片摘要不匹配');
  }
  const voiceMetas = JSON.parse(voiceMetaChunk.text) as BackupVoiceMeta[];
  const audioRefByKey = new Map(manifest.voices.audioBlobs.map((r) => [r.key, r]));
  const audioDataCache = new Map<string, string>();

  const clonedVoices: ClonedVoice[] = [];
  for (const vm of voiceMetas) {
    let base64Data = audioDataCache.get(vm.audioChunkKey);
    if (base64Data === undefined) {
      const audioRef = audioRefByKey.get(vm.audioChunkKey);
      if (!audioRef) throw new Error(`克隆音色缺少音频分片引用: ${vm.id}`);
      const audioChunk = await bridge.readChunk('voices', audioRef.key);
      if (audioChunk.sha256 !== audioRef.sha256) {
        throw new Error(`克隆音色音频分片摘要不匹配: ${vm.id}`);
      }
      base64Data = audioChunk.text;
      audioDataCache.set(vm.audioChunkKey, base64Data);
    }
    clonedVoices.push({
      id: vm.id,
      name: vm.name,
      gender: vm.gender,
      ageGroup: vm.ageGroup,
      tags: vm.tags,
      ...(vm.styleMode !== undefined ? { styleMode: vm.styleMode } : {}),
      defaultStyle: vm.defaultStyle,
      mimeType: vm.mimeType,
      base64Data,
      durationSec: vm.durationSec,
      sizeBytes: vm.sizeBytes,
      ...(vm.audioDigest !== undefined ? { audioDigest: vm.audioDigest } : {}),
      createdAt: vm.createdAt,
    });
  }

  const snapshot: BackupDbSnapshot = { books, chapters, characters, clonedVoices, aiHistory };
  if (!options.allowPartial) {
    const validation = validateBackupDbSnapshot(snapshot);
    if (!validation.valid) {
      throw new Error(`备份内容结构校验失败：${validation.errors.slice(0, 3).join('；')}`);
    }
  }
  const digest = await computeSnapshotContentDigest(snapshot);
  if (digest !== manifest.contentDigest) {
    throw new Error('备份内容完整性摘要校验失败（contentDigest 不匹配）');
  }
  return snapshot;
}

// ---------------------------------------------------------------------------
// 公共状态刷新、手动/自动备份、校验与精确恢复 API
// ---------------------------------------------------------------------------

export async function refreshBackupStatus(): Promise<BackupStatusView> {
  const bridge = getNativeBackupBridge();
  if (!bridge) {
    const view: BackupStatusView = {
      ...DEFAULT_STATUS,
      available: false,
      autoBackupFrozen,
      freezeReason,
    };
    backupStatusStore.set(view);
    return view;
  }
  try {
    const native = await bridge.getStatus();
    const latest = native.generations[0];
    const prev = backupStatusStore.get();
    const view: BackupStatusView = {
      available: native.available,
      encrypted: native.encrypted,
      keystoreHealthy: native.keystoreHealthy,
      autoBackupFrozen,
      freezeReason,
      lastBackupAt: latest?.createdAt ?? null,
      lastError: native.lastError,
      storageBytes: native.storageBytes,
      freeSpaceBytes: native.freeSpaceBytes,
      generations: native.generations,
      corruptManifestCount: native.corruptManifestCount,
      hasPreRestoreSnapshot: native.hasPreRestoreSnapshot,
      busy: prev.busy,
      lastVerifyReport: prev.lastVerifyReport,
    };
    backupStatusStore.set(view);
    return view;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const next: BackupStatusView = {
      ...backupStatusStore.get(),
      available: true,
      lastError: msg,
    };
    backupStatusStore.set(next);
    return next;
  }
}

/** 立即执行一次加密增量/全量备份（支持跨 WebView 并发冲突自动重试、恢复纪元屏障、失败保留脏标记） */
export async function runEncryptedBackupNow(
  reason = 'manual',
  options: {
    fullRefresh?: boolean;
    allowWhenEmptyIntent?: boolean;
    /** 仅限用户在独立确认流程中显式接受当前健康书库为新基线时传入，普通手动备份禁止绕过冻结 */
    acknowledgeFreezeOverride?: boolean;
  } = {},
): Promise<BackupTriggerResult> {
  return enqueueSerialized(async () => {
    const bridge = getNativeBackupBridge();
    if (!bridge) {
      return { committed: false, skippedReason: 'native_unavailable' };
    }
    const restoreState = await bridge.getRestoreState();
    if (restoreState.restoreInProgress) {
      return { committed: false, skippedReason: 'restore_in_progress' };
    }
    const capturedRestoreEpoch = restoreState.restoreEpoch;

    if (autoBackupFrozen && !options.acknowledgeFreezeOverride) {
      logDiag('warn', 'backup.auto.frozen_skip', { reason });
      return { committed: false, skippedReason: 'auto_backup_frozen' };
    }

    backupStatusStore.set((prev) => ({ ...prev, busy: true }));
    const backupStartMs = nowMs();
    try {
      const canUseFastIntegrity =
        cacheInitialized &&
        !options.fullRefresh &&
        !dirtyAll &&
        !options.acknowledgeFreezeOverride &&
        reason !== 'manual';
      const integrity = canUseFastIntegrity
        ? await inspectDatabaseIntegrityFast()
        : await inspectDatabaseIntegrity();
      if (integrity.status === 'read_error' || integrity.status === 'partial_missing') {
        autoBackupFrozen = true;
        freezeReason = integrity.issues[0] ?? '数据库完整性异常，已冻结自动备份';
        logDiag('warn', 'backup.auto.frozen_integrity', {
          status: integrity.status,
          issue: integrity.issues[0],
        });
        await refreshBackupStatus();
        return { committed: false, skippedReason: 'db_integrity_abnormal' };
      }

      const status = await bridge.getStatus();
      if (!status.keystoreHealthy) {
        throw new Error(status.lastError || 'Android Keystore 密钥不可用，已保留历史备份');
      }

      const isEmpty = integrity.status === 'empty';
      if (isEmpty && !options.allowWhenEmptyIntent) {
        const latest = status.generations[0];
        const hadData = Boolean(
          latest && (latest.summary.bookCount > 0 || latest.summary.clonedVoiceCount > 0),
        );
        if (hadData && !status.emptyLibraryIntent) {
          autoBackupFrozen = true;
          freezeReason = '检测到本地书库异常为空，已冻结自动备份以保护历史版本';
          logDiag('warn', 'backup.auto.frozen_empty_guard', { reason });
          await refreshBackupStatus();
          return { committed: false, skippedReason: 'abnormal_empty_protected' };
        }
      }

      // 检测整书/整音色库意外消失（非正常删除）：冻结轮转，普通手动备份也不允许绕过（P1-1）
      if (!isEmpty && !options.acknowledgeFreezeOverride) {
        const unexpectedMissing = await detectUnexpectedMissingFromLatestBackup(bridge, integrity, status);
        if (unexpectedMissing.length > 0) {
          autoBackupFrozen = true;
          freezeReason = unexpectedMissing[0];
          logDiag('warn', 'backup.auto.frozen_unexpected_missing', {
            reason,
            issue: unexpectedMissing[0],
          });
          await refreshBackupStatus();
          return { committed: false, skippedReason: 'unexpected_missing_protected' };
        }
      }

      // P2-1：以磁盘最高已分配世代号作为并发提交基线，区分「已分配最高世代」与「最新可恢复世代」
      let diskLatestGen = status.latestAllocatedGeneration ?? status.generations[0]?.generation ?? 0;
      let forceFull = Boolean(options.fullRefresh) || diskLatestGen > lastSyncedGeneration;

      const liveBookIds = new Set(integrity.bookIds);
      const liveVoiceIds = new Set(integrity.clonedVoiceIds);
      let committed: BackupGenerationMeta | null = null;
      let latestDigestOnDisk = status.generations[0]?.contentDigest ?? null;
      let latestEmptyIntentOnDisk = status.generations[0]?.emptyLibraryIntent ?? false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const batch = captureDirtyBatch(forceFull);
        const built = await buildManifestFromCurrentDb(bridge, reason, batch, {
          emptyLibraryIntent: isEmpty && Boolean(options.allowWhenEmptyIntent),
          liveBookIds,
          liveVoiceIds,
          ...(attempt === 0 && integrity.snapshot ? { preloadedSnapshot: integrity.snapshot } : {}),
        });
        // 后台批次/应用切后台等自动触发若与磁盘最新世代内容完全一致，免去重复提交与轮转
        const dedupAllowed =
          reason === 'ai_background_batch' ||
          reason === 'ai_background_finish' ||
          reason === 'app_background' ||
          reason === 'concurrent_change';
        if (
          attempt === 0 &&
          dedupAllowed &&
          !options.acknowledgeFreezeOverride &&
          !options.fullRefresh &&
          latestDigestOnDisk &&
          latestDigestOnDisk === built.manifest.contentDigest &&
          latestEmptyIntentOnDisk === built.manifest.emptyLibraryIntent
        ) {
          bookCache.clear();
          for (const [k, v] of built.nextBookCache.entries()) bookCache.set(k, v);
          voicesCache = built.nextVoicesCache;
          cacheInitialized = true;
          lastSyncedGeneration = diskLatestGen;
          clearCommittedDirtyBatch(batch);
          if (!hasPendingBackupMutations()) resetScheduleTracking();
          recordPerfSpan('backup', `${reason}.noop`, nowMs() - backupStartMs);
          return { committed: false, skippedReason: 'no_changes' };
        }
        if (testBeforeCommitHook) {
          const hook = testBeforeCommitHook;
          testBeforeCommitHook = null;
          await hook();
        }
        try {
          // 原生 commitGeneration 在统一锁内校验恢复屏障、恢复纪元、世代号及历史缺失保护（P1-1 + P1-4 + P2-1）
          committed = await bridge.commitGeneration(built.manifest, 2, {
            expectedLatestGeneration: diskLatestGen,
            expectedRestoreEpoch: capturedRestoreEpoch,
            allowMissingOverride: Boolean(options.acknowledgeFreezeOverride),
          });
          // 仅在提交确认成功后才更新内存缓存、解除显式确认冻结并清除本次已处理的脏标记（P2-#8）
          bookCache.clear();
          for (const [k, v] of built.nextBookCache.entries()) bookCache.set(k, v);
          voicesCache = built.nextVoicesCache;
          cacheInitialized = true;
          lastSyncedGeneration = committed.generation;
          if (options.acknowledgeFreezeOverride) {
            autoBackupFrozen = false;
            freezeReason = null;
            recoveryPromptStore.set(null);
          }
          clearCommittedDirtyBatch(batch);
          break;
        } catch (err) {
          if (err instanceof RestoreBarrierError) {
            // P1-4：备份计算期间已完成恢复或恢复进行中，丢弃旧计算结果并刷新缓存基线
            logDiag('warn', 'backup.commit.restore_barrier_discarded', {
              reason,
              capturedRestoreEpoch,
              error: err.message,
            });
            invalidateIncrementalCache();
            const postState = await bridge.getRestoreState().catch(() => ({
              restoreInProgress: false,
              restoreEpoch: capturedRestoreEpoch,
            }));
            localRestoreEpoch = Math.max(localRestoreEpoch, postState.restoreEpoch);
            await refreshBackupStatus();
            return {
              committed: false,
              skippedReason: postState.restoreInProgress ? 'restore_in_progress' : 'restore_epoch_changed',
            };
          }
          if (err instanceof UnexpectedDataLossError) {
            // P1-1：原生防覆盖保护拒绝提交（尤其覆盖后台 AnnotationHost），冻结自动备份并上报可诊断错误
            autoBackupFrozen = true;
            freezeReason = err.message;
            logDiag('warn', 'backup.auto.frozen_native_guard', { reason, error: err.message });
            await bridge.reportBackgroundFailure?.(err.message).catch(() => {});
            await refreshBackupStatus();
            return { committed: false, skippedReason: 'unexpected_missing_protected' };
          }
          if (err instanceof StaleGenerationError && attempt === 0) {
            logDiag('info', 'backup.commit.stale_retry', { reason, diskLatestGen });
            invalidateIncrementalCache();
            const freshStatus = await bridge.getStatus();
            if (freshStatus.restoreInProgress || freshStatus.restoreEpoch !== capturedRestoreEpoch) {
              localRestoreEpoch = Math.max(localRestoreEpoch, freshStatus.restoreEpoch);
              await refreshBackupStatus();
              return {
                committed: false,
                skippedReason: freshStatus.restoreInProgress ? 'restore_in_progress' : 'restore_epoch_changed',
              };
            }
            diskLatestGen =
              freshStatus.latestAllocatedGeneration ??
              freshStatus.generations[0]?.generation ??
              diskLatestGen + 1;
            latestDigestOnDisk = freshStatus.generations[0]?.contentDigest ?? null;
            latestEmptyIntentOnDisk = freshStatus.generations[0]?.emptyLibraryIntent ?? false;
            forceFull = true;
            continue;
          }
          throw err;
        }
      }

      if (!committed) {
        throw new Error('备份提交未完成');
      }

      if (!hasPendingBackupMutations()) {
        resetScheduleTracking();
      } else {
        // 备份执行期间产生了新变更，保持未清除的脏标记并继续安排下一次备份
        scheduleAutoBackup('concurrent_change', 1000, 'high', 5000);
      }

      recordPerfSpan('backup', reason, nowMs() - backupStartMs, {
        gen: committed.generation,
        books: committed.summary.bookCount,
        chapters: committed.summary.chapterCount,
      });
      logDiag('info', 'backup.generation.committed', {
        generation: committed.generation,
        reason,
        books: committed.summary.bookCount,
        chapters: committed.summary.chapterCount,
        voices: committed.summary.clonedVoiceCount,
      });
      await refreshBackupStatus();
      return { committed: true, generation: committed };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logDiag('warn', 'backup.write_failed', { reason, error: msg });
      backupStatusStore.set((prev) => ({ ...prev, lastError: msg }));
      await refreshBackupStatus();
      throw error;
    } finally {
      backupStatusStore.set((prev) => ({ ...prev, busy: false }));
    }
  });
}

/** 用户在独立确认弹窗中显式确认以当前健康书库作为新基线并解除保护冻结（P1-1） */
export async function acknowledgeCurrentStateAndUnfreeze(): Promise<BackupTriggerResult> {
  const integrity = await inspectDatabaseIntegrity();
  if (integrity.status !== 'healthy') {
    throw new Error('当前本地书库仍存在结构异常或为空，无法直接解除冻结，请优先从历史版本恢复');
  }
  return runEncryptedBackupNow('manual_ack_baseline', {
    fullRefresh: true,
    acknowledgeFreezeOverride: true,
  });
}

/** 验证指定世代（默认最新世代）的全部加密清单与分片完整性 */
export async function verifyBackupGeneration(generation?: number): Promise<BackupVerifyReport> {
  const bridge = getNativeBackupBridge();
  if (!bridge) {
    return { generation: generation ?? 0, valid: false, error: '当前环境不支持原生加密备份' };
  }
  backupStatusStore.set((prev) => ({ ...prev, busy: true }));
  try {
    let targetGen = generation;
    if (!targetGen) {
      const listed = await bridge.listGenerations();
      targetGen = listed.generations[0]?.generation;
    }
    if (!targetGen) {
      const emptyReport: BackupVerifyReport = {
        generation: 0,
        valid: false,
        error: '暂无可验证的历史备份版本',
      };
      backupStatusStore.set((prev) => ({ ...prev, lastVerifyReport: emptyReport }));
      return emptyReport;
    }
    const report = await bridge.verifyGeneration(targetGen);
    backupStatusStore.set((prev) => ({ ...prev, lastVerifyReport: report }));
    logDiag(report.valid ? 'info' : 'warn', 'backup.verify.completed', {
      generation: targetGen,
      valid: report.valid,
      verifiedChunks: report.verifiedChunks,
    });
    return report;
  } finally {
    backupStatusStore.set((prev) => ({ ...prev, busy: false }));
  }
}

/**
 * 精确灾难恢复（P1-2 + P1-3 + P2-#10 加固版）：
 * 1. 指定版本恢复：版本不存在或损坏直接失败，绝不静默切换其他版本；自动推荐模式才顺次寻找最新可恢复版本。
 * 2. 触碰 IndexedDB 前完成目标解密、分片校验与完整业务结构核验。
 * 3. 开启原生 + 本地恢复写保护锁并排空主/后台写源。
 * 4. 当前库存在健康数据时，**必须**成功保存并验证独立恢复前快照（含全部分片），失败立即中止不覆盖原库。
 * 5. 分阶段持久化恢复事务（prepared → snapshot_saved → applying → applied → verified → committed）。
 * 6. 单事务精确替换 + 回读摘要核验；失败自动回滚恢复前快照。
 */
export async function restoreFromBackupGeneration(
  preferredGeneration?: number,
  options: RestoreOptions = {},
): Promise<RestoreExecutionResult> {
  return enqueueSerialized(async () => {
    const bridge = getNativeBackupBridge();
    if (!bridge) {
      throw new Error('当前环境不支持原生加密备份恢复');
    }
    resetScheduleTracking();
    backupStatusStore.set((prev) => ({ ...prev, busy: true }));

    let guardAcquired = false;
    let opId: string | null = null;
    let preRestoreSaved = false;

    try {
      const listed = await bridge.listGenerations();
      if (listed.generations.length === 0) {
        throw new Error('没有可用的历史备份版本');
      }

      // 1) 严格区分「指定版本恢复」与「自动推荐恢复」（P2-#10）
      let targetManifest: BackupGenerationManifest | null = null;
      let targetSnapshot: BackupDbSnapshot | null = null;
      let usedFallback = false;

      if (preferredGeneration !== undefined) {
        const matched = listed.generations.find((g) => g.generation === preferredGeneration);
        if (!matched) {
          throw new Error(
            `指定的历史备份版本 v${preferredGeneration} 不存在或已损坏，已中止恢复（未修改本地书库）`,
          );
        }
        try {
          const manifest = await bridge.readGenerationManifest(preferredGeneration);
          const snapshot = await loadAndVerifyManifestSnapshot(bridge, manifest);
          targetManifest = manifest;
          targetSnapshot = snapshot;
        } catch (err) {
          throw new Error(
            `指定的历史备份版本 v${preferredGeneration} 校验失败，已中止恢复（未修改本地书库）：${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      } else {
        const candidateErrors: string[] = [];
        for (let i = 0; i < listed.generations.length; i += 1) {
          const meta = listed.generations[i];
          try {
            const manifest = await bridge.readGenerationManifest(meta.generation);
            const snapshot = await loadAndVerifyManifestSnapshot(bridge, manifest);
            targetManifest = manifest;
            targetSnapshot = snapshot;
            usedFallback = i > 0;
            break;
          } catch (err) {
            candidateErrors.push(`v${meta.generation}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (!targetManifest || !targetSnapshot) {
          throw new Error(`备份校验失败，已中止恢复（未修改本地书库）：${candidateErrors.join(' | ')}`);
        }
      }

      const targetGen = targetManifest.generation ?? preferredGeneration ?? listed.generations[0].generation;
      const targetDigest = targetManifest.contentDigest;
      logDiag('info', 'backup.restore.started', {
        generation: targetGen,
        usedFallback,
        books: targetSnapshot.books.length,
      });

      // 2) 开启恢复写保护：通知原生屏障、暂停所有写入源、阻断新写入并等待在途事务结束
      const nativeState = await bridge.beginRestore();
      localRestoreEpoch = Math.max(localRestoreEpoch + 1, nativeState.restoreEpoch);
      guardAcquired = true;
      await runtimeHooks.pauseWriters();
      setDbWritesBlocked(true);
      await waitForInFlightDbWrites();

      // 3) 检查当前库状态、未解决的历史恢复记录与唯一原库恢复前快照（P1-2 + M0-3）
      const existingOpLog = await bridge.getOperationLog().catch(() => ({
        emptyLibraryIntent: false,
        operations: [] as BackupOperationRecord[],
      }));
      const unresolvedPriorRestores = existingOpLog.operations.filter(
        (op) => op.type === 'restore_generation' && op.status === 'pending',
      );
      let preservedExistingPreRestore: BackupGenerationManifest | null = null;
      if (unresolvedPriorRestores.length > 0) {
        try {
          const existingPre = await bridge.readPreRestoreSnapshot();
          if (existingPre) {
            await loadAndVerifyManifestSnapshot(bridge, existingPre, { allowPartial: true });
            preservedExistingPreRestore = existingPre;
          }
        } catch {
          preservedExistingPreRestore = null;
        }
      }

      const currentIntegrity = await inspectDatabaseIntegrity();
      let previousDigest: string | undefined;
      if (preservedExistingPreRestore) {
        // M0-3：旧恢复操作尚未解决且原库恢复前快照完整存在时，沿用最初原库摘要，绝不覆盖唯一原库快照
        previousDigest =
          unresolvedPriorRestores.find((o) => o.previousDigest)?.previousDigest ??
          preservedExistingPreRestore.contentDigest;
      } else if (currentIntegrity.status === 'healthy' || currentIntegrity.status === 'partial_missing') {
        try {
          const currentSnap = await exportBackupDbSnapshot();
          previousDigest = await computeSnapshotContentDigest(currentSnap);
        } catch {
          previousDigest = undefined;
        }
      }

      // 4) 持久化恢复事务：prepared 阶段（P1-3 + D08-34 记录合法目标书目与音色集合）
      opId = makeOpId('restore');
      await bridge.recordOperation(opId, 'restore_generation', String(targetGen), {
        phase: preservedExistingPreRestore ? 'snapshot_saved' : 'prepared',
        targetGeneration: targetGen,
        targetDigest,
        targetBookIds: targetSnapshot.books.map((b) => b.id),
        targetVoiceIds: targetSnapshot.clonedVoices.map((v) => v.id),
        ...(previousDigest ? { previousDigest } : {}),
      });

      if (preservedExistingPreRestore) {
        preRestoreSaved = true;
        logDiag('info', 'backup.pre_restore.preserved_existing', {
          priorPendingCount: unresolvedPriorRestores.length,
          generation: targetGen,
        });
      } else if (currentIntegrity.status === 'healthy') {
        // 健康且有有效数据：必须成功保存并校验恢复前快照（含全部分片），否则立即中止恢复！
        try {
          const pre = await buildManifestFromCurrentDb(bridge, 'pre-restore', captureDirtyBatch(true));
          await bridge.savePreRestoreSnapshot(pre.manifest);
          // 再次从桥接端回读并完整验证恢复前快照及全部分片
          const savedPre = await bridge.readPreRestoreSnapshot();
          if (!savedPre) throw new Error('恢复前快照写后不可读');
          await loadAndVerifyManifestSnapshot(bridge, savedPre);
          preRestoreSaved = true;
          await bridge.updateOperationStatus(opId, 'pending', undefined, 'snapshot_saved');
        } catch (preErr) {
          const detail = preErr instanceof Error ? preErr.message : String(preErr);
          logDiag('error', 'backup.pre_restore.abort', { detail });
          await bridge.updateOperationStatus(opId, 'aborted', undefined, 'aborted').catch(() => {});
          throw new Error(`无法保存并验证当前书库的恢复前快照，已中止恢复以保护现有数据：${detail}`);
        }
      } else if (currentIntegrity.status === 'partial_missing') {
        // 部分损坏但仍有可读数据：优先抢救保存，失败时除非显式强制灾难覆盖，否则中止提示
        try {
          const pre = await buildManifestFromCurrentDb(bridge, 'pre-restore-rescue', captureDirtyBatch(true), {
            allowPartialRescue: true,
          });
          await bridge.savePreRestoreSnapshot(pre.manifest);
          const savedPre = await bridge.readPreRestoreSnapshot();
          if (!savedPre) throw new Error('抢救快照回读为空');
          await loadAndVerifyManifestSnapshot(bridge, savedPre, { allowPartial: true });
          preRestoreSaved = true;
          await bridge.updateOperationStatus(opId, 'pending', undefined, 'snapshot_saved');
        } catch (rescueErr) {
          const detail = rescueErr instanceof Error ? rescueErr.message : String(rescueErr);
          logDiag('warn', 'backup.pre_restore.rescue_failed', { detail });
          if (!options.forceDisasterOverwrite) {
            await bridge.updateOperationStatus(opId, 'aborted', undefined, 'aborted').catch(() => {});
            throw new Error(
              `当前书库部分损坏且抢救快照保存失败（${detail}），已中止覆盖；请先释放空间或确认后再执行灾难恢复`,
            );
          }
        }
      } else if (currentIntegrity.status === 'read_error') {
        logDiag('warn', 'backup.restore.disaster_mode_unreadable', {
          generation: targetGen,
          error: currentIntegrity.errorMessage,
        });
      }

      // 5) 分阶段写入与核验：applying → applied → verified → committed
      await bridge.updateOperationStatus(opId, 'pending', undefined, 'applying');
      let appliedOk = false;
      try {
        if (testRestoreFailurePhase === 'before_apply') {
          testRestoreFailurePhase = null;
          throw new Error('模拟恢复写库中途失败');
        }
        await restoreExactSnapshot(targetSnapshot);
        appliedOk = true;
        await bridge.updateOperationStatus(opId, 'pending', undefined, 'applied');

        // 测试钩子：模拟「事务已替换 IndexedDB、尚未完成校验提交确认」时进程被强杀（不触发回滚，留待重启对账）
        if (testRestoreFailurePhase === 'after_applied') {
          testRestoreFailurePhase = null;
          throw new Error('SIMULATED_CRASH_AFTER_APPLIED');
        }

        const verifySnap = await exportBackupDbSnapshot();
        const verifyDigest = await computeSnapshotContentDigest(verifySnap);
        if (testRestoreFailurePhase === 'verify_mismatch') {
          testRestoreFailurePhase = null;
          throw new Error('模拟恢复后回读摘要不一致');
        }
        if (verifyDigest !== targetDigest) {
          throw new Error('恢复后回读校验失败：数据库摘要与备份清单不一致');
        }
        await bridge.updateOperationStatus(opId, 'pending', undefined, 'verified');
      } catch (writeErr) {
        if (writeErr instanceof Error && writeErr.message === 'SIMULATED_CRASH_AFTER_APPLIED') {
          // 模拟进程直接被杀：保留 pending(applied) 现场，供 checkStartupRecovery() 真实对账
          throw writeErr;
        }
        logDiag('error', 'backup.restore.write_failed_rollback', {
          generation: targetGen,
          appliedOk,
          error: writeErr instanceof Error ? writeErr.message : String(writeErr),
        });

        let rollbackVerified = false;
        let rollbackErrorDetail: string | null = null;

        if (preRestoreSaved) {
          try {
            const preManifest = await bridge.readPreRestoreSnapshot();
            if (!preManifest) {
              throw new Error('恢复前快照不存在或为空');
            }
            const preSnap = await loadAndVerifyManifestSnapshot(bridge, preManifest, {
              allowPartial: currentIntegrity.status === 'partial_missing',
            });
            await restoreExactSnapshot(preSnap);
            // P1-2：回滚后必须重新读取数据库并校验摘要，只有与 previousDigest 一致才算真正回滚成功
            const rbSnap = await exportBackupDbSnapshot();
            const rbDigest = await computeSnapshotContentDigest(rbSnap);
            if (!previousDigest || rbDigest !== previousDigest) {
              throw new Error('回滚后数据库回读摘要与恢复前原库不一致');
            }
            rollbackVerified = true;
            logDiag('info', 'backup.restore.rollback_ok', { generation: targetGen });
          } catch (rbErr) {
            rollbackErrorDetail = rbErr instanceof Error ? rbErr.message : String(rbErr);
            logDiag('error', 'backup.restore.rollback_failed', {
              generation: targetGen,
              error: rollbackErrorDetail,
            });
          }
        }

        if (preRestoreSaved && rollbackVerified) {
          if (opId) {
            await bridge
              .updateOperationStatus(opId, 'aborted', undefined, 'rolled_back')
              .catch(() => {});
          }
          throw writeErr;
        }

        if (!preRestoreSaved && !appliedOk) {
          // 写库尚未执行且无恢复前快照（例如空库/读错灾难模式写前抛错），安全标为 aborted
          if (opId) {
            await bridge.updateOperationStatus(opId, 'aborted', undefined, 'aborted').catch(() => {});
          }
          throw writeErr;
        }

        // P1-2：回滚失败或写库后无有效回滚：必须保留 pending + rollback_failed、保留恢复前快照、冻结自动备份并明确提示用户
        if (opId) {
          await bridge
            .updateOperationStatus(opId, 'pending', undefined, 'rollback_failed')
            .catch(() => {});
        }
        const combinedMsg = `恢复失败且自动回滚原书库失败（${
          rollbackErrorDetail ?? '无可用恢复前快照'
        }），已保留恢复前快照并冻结自动备份，请重新从历史版本恢复`;
        autoBackupFrozen = true;
        freezeReason = combinedMsg;
        backupStatusStore.set((prev) => ({
          ...prev,
          autoBackupFrozen: true,
          freezeReason: combinedMsg,
          lastError: combinedMsg,
        }));
        if (listed.generations.length > 0) {
          recoveryPromptStore.set({
            anomalyKind: 'partial_missing',
            message: '数据恢复中断且自动回滚失败，请重新选择历史备份恢复。',
            issues: [combinedMsg],
            recommendedGeneration: listed.generations[0],
            availableGenerations: listed.generations,
            dismissed: false,
          });
        }
        runtimeHooks.notify?.(combinedMsg, 'error');
        throw new Error(combinedMsg);
      }

      // 6) 提交确认、结清所有被替代的旧挂起恢复记录并解除冻结、重载前端状态（M0-3）
      await bridge.updateOperationStatus(
        opId,
        'committed',
        targetSnapshot.books.length === 0 && targetSnapshot.clonedVoices.length === 0,
        'committed',
      );
      const failedSuperseded: Array<{ opId: string; error: string }> = [];
      for (const prior of unresolvedPriorRestores) {
        if (prior.opId !== opId) {
          try {
            await bridge.updateOperationStatus(prior.opId, 'aborted', undefined, 'superseded');
          } catch (supersededErr) {
            const errMsg = supersededErr instanceof Error ? supersededErr.message : String(supersededErr);
            failedSuperseded.push({ opId: prior.opId, error: errMsg });
            logDiag('warn', 'backup.restore.superseded_update_failed', {
              opId,
              priorOpId: prior.opId,
              error: errMsg,
            });
          }
        }
      }
      if (failedSuperseded.length > 0) {
        const cleanupFreezeMsg = `数据已恢复，但有 ${failedSuperseded.length} 条旧恢复记录未能结清，已保留原库恢复前快照并冻结自动备份，重启后将重新对账`;
        autoBackupFrozen = true;
        freezeReason = cleanupFreezeMsg;
        recoveryPromptStore.set(null);
        backupStatusStore.set((prev) => ({
          ...prev,
          autoBackupFrozen: true,
          freezeReason: cleanupFreezeMsg,
          lastError: cleanupFreezeMsg,
        }));
        logDiag('warn', 'backup.restore.superseded_cleanup_incomplete', {
          opId,
          failedCount: failedSuperseded.length,
          preRestorePreserved: preRestoreSaved,
        });
        runtimeHooks.notify?.(cleanupFreezeMsg, 'error');
      } else {
        if (preRestoreSaved) {
          try {
            await bridge.clearPreRestoreSnapshot();
          } catch (clearErr) {
            logDiag('warn', 'backup.pre_restore.clear_failed', {
              opId,
              error: clearErr instanceof Error ? clearErr.message : String(clearErr),
            });
          }
        }
        autoBackupFrozen = false;
        freezeReason = null;
        recoveryPromptStore.set(null);
      }
      invalidateIncrementalCache();
      lastSyncedGeneration = targetGen;

      setDbWritesBlocked(false);
      await bridge.endRestore();
      guardAcquired = false;

      await runtimeHooks.reloadState();
      await refreshBackupStatus();

      logDiag('info', 'backup.restore.completed', {
        generation: targetGen,
        books: targetSnapshot.books.length,
        chapters: targetSnapshot.chapters.length,
        voices: targetSnapshot.clonedVoices.length,
        usedFallback,
      });

      return {
        generation: targetGen,
        summary: targetManifest.summary,
        contentDigest: targetDigest,
        usedFallbackGeneration: usedFallback,
      };
    } finally {
      if (guardAcquired) {
        setDbWritesBlocked(false);
        await bridge.endRestore().catch(() => {});
      }
      backupStatusStore.set((prev) => ({ ...prev, busy: false }));
    }
  });
}

// ---------------------------------------------------------------------------
// 启动自检、未完成恢复/删除意图对账与异常分类（P1-3 + P1-4）
// ---------------------------------------------------------------------------

export async function checkStartupRecovery(): Promise<RecoveryPromptState | null> {
  const bridge = getNativeBackupBridge();
  if (!bridge) {
    await refreshBackupStatus();
    return null;
  }

  const integrity: DbIntegrityReport = await inspectDatabaseIntegrity();
  const status = await bridge.getStatus();

  if (!status.keystoreHealthy) {
    autoBackupFrozen = true;
    freezeReason = status.lastError ?? 'Android Keystore 密钥不可用，已保留历史备份';
    await refreshBackupStatus();
    return null;
  }

  lastSyncedGeneration =
    status.latestAllocatedGeneration ?? status.generations[0]?.generation ?? lastSyncedGeneration;

  let reconciledEmptyIntent = status.emptyLibraryIntent;
  const restoreMismatchIssues: string[] = [];

  // 若旧版待处理删除记录缺少 preBookIds/preVoiceIds，回退参考最近有效备份的集合
  let fallbackPreBookIds: string[] | null = null;
  let fallbackPreVoiceIds: string[] | null = null;
  const loadFallbackPreSets = async (): Promise<{ books: string[]; voices: string[] } | null> => {
    if (fallbackPreBookIds && fallbackPreVoiceIds) {
      return { books: fallbackPreBookIds, voices: fallbackPreVoiceIds };
    }
    const latestMeta = status.generations[0];
    if (!latestMeta) return null;
    try {
      const m = await bridge.readGenerationManifest(latestMeta.generation);
      fallbackPreBookIds = m.books.map((b) => b.bookId);
      if (m.summary.clonedVoiceCount > 0) {
        const vmChunk = await bridge.readChunk('voices', m.voices.meta.key);
        const vms = JSON.parse(vmChunk.text) as BackupVoiceMeta[];
        fallbackPreVoiceIds = vms.map((v) => v.id);
      } else {
        fallbackPreVoiceIds = [];
      }
      return { books: fallbackPreBookIds, voices: fallbackPreVoiceIds };
    } catch {
      return null;
    }
  };

  const currentBooksSet = new Set(integrity.bookIds);
  const currentVoicesSet = new Set(integrity.clonedVoiceIds);

  for (const op of status.pendingOperations) {
    if (op.type === 'delete_book') {
      // P1-3：read_error 或 partial_missing 时严禁确认删除成功或设置空库意图
      if (integrity.status === 'read_error' || integrity.status === 'partial_missing') {
        logDiag('warn', 'backup.reconcile.delete_book_deferred', {
          opId: op.opId,
          status: integrity.status,
        });
        continue;
      }
      const fallbackSets = !op.preBookIds || !op.preVoiceIds ? await loadFallbackPreSets() : null;
      const preBooks = op.preBookIds ?? fallbackSets?.books ?? [];
      const preVoices = op.preVoiceIds ?? fallbackSets?.voices ?? [];
      const extraMissingBooks = preBooks.filter((id) => id !== op.targetId && !currentBooksSet.has(id));
      const extraMissingVoices = preVoices.filter((id) => !currentVoicesSet.has(id));

      if (extraMissingBooks.length > 0 || extraMissingVoices.length > 0) {
        // 删除 A 中断后出现除 A 之外的书籍或音色也消失（例如整库损坏）→ 绝不认定正常清空！
        restoreMismatchIssues.push(
          `删除书籍 ${op.targetId} 中断后检测到额外数据意外丢失（缺失书籍：${
            extraMissingBooks.join('、') || '无'
          }；缺失音色：${extraMissingVoices.join('、') || '无'}），已中止确认并保护历史备份`,
        );
        logDiag('warn', 'backup.reconcile.delete_book_extra_loss', {
          opId: op.opId,
          targetId: op.targetId,
          extraMissingBooks: extraMissingBooks.length,
          extraMissingVoices: extraMissingVoices.length,
        });
        continue;
      }

      const stillExists = Boolean(op.targetId && currentBooksSet.has(op.targetId));
      if (!stillExists) {
        const expectedRemainingBooks = preBooks.filter((id) => id !== op.targetId);
        const isLegitimateEmpty =
          integrity.bookCount === 0 &&
          integrity.clonedVoiceCount === 0 &&
          expectedRemainingBooks.length === 0 &&
          preVoices.length === 0;
        if (isLegitimateEmpty) reconciledEmptyIntent = true;
        await bridge.updateOperationStatus(op.opId, 'committed', isLegitimateEmpty ? true : undefined);
      } else {
        await bridge.updateOperationStatus(op.opId, 'aborted');
      }
    } else if (op.type === 'clear_library') {
      if (integrity.status === 'read_error' || integrity.status === 'partial_missing') {
        logDiag('warn', 'backup.reconcile.clear_library_deferred', {
          opId: op.opId,
          status: integrity.status,
        });
        continue;
      }
      if (integrity.bookCount === 0) {
        const isEmpty = integrity.clonedVoiceCount === 0;
        if (isEmpty) reconciledEmptyIntent = true;
        await bridge.updateOperationStatus(op.opId, 'committed', isEmpty ? true : undefined);
      } else {
        await bridge.updateOperationStatus(op.opId, 'aborted');
      }
    } else if (op.type === 'delete_voice') {
      if (integrity.status === 'read_error' || integrity.status === 'partial_missing') {
        logDiag('warn', 'backup.reconcile.delete_voice_deferred', {
          opId: op.opId,
          status: integrity.status,
        });
        continue;
      }
      const fallbackSets = !op.preBookIds || !op.preVoiceIds ? await loadFallbackPreSets() : null;
      const preBooks = op.preBookIds ?? fallbackSets?.books ?? [];
      const preVoices = op.preVoiceIds ?? fallbackSets?.voices ?? [];
      const extraMissingBooks = preBooks.filter((id) => !currentBooksSet.has(id));
      const extraMissingVoices = preVoices.filter((id) => id !== op.targetId && !currentVoicesSet.has(id));

      if (extraMissingBooks.length > 0 || extraMissingVoices.length > 0) {
        restoreMismatchIssues.push(
          `删除克隆音色 ${op.targetId} 中断后检测到额外数据意外丢失，已中止确认并保护历史备份`,
        );
        logDiag('warn', 'backup.reconcile.delete_voice_extra_loss', {
          opId: op.opId,
          targetId: op.targetId,
        });
        continue;
      }

      const stillExists = Boolean(op.targetId && currentVoicesSet.has(op.targetId));
      if (!stillExists) {
        const expectedRemainingVoices = preVoices.filter((id) => id !== op.targetId);
        const isLegitimateEmpty =
          integrity.bookCount === 0 &&
          integrity.clonedVoiceCount === 0 &&
          preBooks.length === 0 &&
          expectedRemainingVoices.length === 0;
        if (isLegitimateEmpty) reconciledEmptyIntent = true;
        await bridge.updateOperationStatus(op.opId, 'committed', isLegitimateEmpty ? true : undefined);
      } else {
        await bridge.updateOperationStatus(op.opId, 'aborted');
      }
    } else if (op.type === 'restore_generation') {
      // P1-2 + P1-3：按实际数据库摘要对账未完成恢复（含 rollback_failed），绝不盲目标为 aborted/rolled_back
      if (integrity.status === 'read_error') {
        restoreMismatchIssues.push('上次恢复中断且当前数据库无法读取，已进入灾难恢复模式');
      } else {
        let actualDigest: string | null = null;
        try {
          actualDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
        } catch {
          actualDigest = null;
        }
        if (actualDigest && op.targetDigest && actualDigest === op.targetDigest) {
          // 数据库已是目标版本：补齐校验与提交确认
          await bridge.updateOperationStatus(op.opId, 'committed', undefined, 'committed');
          await bridge.clearPreRestoreSnapshot().catch(() => {});
          logDiag('info', 'backup.restore.reconciled_committed', {
            opId: op.opId,
            generation: op.targetGeneration,
          });
        } else if (actualDigest && op.previousDigest && actualDigest === op.previousDigest) {
          // 原库经摘要验证完整未变：安全标记回滚完成，允许用户重新发起恢复
          await bridge.updateOperationStatus(op.opId, 'aborted', undefined, 'rolled_back');
          logDiag('info', 'backup.restore.reconciled_original_intact', {
            opId: op.opId,
            generation: op.targetGeneration,
          });
        } else {
          // 既不是目标摘要也不是原库摘要：保留 pending 现场与恢复前快照，冻结轮转并提示用户
          restoreMismatchIssues.push(
            `上次恢复（目标 v${op.targetGeneration ?? op.targetId}，阶段 ${op.phase ?? 'unknown'}）未完成且当前数据库与恢复前后摘要均不一致`,
          );
          logDiag('warn', 'backup.restore.reconciled_mismatch', {
            opId: op.opId,
            phase: op.phase,
          });
        }
      }
    }
  }

  // 检测整书/整音色库意外消失（P1-4）
  const unexpectedMissingIssues = await detectUnexpectedMissingFromLatestBackup(
    bridge,
    integrity,
    status,
  );

  // 收集真正可完整恢复的历史版本
  const verifiableGenerations: BackupGenerationMeta[] = [];
  for (const meta of status.generations) {
    const check = await bridge.verifyGeneration(meta.generation);
    if (check.valid && (meta.summary.bookCount > 0 || meta.summary.clonedVoiceCount > 0)) {
      verifiableGenerations.push(meta);
    }
  }

  const hasValidBackup = verifiableGenerations.length > 0;
  let anomalyKind: RecoveryAnomalyKind | null = null;
  let message = '';
  const allIssues = [...integrity.issues, ...restoreMismatchIssues, ...unexpectedMissingIssues];

  if (integrity.status === 'read_error') {
    anomalyKind = 'read_error';
    message = '本地书库读取异常，发现可用的历史备份。';
  } else if (
    integrity.status === 'partial_missing' ||
    restoreMismatchIssues.length > 0 ||
    unexpectedMissingIssues.length > 0
  ) {
    anomalyKind = 'partial_missing';
    message = '检测到本地书库数据不完整，发现可用的历史备份。';
  } else if (integrity.status === 'empty' && !reconciledEmptyIntent && hasValidBackup) {
    anomalyKind = 'abnormal_empty';
    message = '检测到本地书库数据异常，发现可用的历史备份。';
  }

  if (anomalyKind && hasValidBackup) {
    autoBackupFrozen = true;
    freezeReason = allIssues[0] ?? message;
    const prompt: RecoveryPromptState = {
      anomalyKind,
      message,
      issues: allIssues,
      recommendedGeneration: verifiableGenerations[0],
      availableGenerations: verifiableGenerations,
      dismissed: false,
    };
    recoveryPromptStore.set(prompt);
    logDiag('warn', 'backup.startup.anomaly_detected', {
      anomalyKind,
      recommendedGen: verifiableGenerations[0].generation,
      availableCount: verifiableGenerations.length,
    });
    await refreshBackupStatus();
    return prompt;
  }

  if (anomalyKind && !hasValidBackup) {
    // 即使尚无历史备份，遇到读错/部分损坏仍冻结自动轮转以免覆写现场
    autoBackupFrozen = true;
    freezeReason = allIssues[0] ?? message;
    await refreshBackupStatus();
    return null;
  }

  autoBackupFrozen = false;
  freezeReason = null;
  recoveryPromptStore.set(null);
  await refreshBackupStatus();
  return null;
}

export function dismissRecoveryPrompt(): void {
  recoveryPromptStore.set((prev) => (prev ? { ...prev, dismissed: true } : null));
}

// ---------------------------------------------------------------------------
// 优先级防抖 + maxWait 调度、应用切后台刷新与可恢复删除包装（P2-#7 + P1-4）
// ---------------------------------------------------------------------------

function scheduleAutoBackup(
  reason: string,
  delayMs: number,
  priority: BackupPriority,
  maxWaitMs: number,
): void {
  if (!getNativeBackupBridge()) return;
  if (autoBackupFrozen) {
    logDiag('warn', 'backup.auto.frozen_skip', { reason });
    return;
  }
  const now = Date.now();
  hasPendingDirty = true;

  if (firstPendingAt === null) {
    firstPendingAt = now;
    pendingPriority = priority;
    activeMaxWaitMs = maxWaitMs;
    pendingReason = reason;
  } else {
    // 高优先级可升级当前待办并收紧 maxWait；低优先级绝不得推迟已安排的高优先级备份
    if (priority === 'high') {
      pendingPriority = 'high';
      pendingReason = reason;
      activeMaxWaitMs = Math.min(activeMaxWaitMs, maxWaitMs);
    } else if (pendingPriority === 'high') {
      // 已有高优先级待办在排队：不重置定时器，让它按原计划先执行
      return;
    } else {
      pendingReason = reason;
      activeMaxWaitMs = Math.min(activeMaxWaitMs, maxWaitMs);
    }
  }

  const maxDeadline = firstPendingAt + activeMaxWaitMs;
  const desiredFireAt = Math.min(now + delayMs, maxDeadline);

  // 高优先级待办已有更早触发点时，不得被低优先级向后推迟；同级低优先级允许在 maxWait 上限内合并防抖
  if (scheduledFireAt !== null && pendingPriority === 'high' && priority === 'low') {
    return;
  }

  const waitMs = Math.max(0, desiredFireAt - now);
  clearPendingDebounce();
  scheduledFireAt = now + waitMs;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    scheduledFireAt = null;
    const runReason = pendingReason;
    void runEncryptedBackupNow(runReason).catch(() => {
      // 错误已记入 backupStatusStore 与诊断日志，且脏标记保留供下次重试
    });
  }, waitMs);
}

/** 立即刷新当前待处理的自动备份 */
export async function flushPendingAutoBackup(reason?: string): Promise<BackupTriggerResult> {
  resetScheduleTracking();
  return runEncryptedBackupNow(reason ?? pendingReason);
}

/** 应用进入后台时尝试刷新尚未落盘的变更 */
export async function flushAutoBackupOnBackground(): Promise<BackupTriggerResult> {
  if (!hasPendingBackupMutations()) {
    return { committed: false, skippedReason: 'no_pending_changes' };
  }
  return flushPendingAutoBackup(pendingReason || 'app_background');
}

export function notifyBookImported(bookId: string): void {
  markBookDirty(bookId, 'full');
  deletedBookSeq.delete(bookId);
  if (autoBackupFrozen) return;
  scheduleAutoBackup('import_book', 500, 'high', 2000);
}

export function notifyVoiceChanged(): void {
  mutationSeq += 1;
  dirtyVoicesSeq = mutationSeq;
  scheduleAutoBackup('voice_changed', 500, 'high', 2000);
}

export function notifyBookMetadataOrCharactersChanged(bookId: string): void {
  markBookDirty(bookId, 'full');
  scheduleAutoBackup('character_binding', 2000, 'high', 8000);
}

/** 轻量变更通知：仅书籍元数据/角色音色/配音模式变更，不重读全书章节 */
export function notifyBookMetaOrCharsOnly(bookId: string): void {
  markBookDirty(bookId, 'meta_chars');
  scheduleAutoBackup('character_binding', 2000, 'high', 8000);
}

export function notifyBookChaptersChanged(bookId: string, chapterIds: readonly string[]): void {
  markBookDirty(bookId, chapterIds.length > 0 ? 'chapters' : 'full', chapterIds);
  scheduleAutoBackup('chapter_edit', 2000, 'high', 8000);
}

export function notifyAiChapterAnnotated(bookId: string, chapterId?: string): void {
  markBookDirty(bookId, chapterId ? 'chapters' : 'full', chapterId ? [chapterId] : undefined);
  // 后台 AI 解析 Worker 由 5 章批次/结束刷新统一调度，不每章再触发 3 秒防抖抢锁
  if (backupExecutionContext === 'background_worker') {
    hasPendingDirty = true;
    return;
  }
  scheduleAutoBackup('ai_annotation', 3000, 'high', 12000);
}

export function notifyReadingProgressChanged(): void {
  mutationSeq += 1;
  dirtyProgressSeq = mutationSeq;
  scheduleAutoBackup('reading_progress', 15000, 'low', 60000);
}

/**
 * 可恢复的正常删书协议（P1-4 加固）：
 * 1. 先向原生写入 pending delete_book 意图；若意图记录失败则中止删除，禁止无保护破坏性删库；
 * 2. 执行 IndexedDB 级联删除；
 * 3. 标记 committed（若已删空书库，同步写入 emptyLibraryIntent=true）；
 * 4. 增量更新有效备份世代（允许合法空库提交）。
 */
export async function runTrackedBookDeletion(
  bookId: string,
  deleteFn: () => Promise<void>,
): Promise<void> {
  const bridge = getNativeBackupBridge();
  const opId = makeOpId('delbook');
  if (bridge) {
    try {
      const [booksBefore, voicesBefore] = await Promise.all([listBooks(), listClonedVoices()]);
      await bridge.recordOperation(opId, 'delete_book', bookId, {
        preBookIds: booksBefore.map((b) => b.id),
        preVoiceIds: voicesBefore.map((v) => v.id),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logDiag('error', 'backup.op.record_failed_abort', { type: 'delete_book', detail });
      throw new Error(`无法记录删除意图，为避免误恢复已中止删书：${detail}`);
    }
  }
  try {
    await deleteFn();
  } catch (err) {
    if (bridge) await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
    throw err;
  }

  mutationSeq += 1;
  deletedBookSeq.set(bookId, mutationSeq);
  dirtyBookSeq.delete(bookId);
  const remainingBooks = await listBooks();
  const remainingVoices = await listClonedVoices();
  const isNowEmpty = remainingBooks.length === 0 && remainingVoices.length === 0;
  if (bridge) {
    await bridge
      .updateOperationStatus(opId, 'committed', isNowEmpty ? true : undefined)
      .catch(() => {});
    await runEncryptedBackupNow('delete_book', {
      allowWhenEmptyIntent: isNowEmpty,
    }).catch(() => {});
  }
}

/** 可恢复的正常清空书库协议（意图写入失败则中止） */
export async function runTrackedLibraryClear(clearFn: () => Promise<void>): Promise<void> {
  const bridge = getNativeBackupBridge();
  const opId = makeOpId('clearlib');
  if (bridge) {
    try {
      const [booksBefore, voicesBefore] = await Promise.all([listBooks(), listClonedVoices()]);
      await bridge.recordOperation(opId, 'clear_library', '*', {
        preBookIds: booksBefore.map((b) => b.id),
        preVoiceIds: voicesBefore.map((v) => v.id),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logDiag('error', 'backup.op.record_failed_abort', { type: 'clear_library', detail });
      throw new Error(`无法记录清空书库意图，已中止清空操作：${detail}`);
    }
  }
  try {
    await clearFn();
  } catch (err) {
    if (bridge) await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
    throw err;
  }
  invalidateIncrementalCache();
  const remainingBooks = await listBooks();
  const remainingVoices = await listClonedVoices();
  const isNowEmpty = remainingBooks.length === 0 && remainingVoices.length === 0;
  if (bridge) {
    await bridge.updateOperationStatus(opId, 'committed', isNowEmpty ? true : undefined).catch(() => {});
    await runEncryptedBackupNow('clear_library', {
      fullRefresh: true,
      allowWhenEmptyIntent: isNowEmpty,
    }).catch(() => {});
  }
}

/** 可恢复的正常删除克隆音色协议（意图写入失败则中止） */
export async function runTrackedVoiceDeletion(
  voiceId: string,
  deleteFn: () => Promise<void>,
): Promise<void> {
  const bridge = getNativeBackupBridge();
  const opId = makeOpId('delvoice');
  if (bridge) {
    try {
      const [booksBefore, voicesBefore] = await Promise.all([listBooks(), listClonedVoices()]);
      await bridge.recordOperation(opId, 'delete_voice', voiceId, {
        preBookIds: booksBefore.map((b) => b.id),
        preVoiceIds: voicesBefore.map((v) => v.id),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logDiag('error', 'backup.op.record_failed_abort', { type: 'delete_voice', detail });
      throw new Error(`无法记录删除音色意图，已中止删除操作：${detail}`);
    }
  }
  try {
    await deleteFn();
  } catch (err) {
    if (bridge) await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
    throw err;
  }
  mutationSeq += 1;
  dirtyVoicesSeq = mutationSeq;
  const remainingBooks = await listBooks();
  const remainingVoices = await listClonedVoices();
  const isNowEmpty = remainingBooks.length === 0 && remainingVoices.length === 0;
  if (bridge) {
    await bridge
      .updateOperationStatus(opId, 'committed', isNowEmpty ? true : undefined)
      .catch(() => {});
    await runEncryptedBackupNow('delete_voice', {
      allowWhenEmptyIntent: isNowEmpty,
    }).catch(() => {});
  }
}

/** 仅用于测试：重置管理器全部内存态（含可选保留 lastSyncedGeneration 以模拟双 WebView） */
export function resetBackupManagerForTest(): void {
  resetScheduleTracking();
  backupExecutionContext = 'main';
  bookCache.clear();
  voicesCache = null;
  cacheInitialized = false;
  lastSyncedGeneration = 0;
  mutationSeq = 0;
  dirtyBookSeq.clear();
  dirtyBookScope.clear();
  dirtyBookChapterIds.clear();
  deletedBookSeq.clear();
  dirtyVoicesSeq = 0;
  dirtyProgressSeq = 0;
  dirtyAll = true;
  hasPendingDirty = false;
  pendingReason = 'auto';
  localRestoreEpoch = 0;
  autoBackupFrozen = false;
  freezeReason = null;
  testRestoreFailurePhase = null;
  testBeforeCommitHook = null;
  backupChain = Promise.resolve();
  setDbWritesBlocked(false);
  backupStatusStore.set(DEFAULT_STATUS);
  recoveryPromptStore.set(null);
}

/** 仅用于测试（D08-24）：模拟另一 WebView 写入后本 WebView 仍持有旧缓存世代 */
export function setStaleCacheGenerationForTest(staleGen: number): void {
  lastSyncedGeneration = staleGen;
}
