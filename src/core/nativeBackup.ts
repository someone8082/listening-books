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
  | 'aborted';

export interface BackupOperationExtra {
  phase?: RestorePhase;
  targetGeneration?: number;
  targetDigest?: string;
  previousDigest?: string;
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
  corruptManifestCount: number;
  rescanned?: boolean;
  hasPreRestoreSnapshot: boolean;
  emptyLibraryIntent: boolean;
  pendingOperations: BackupOperationRecord[];
  restoreInProgress: boolean;
  restoreEpoch: number;
}

/** 并发世代冲突（另一 WebView 已提交更新世代，需重新读取最新 IndexedDB 后重试） */
export class StaleGenerationError extends Error {
  readonly code = 'STALE_GENERATION';
  constructor(message = '检测到并发新备份世代，需刷新后重试') {
    super(message);
    this.name = 'StaleGenerationError';
  }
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
    expectedLatestGeneration?: number,
  ): Promise<BackupGenerationMeta>;
  listGenerations(): Promise<{
    generations: BackupGenerationMeta[];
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
  }): Promise<BackupGenerationMeta>;
  listGenerations(): Promise<{
    generations: BackupGenerationMeta[];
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
}

export interface AnnotationHostBackupSurface {
  isRestoreInProgress?: () => boolean;
  getRestoreEpoch?: () => number;
  backupGetStatus?: () => string;
  backupHasChunks?: (category: string, keysJson: string, expectedHashesJson: string) => string;
  backupPutChunk?: (category: string, key: string, text: string, expectedSha256: string) => string;
  backupCommitGeneration?: (
    manifestJson: string,
    retainCount: number,
    expectedLatestGeneration: number,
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
  if (host && typeof host.backupCommitGeneration === 'function') {
    return host;
  }
  return null;
}

function createAndroidCapacitorBridge(): NativeBackupBridge {
  // 包裹在普通对象中，绝不直接返回 Capacitor Proxy（避免 Promise thenable 陷阱）
  const holder = {
    plugin: registerPlugin<CapacitorNativeBackupPlugin>('NativeBackup'),
  };
  return {
    getStatus: () => holder.plugin.getStatus(),
    putChunk: (options) => holder.plugin.putChunk(options),
    hasChunks: async (category, keys, expectedHashes) => {
      if (keys.length === 0) return new Set();
      const res = await holder.plugin.hasChunks({ category, keys, expectedHashes });
      return new Set(Array.isArray(res?.existingKeys) ? res.existingKeys : []);
    },
    readChunk: async (category, key) => {
      const res = await holder.plugin.readChunk({ category, key, encoding: 'utf8' });
      return { text: res.text ?? '', sha256: res.sha256, sizeBytes: res.sizeBytes };
    },
    commitGeneration: async (manifest, retainCount = 2, expectedLatestGeneration) => {
      try {
        return await holder.plugin.commitGeneration({
          manifest,
          retainCount,
          ...(expectedLatestGeneration !== undefined ? { expectedLatestGeneration } : {}),
        });
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'STALE_GENERATION') {
          throw new StaleGenerationError(err instanceof Error ? err.message : undefined);
        }
        throw err;
      }
    },
    listGenerations: () => holder.plugin.listGenerations(),
    readGenerationManifest: (generation) => holder.plugin.readGenerationManifest({ generation }),
    verifyGeneration: (generation) => holder.plugin.verifyGeneration({ generation }),
    savePreRestoreSnapshot: async (manifest) => {
      await holder.plugin.savePreRestoreSnapshot({ manifest });
    },
    readPreRestoreSnapshot: async () => {
      const res = await holder.plugin.readPreRestoreSnapshot();
      return res?.manifest ?? null;
    },
    clearPreRestoreSnapshot: () => holder.plugin.clearPreRestoreSnapshot(),
    recordOperation: (opId, type, targetId, extra) =>
      holder.plugin.recordOperation({ opId, type, targetId, ...(extra ? { extra } : {}) }),
    updateOperationStatus: (opId, status, emptyLibraryIntent, phase) =>
      holder.plugin.updateOperationStatus({
        opId,
        status,
        ...(emptyLibraryIntent !== undefined ? { emptyLibraryIntent } : {}),
        ...(phase !== undefined ? { phase } : {}),
      }),
    setEmptyLibraryIntent: (emptyLibraryIntent) =>
      holder.plugin.setEmptyLibraryIntent({ emptyLibraryIntent }),
    getOperationLog: () => holder.plugin.getOperationLog(),
    reportBackgroundFailure: (detail) => holder.plugin.reportBackgroundFailure({ detail }),
    beginRestore: () => holder.plugin.beginRestore(),
    endRestore: () => holder.plugin.endRestore(),
    getRestoreState: () => holder.plugin.getRestoreState(),
    getDiagnostics: () => holder.plugin.getDiagnostics(),
  };
}

