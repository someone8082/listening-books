/**
 * 本地数据保护与异常恢复管理器（Batch 4.2 核心编排层）。
 *
 * 职责：
 * 1. 增量分片自动备份：按书籍/章节/音频摘要去重分片，防抖合并写入原生加密存储；
 * 2. 可恢复删除意图跟踪：删书/清库/删音色先落原生 pending 意图，成功后 committed，崩溃后启动对账；
 * 3. 启动异常检测与保护冻结：区分正常空书库 vs 异常空库/读错/部分缺失；异常时冻结轮转并弹窗由用户确认；
 * 4. 可验证的精确灾难恢复：先解密校验 → 停写并排空主/后台写源 → 独立保存恢复前快照 → 单事务精确替换 →
 *    恢复后摘要核验 → 失败自动回滚 → 重载前端状态，不触碰设置与 API Key，不自动触发联网请求。
 */

import type { AiHistoryRecord, BackupDbSnapshot } from '../storage/db';
import {
  exportBackupDbSnapshot,
  getBook,
  getClonedVoice,
  inspectDatabaseIntegrity,
  listBooks,
  listClonedVoices,
  readBookBackupBundle,
  restoreExactSnapshot,
  setDbWritesBlocked,
  waitForInFlightDbWrites,
  type DbIntegrityReport,
} from '../storage/db';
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
  type BackupBookManifestRef,
  type BackupChunkRef,
  type BackupGenerationManifest,
  type BackupGenerationMeta,
  type BackupSummary,
  type BackupVerifyReport,
  type NativeBackupBridge,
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
// 内部增量缓存、恢复纪元与防抖调度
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

let localRestoreEpoch = 0;
let autoBackupFrozen = false;
let freezeReason: string | null = null;
let backupChain: Promise<unknown> = Promise.resolve();

// 脏标记与防抖计时器
const dirtyBookIds = new Set<string>();
const deletedBookIds = new Set<string>();
let dirtyVoices = false;
let dirtyProgressOnly = false;
let dirtyAll = true;
let pendingReason = 'auto';
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** 仅用于测试：注入恢复写库失败（D08-04） */
let testRestoreWriteFailureOnce = false;
export function injectRestoreWriteFailureOnceForTest(enable: boolean): void {
  testRestoreWriteFailureOnce = enable;
}

export function getRestoreEpoch(): number {
  return localRestoreEpoch;
}

export function isAutoBackupFrozen(): boolean {
  return autoBackupFrozen;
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
}

function invalidateIncrementalCache(): void {
  bookCache.clear();
  voicesCache = null;
  cacheInitialized = false;
  dirtyAll = true;
}

// ---------------------------------------------------------------------------
// 分片构建与增量落盘
// ---------------------------------------------------------------------------

async function uploadBookBundleChunks(
  bridge: NativeBackupBridge,
  bundle: { book: Book; chapters: Chapter[]; characters: CharacterProfile[]; aiHistory?: AiHistoryRecord },
  prevCached?: CachedBookBackupState,
): Promise<CachedBookBackupState> {
  const safeBookDir = toSafePathSegment(bundle.book.id);

  // 元数据不含易频繁变动的阅读进度字段仍完整保存在 meta（保证单本元数据自包含），
  // 纯进度变更时走轻量 progress/ 分片并同步更新书本进度即可。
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

  const allKeys = [
    metaKey,
    charsKey,
    ...(histRef ? [histRef.key] : []),
    ...chapterCandidates.map((c) => c.key),
  ];
  const existing = await bridge.hasChunks('books', allKeys);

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

  const keysToCheck = [metaKey, ...audioByKey.keys()];
  const existing = await bridge.hasChunks('voices', keysToCheck);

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
  const existing = await bridge.hasChunks('progress', [key]);
  if (!existing.has(key)) {
    await bridge.putChunk({ category: 'progress', key, text: json, sha256: sha });
  }
  return { key, sha256: sha };
}

function buildSnapshotFromCache(): BackupDbSnapshot {
  const books: Book[] = [];
  const chapters: Chapter[] = [];
  const characters: CharacterProfile[] = [];
  const aiHistory: AiHistoryRecord[] = [];
  for (const entry of bookCache.values()) {
    books.push(entry.book);
    chapters.push(...entry.chapters);
    characters.push(...entry.characters);
    if (entry.aiHistory) aiHistory.push(entry.aiHistory);
  }
  return {
    books,
    chapters,
    characters,
    clonedVoices: voicesCache ? voicesCache.voices : [],
    aiHistory,
  };
}