/** 后台 AI 解析 WebView 专用适配器（显式导出供 D08-15 真实桥接契约测试） */
export function createAnnotationHostBridge(host: AnnotationHostBackupSurface): NativeBackupBridge {
  const unsupported = (): Promise<never> =>
    Promise.reject(new Error('后台解析 WebView 仅支持增量备份写入、空库意图同步与恢复状态查询'));
  return {
    getStatus: async () =>
      JSON.parse(host.backupGetStatus?.() ?? '{"available":false}') as NativeBackupStatus,
    putChunk: async ({ category, key, text, sha256 }) => {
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
    commitGeneration: async (manifest, retainCount = 2, expectedLatestGeneration) => {
      const res = JSON.parse(
        host.backupCommitGeneration?.(
          JSON.stringify(manifest),
          retainCount,
          expectedLatestGeneration !== undefined ? expectedLatestGeneration : -1,
        ) ?? '{}',
      ) as { ok?: boolean; code?: string; generation?: BackupGenerationMeta; error?: string };
      if (!res.ok || !res.generation) {
        if (res.code === 'STALE_GENERATION') {
          throw new StaleGenerationError(res.error || '后台备份检测到并发新世代');
        }
        throw new Error(res.error || '后台备份提交世代失败');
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
      const res = JSON.parse(host.backupSetEmptyLibraryIntent?.(emptyLibraryIntent) ?? '{"ok":true}') as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok) throw new Error(res.error || '后台更新空库意图失败');
    },
    getOperationLog: unsupported,
    reportBackgroundFailure: async (detail) => {
      host.backupReportFailure?.(detail);
    },
    beginRestore: unsupported,
    endRestore: unsupported,
    getRestoreState: async () => ({
      restoreInProgress: Boolean(host.isRestoreInProgress?.()),
      restoreEpoch: Number(host.getRestoreEpoch?.() ?? 0),
    }),
    getDiagnostics: async () => ({ events: [] }),
  };
}

export function getNativeBackupBridge(): NativeBackupBridge | null {
  if (testBridgeOverride) return testBridgeOverride;
  if (isAndroidNativeBackupPresent()) {
    if (!cachedAndroidBridge) cachedAndroidBridge = createAndroidCapacitorBridge();
    return cachedAndroidBridge;
  }
  const host = getAnnotationHostBackupSurface();
  if (host) return createAnnotationHostBridge(host);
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
  failNextRecordOperation: boolean;
  failNextPutChunk: boolean;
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
    failNextRecordOperation: false,
    failNextPutChunk: false,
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

    async commitGeneration(manifestInput, retainCount = 2, expectedLatestGeneration) {
      if (faults.diskFull) {
        lastError = '本地剩余存储空间不足，已保留原有有效备份';
        throw new Error(lastError);
      }
      const keep = Math.max(2, retainCount);
      await getAesKey();
      if (expectedLatestGeneration !== undefined && maxGen > expectedLatestGeneration) {
        throw new StaleGenerationError(
          `检测到并发新备份世代（期望基线 v${expectedLatestGeneration}，当前最新 v${maxGen}）`,
        );
      }
      const nextGen = maxGen + 1;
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
      if (hasData) opLog.emptyLibraryIntent = false;
      else if (manifest.emptyLibraryIntent) opLog.emptyLibraryIntent = true;

      // 仅按「完整可恢复版本」计数，确保至少保留 keep (>=2) 个真正可恢复版本
      const scanned = await scanManifests();
      if (scanned.recoverable.length > keep) {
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
      indexCipher = await encrypt(JSON.stringify({ generations: after.recoverable.map(toMeta) }));
      lastError = null;
      diagEvents.push({ at: Date.now(), event: 'backup.generation_committed', detail: `gen=${nextGen}` });
      return toMeta(manifest);
    },

    async listGenerations() {
      await getAesKey();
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
            return { generations: parsed.generations, corruptManifestCount: 0, rescanned: false };
          }
        } catch (err) {
          if (faults.keystoreUnavailable) throw err;
        }
      }
      const scanned = await scanManifests();
      const metas = scanned.recoverable.map(toMeta);
      if (metas.length > 0) {
        indexCipher = await encrypt(JSON.stringify({ generations: metas }));
      }
      return { generations: metas, corruptManifestCount: scanned.corruptCount, rescanned: true };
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