async function buildManifestFromCurrentDb(
  bridge: NativeBackupBridge,
  reason: string,
  options: { fullRefresh?: boolean; emptyLibraryIntent?: boolean } = {},
): Promise<{ manifest: BackupGenerationManifest; snapshot: BackupDbSnapshot }> {
  const needFull = options.fullRefresh || !cacheInitialized || dirtyAll;

  if (needFull) {
    bookCache.clear();
    const [allBooks, allVoices] = await Promise.all([listBooks(), listClonedVoices()]);
    for (const b of allBooks) {
      const bundle = await readBookBackupBundle(b.id);
      if (bundle) {
        const uploaded = await uploadBookBundleChunks(bridge, bundle);
        bookCache.set(b.id, uploaded);
      }
    }
    voicesCache = await uploadVoicesChunks(bridge, allVoices);
    cacheInitialized = true;
    dirtyAll = false;
    dirtyBookIds.clear();
    deletedBookIds.clear();
    dirtyVoices = false;
    dirtyProgressOnly = false;
  } else {
    for (const delId of deletedBookIds) {
      bookCache.delete(delId);
    }
    deletedBookIds.clear();

    if (dirtyBookIds.size > 0) {
      const targets = [...dirtyBookIds];
      dirtyBookIds.clear();
      for (const bookId of targets) {
        const bundle = await readBookBackupBundle(bookId);
        if (!bundle) {
          bookCache.delete(bookId);
        } else {
          const uploaded = await uploadBookBundleChunks(bridge, bundle, bookCache.get(bookId));
          bookCache.set(bookId, uploaded);
        }
      }
    } else if (dirtyProgressOnly) {
      // 仅更新内存缓存中的书本进度字段，不重读所有章节正文
      const freshBooks = await listBooks();
      for (const fresh of freshBooks) {
        const cached = bookCache.get(fresh.id);
        if (cached) {
          cached.book = {
            ...cached.book,
            lastChapterIndex: fresh.lastChapterIndex,
            lastLineIndex: fresh.lastLineIndex,
          };
        } else {
          const bundle = await readBookBackupBundle(fresh.id);
          if (bundle) bookCache.set(fresh.id, await uploadBookBundleChunks(bridge, bundle));
        }
      }
    }
    dirtyProgressOnly = false;

    if (dirtyVoices || !voicesCache) {
      dirtyVoices = false;
      const allVoices = await listClonedVoices();
      voicesCache = await uploadVoicesChunks(bridge, allVoices);
    }
  }

  const snapshot = buildSnapshotFromCache();
  const validation = validateBackupDbSnapshot(snapshot);
  if (!validation.valid) {
    throw new Error(`备份前数据结构校验失败：${validation.errors.slice(0, 3).join('；')}`);
  }

  const progressRef = await uploadProgressChunk(bridge, snapshot.books);
  const summary = buildBackupSummary(snapshot);
  const contentDigest = await computeSnapshotContentDigest(snapshot);

  const bookRefs = [...bookCache.values()]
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
      meta: voicesCache.metaRef,
      audioBlobs: voicesCache.audioBlobs,
    },
    progress: progressRef,
  };
  return { manifest, snapshot };
}

// ---------------------------------------------------------------------------
// 读取、解密与验证世代快照（触碰 IndexedDB 前完成）
// ---------------------------------------------------------------------------

async function loadAndVerifyManifestSnapshot(
  bridge: NativeBackupBridge,
  manifest: BackupGenerationManifest,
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

  // 合并轻量 progress 分片中的最新阅读进度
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

  // 重组克隆音色（元数据 + 去重音频分片）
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
  const validation = validateBackupDbSnapshot(snapshot);
  if (!validation.valid) {
    throw new Error(`备份内容结构校验失败：${validation.errors.slice(0, 3).join('；')}`);
  }
  const digest = await computeSnapshotContentDigest(snapshot);
  if (digest !== manifest.contentDigest) {
    throw new Error('备份内容完整性摘要校验失败（contentDigest 不匹配）');
  }
  return snapshot;
}

// ---------------------------------------------------------------------------
// 公共状态刷新、手动备份、校验、自动触发与恢复 API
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

/** 立即执行一次加密增量/全量备份 */
export async function runEncryptedBackupNow(
  reason = 'manual',
  options: { fullRefresh?: boolean; allowWhenEmptyIntent?: boolean; bypassFreeze?: boolean } = {},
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
    if (autoBackupFrozen && !options.bypassFreeze) {
      logDiag('warn', 'backup.auto.frozen_skip', { reason });
      return { committed: false, skippedReason: 'auto_backup_frozen' };
    }

    backupStatusStore.set((prev) => ({ ...prev, busy: true }));
    try {
      const integrity = await inspectDatabaseIntegrity();
      if (integrity.status === 'read_error' || integrity.status === 'partial_missing') {
        autoBackupFrozen = true;
        freezeReason = integrity.issues[0] ?? '数据库完整性异常，已冻结自动备份';
        logDiag('warn', 'backup.auto.frozen_integrity', { status: integrity.status });
        return { committed: false, skippedReason: 'db_integrity_abnormal' };
      }

      const isEmpty = integrity.status === 'empty';
      if (isEmpty && !options.allowWhenEmptyIntent) {
        const status = await bridge.getStatus();
        const latest = status.generations[0];
        const hadData = Boolean(
          latest && (latest.summary.bookCount > 0 || latest.summary.clonedVoiceCount > 0),
        );
        if (hadData && !status.emptyLibraryIntent) {
          autoBackupFrozen = true;
          freezeReason = '检测到本地书库异常为空，已冻结自动备份以保护历史版本';
          logDiag('warn', 'backup.auto.frozen_empty_guard', { reason });
          return { committed: false, skippedReason: 'abnormal_empty_protected' };
        }
      }

      if (!isEmpty) {
        await bridge.setEmptyLibraryIntent(false);
        if (autoBackupFrozen && options.bypassFreeze) {
          autoBackupFrozen = false;
          freezeReason = null;
        }
      }

      const { manifest } = await buildManifestFromCurrentDb(bridge, reason, {
        fullRefresh: options.fullRefresh,
        emptyLibraryIntent: isEmpty && Boolean(options.allowWhenEmptyIntent),
      });
      const committed = await bridge.commitGeneration(manifest, 2);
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
 * 精确灾难恢复：
 * 1. 先读取、解密、全量校验目标世代（若未指定世代且最新世代损坏，自动回退上一有效世代）；
 * 2. 开启原生 + 本地恢复写保护锁，暂停主/后台 AI、播放、闲时缓存并排空在途写事务；
 * 3. 保存独立恢复前快照（recovery/pre-restore.enc，不挤占正式双版本）；
 * 4. 在单事务内原子替换 5 个受保护表；
 * 5. 恢复后重新读取并核验 contentDigest；失败时自动从 pre-restore 回滚；
 * 6. 重载内存书架与音色状态，不触碰 localStorage 设置与 API Key。
 */
export async function restoreFromBackupGeneration(
  preferredGeneration?: number,
): Promise<RestoreExecutionResult> {
  return enqueueSerialized(async () => {
    const bridge = getNativeBackupBridge();
    if (!bridge) {
      throw new Error('当前环境不支持原生加密备份恢复');
    }
    clearPendingDebounce();
    backupStatusStore.set((prev) => ({ ...prev, busy: true }));

    let guardAcquired = false;
    let opId: string | null = null;
    let preRestoreSaved = false;

    try {
      const listed = await bridge.listGenerations();
      const candidates = preferredGeneration
        ? [
            ...listed.generations.filter((g) => g.generation === preferredGeneration),
            ...listed.generations.filter((g) => g.generation !== preferredGeneration),
          ]
        : listed.generations;

      if (candidates.length === 0) {
        throw new Error('没有可用的历史备份版本');
      }

      // 1) 在触碰 IndexedDB 之前完成解密与完整结构/摘要校验
      let targetManifest: BackupGenerationManifest | null = null;
      let targetSnapshot: BackupDbSnapshot | null = null;
      let usedFallback = false;
      const candidateErrors: string[] = [];

      for (let i = 0; i < candidates.length; i += 1) {
        const meta = candidates[i];
        if (preferredGeneration && i > 0) {
          // 用户明确指定某个世代时，不静默替换成其他世代
          break;
        }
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

      const targetGen = targetManifest.generation ?? candidates[0].generation;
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

      // 3) 保存独立恢复前快照（若当前库可读且非空）
      const currentIntegrity = await inspectDatabaseIntegrity();
      if (currentIntegrity.status === 'healthy' || currentIntegrity.status === 'partial_missing') {
        try {
          const pre = await buildManifestFromCurrentDb(bridge, 'pre-restore', { fullRefresh: true });
          await bridge.savePreRestoreSnapshot(pre.manifest);
          preRestoreSaved = true;
        } catch (preErr) {
          logDiag('warn', 'backup.pre_restore.save_failed', {
            error: preErr instanceof Error ? preErr.message : String(preErr),
          });
        }
      }

      // 4) 记录恢复操作意图
      opId = makeOpId('restore');
      await bridge.recordOperation(opId, 'restore_generation', String(targetGen));

      // 5) 单事务精确替换 + 6) 恢复后核验 + 7) 失败自动回滚
      try {
        if (testRestoreWriteFailureOnce) {
          testRestoreWriteFailureOnce = false;
          throw new Error('模拟恢复写库中途失败');
        }
        await restoreExactSnapshot(targetSnapshot);
        const verifySnap = await exportBackupDbSnapshot();
        const verifyDigest = await computeSnapshotContentDigest(verifySnap);
        if (verifyDigest !== targetManifest.contentDigest) {
          throw new Error('恢复后回读校验失败：数据库摘要与备份清单不一致');
        }
      } catch (writeErr) {
        logDiag('error', 'backup.restore.write_failed_rollback', {
          generation: targetGen,
          error: writeErr instanceof Error ? writeErr.message : String(writeErr),
        });
        if (preRestoreSaved) {
          try {
            const preManifest = await bridge.readPreRestoreSnapshot();
            if (preManifest) {
              const preSnap = await loadAndVerifyManifestSnapshot(bridge, preManifest);
              await restoreExactSnapshot(preSnap);
              logDiag('info', 'backup.restore.rollback_ok', { generation: targetGen });
            }
          } catch (rbErr) {
            logDiag('error', 'backup.restore.rollback_failed', {
              error: rbErr instanceof Error ? rbErr.message : String(rbErr),
            });
          }
        }
        if (opId) {
          await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
        }
        throw writeErr;
      }

      // 8) 标记恢复提交成功，解除冻结并重载应用状态
      await bridge.updateOperationStatus(
        opId,
        'committed',
        targetSnapshot.books.length === 0 && targetSnapshot.clonedVoices.length === 0,
      );
      if (preRestoreSaved) {
        await bridge.clearPreRestoreSnapshot().catch(() => {});
      }
      autoBackupFrozen = false;
      freezeReason = null;
      recoveryPromptStore.set(null);
      invalidateIncrementalCache();

      // 释放写锁后再重载内存书架/音色（不触发新的收费请求）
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
        contentDigest: targetManifest.contentDigest,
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
// 启动自检、待处理删除意图对账与异常分类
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

  // 对账崩溃前遗留的 pending 操作记录
  let reconciledEmptyIntent = status.emptyLibraryIntent;
  for (const op of status.pendingOperations) {
    if (op.type === 'delete_book') {
      const stillExists = op.targetId ? Boolean(await getBook(op.targetId).catch(() => undefined)) : false;
      if (!stillExists) {
        const emptyAfterDelete = integrity.bookCount === 0 && integrity.clonedVoiceCount === 0;
        if (emptyAfterDelete) reconciledEmptyIntent = true;
        await bridge.updateOperationStatus(op.opId, 'committed', emptyAfterDelete ? true : undefined);
      } else {
        await bridge.updateOperationStatus(op.opId, 'aborted');
      }
    } else if (op.type === 'clear_library') {
      if (integrity.bookCount === 0) {
        reconciledEmptyIntent = true;
        await bridge.updateOperationStatus(op.opId, 'committed', true);
      } else {
        await bridge.updateOperationStatus(op.opId, 'aborted');
      }
    } else if (op.type === 'delete_voice') {
      const stillExists = op.targetId
        ? Boolean(await getClonedVoice(op.targetId).catch(() => undefined))
        : false;
      await bridge.updateOperationStatus(op.opId, stillExists ? 'aborted' : 'committed');
    } else if (op.type === 'restore_generation') {
      await bridge.updateOperationStatus(op.opId, 'aborted');
    }
  }

  // 收集可验证的有效历史版本（带真实数据）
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

  if (integrity.status === 'read_error') {
    anomalyKind = 'read_error';
    message = '本地书库读取异常，发现可用的历史备份。';
  } else if (integrity.status === 'partial_missing') {
    anomalyKind = 'partial_missing';
    message = '检测到本地书库数据不完整，发现可用的历史备份。';
  } else if (integrity.status === 'empty' && !reconciledEmptyIntent && hasValidBackup) {
    anomalyKind = 'abnormal_empty';
    message = '检测到本地书库数据异常，发现可用的历史备份。';
  }

  if (anomalyKind && hasValidBackup) {
    autoBackupFrozen = true;
    freezeReason = message;
    const prompt: RecoveryPromptState = {
      anomalyKind,
      message,
      issues: integrity.issues,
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
// 自动备份防抖触发与可恢复删除包装
// ---------------------------------------------------------------------------

function scheduleAutoBackup(reason: string, delayMs: number): void {
  if (!getNativeBackupBridge()) return;
  if (autoBackupFrozen) {
    logDiag('warn', 'backup.auto.frozen_skip', { reason });
    return;
  }
  pendingReason = reason;
  clearPendingDebounce();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runEncryptedBackupNow(pendingReason).catch(() => {
      // 错误已记入 backupStatusStore 与诊断日志，不打断前台交互
    });
  }, delayMs);
}

/** 立即刷新当前待处理的自动备份（用于后台 AI 解析批次结束或测试确定性同步） */
export async function flushPendingAutoBackup(reason?: string): Promise<BackupTriggerResult> {
  clearPendingDebounce();
  return runEncryptedBackupNow(reason ?? pendingReason);
}

export function notifyBookImported(bookId: string): void {
  dirtyBookIds.add(bookId);
  deletedBookIds.delete(bookId);
  if (autoBackupFrozen) {
    // 用户主动新导入书籍时，如果此前因异常空库冻结，先不自动解除，等显式恢复或手动备份
    return;
  }
  scheduleAutoBackup('import_book', 500);
}

export function notifyVoiceChanged(): void {
  dirtyVoices = true;
  scheduleAutoBackup('voice_changed', 500);
}

export function notifyBookMetadataOrCharactersChanged(bookId: string): void {
  dirtyBookIds.add(bookId);
  scheduleAutoBackup('character_binding', 2000);
}

export function notifyAiChapterAnnotated(bookId: string): void {
  dirtyBookIds.add(bookId);
  scheduleAutoBackup('ai_annotation', 3000);
}

export function notifyReadingProgressChanged(): void {
  dirtyProgressOnly = true;
  scheduleAutoBackup('reading_progress', 15000);
}

/**
 * 可恢复的正常删书协议（P1-4）：
 * 1. 先向原生写入 pending delete_book 意图；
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
      await bridge.recordOperation(opId, 'delete_book', bookId);
    } catch (err) {
      logDiag('warn', 'backup.op.record_failed', {
        type: 'delete_book',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  try {
    await deleteFn();
  } catch (err) {
    if (bridge) await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
    throw err;
  }

  deletedBookIds.add(bookId);
  dirtyBookIds.delete(bookId);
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

/** 可恢复的正常清空书库协议 */
export async function runTrackedLibraryClear(clearFn: () => Promise<void>): Promise<void> {
  const bridge = getNativeBackupBridge();
  const opId = makeOpId('clearlib');
  if (bridge) {
    await bridge.recordOperation(opId, 'clear_library', '*').catch(() => {});
  }
  try {
    await clearFn();
  } catch (err) {
    if (bridge) await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
    throw err;
  }
  invalidateIncrementalCache();
  if (bridge) {
    await bridge.updateOperationStatus(opId, 'committed', true).catch(() => {});
    await runEncryptedBackupNow('clear_library', {
      fullRefresh: true,
      allowWhenEmptyIntent: true,
      bypassFreeze: true,
    }).catch(() => {});
  }
}

/** 可恢复的正常删除克隆音色协议 */
export async function runTrackedVoiceDeletion(
  voiceId: string,
  deleteFn: () => Promise<void>,
): Promise<void> {
  const bridge = getNativeBackupBridge();
  const opId = makeOpId('delvoice');
  if (bridge) {
    await bridge.recordOperation(opId, 'delete_voice', voiceId).catch(() => {});
  }
  try {
    await deleteFn();
  } catch (err) {
    if (bridge) await bridge.updateOperationStatus(opId, 'aborted').catch(() => {});
    throw err;
  }
  dirtyVoices = true;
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

/** 仅用于测试：重置管理器全部内存态 */
export function resetBackupManagerForTest(): void {
  clearPendingDebounce();
  bookCache.clear();
  voicesCache = null;
  cacheInitialized = false;
  dirtyBookIds.clear();
  deletedBookIds.clear();
  dirtyVoices = false;
  dirtyProgressOnly = false;
  dirtyAll = true;
  pendingReason = 'auto';
  localRestoreEpoch = 0;
  autoBackupFrozen = false;
  freezeReason = null;
  testRestoreWriteFailureOnce = false;
  backupChain = Promise.resolve();
  setDbWritesBlocked(false);
  backupStatusStore.set(DEFAULT_STATUS);
  recoveryPromptStore.set(null);
}
