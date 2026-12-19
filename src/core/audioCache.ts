/**
 * 句级音频缓存（IndexedDB `audioCache`）
 *
 * 缓存键 = engine | voiceKey | style | text 的 64 位 FNV-1a。
 * 命中即零 API 消耗；按书可统计与清理。
 */

import type { AudioCacheEntry, AudioMimeType } from '../types/models';
import { openDb } from '../storage/db';
import { bumpTelemetry, logDiag } from './diagnostics';
import {
  clearNativeBookAudioCache,
  deleteNativeCachedAudio,
  getNativeAudioCacheStats,
  hasNativeCachedAudioBatch,
  readNativeCachedAudioEntry,
} from './nativeIdleCache';
import { detectSupportedAudioMime } from './voiceRecorder';

/** 64 位 FNV-1a（BigInt），输出 16 位十六进制；纯同步，无需 WebCrypto */
export function hashKey(input: string): string {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK = 0xffffffffffffffffn;

  let hash = FNV_OFFSET;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * FNV_PRIME) & MASK;
  }
  return hash.toString(16).padStart(16, '0');
}

export interface CacheKeyParts {
  engine: string;
  /** 克隆音色 id / 预设音色名 / voicedesign 文案 / system */
  voiceKey: string;
  /** 演出场景或单句指导语，参与键计算避免串音 */
  style: string;
  text: string;
}

export function buildCacheKey(parts: CacheKeyParts): string {
  return hashKey(
    [parts.engine, parts.voiceKey, parts.style.trim(), parts.text.trim()].join('|'),
  );
}

function wrapRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('音频缓存读写失败'));
  });
}

export type CachedAudioSource = 'indexeddb' | 'native';
export interface CachedAudioHit {
  entry: AudioCacheEntry;
  source: CachedAudioSource;
}

export type CachedAudioPresence = 'cached-indexeddb' | 'cached-native' | 'missing';

const audioCacheListeners = new Set<() => void>();

export function subscribeAudioCacheChanged(listener: () => void): () => void {
  audioCacheListeners.add(listener);
  return () => {
    audioCacheListeners.delete(listener);
  };
}

export function notifyAudioCacheChanged(): void {
  for (const listener of audioCacheListeners) listener();
}

/** 只读缓存元数据（不读取 Blob 内容），供整章缓存徽章批量查询。 */
export async function indexedAudioKeys(): Promise<Set<string>> {
  const db = await openDb();
  const keys = await wrapRequest(db.transaction('audioCache').objectStore('audioCache').getAllKeys());
  return new Set(keys.filter((key): key is string => typeof key === 'string'));
}

export async function getCachedAudioPresenceBatch(
  keys: readonly string[],
): Promise<Record<string, CachedAudioPresence>> {
  const result: Record<string, CachedAudioPresence> = {};
  if (keys.length === 0) return result;
  const idbSet = await indexedAudioKeys();
  const native = await hasNativeCachedAudioBatch([...keys]);
  for (const key of keys) {
    result[key] = idbSet.has(key)
      ? 'cached-indexeddb'
      : native.has(key)
        ? 'cached-native'
        : 'missing';
  }
  return result;
}

/** 轻量音频格式校验：拒绝空数据、纯垃圾、截断 WAV 以及声明 MIME 与魔数不符的记录。 */
export function isValidAudioBytes(bytes: Uint8Array, mimeType?: string): boolean {
  if (!bytes || bytes.length < 2) return false;
  const detected = detectSupportedAudioMime(bytes);
  if (!detected) return false;
  if (mimeType && mimeType !== detected) return false;
  if (detected === 'audio/wav') {
    if (bytes.length < 44) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(4, true) + 8 > bytes.length) return false;
    let off = 12;
    let fmt = false;
    let data = false;
    while (off + 8 <= bytes.length) {
      const id = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
      const size = view.getUint32(off + 4, true);
      if (id === 'fmt ') fmt = true;
      if (id === 'data') {
        if (off + 8 + size > bytes.length) return false;
        data = true;
        break;
      }
      const next = off + 8 + size + (size % 2);
      if (next <= off) break;
      off = next;
    }
    return fmt && data;
  }
  return true;
}

export async function isValidAudioBlob(blob: Blob | null | undefined, mimeType?: string): Promise<boolean> {
  try {
    if (!blob || blob.size < 2) return false;
    return isValidAudioBytes(new Uint8Array(await blob.arrayBuffer()), mimeType);
  } catch {
    return false;
  }
}

async function readIndexedDbAudio(key: string): Promise<AudioCacheEntry | undefined> {
  const db = await openDb();
  const entry = await wrapRequest<AudioCacheEntry | undefined>(
    db.transaction('audioCache').objectStore('audioCache').get(key) as IDBRequest<
      AudioCacheEntry | undefined
    >,
  );
  return entry ?? undefined;
}

/** 返回命中音频及来源（indexeddb/native）；对内容做轻量格式校验，坏记录不会遮蔽另一来源。 */
export async function getCachedAudioWithSource(key: string): Promise<CachedAudioHit | undefined> {
  const short = key.slice(0, 8);
  logDiag('info', 'player.cache.lookup', { cacheKey: short });
  try {
    const idb = await readIndexedDbAudio(key);
    if (idb) {
      if (await isValidAudioBlob(idb.blob, idb.mimeType)) {
        bumpTelemetry('idbCacheHits');
        logDiag('info', 'player.cache.hit', {
          source: 'indexeddb',
          cacheKey: short,
          bytes: idb.sizeBytes,
          mimeType: idb.mimeType,
        });
        return { entry: idb, source: 'indexeddb' };
      }
      logDiag('warn', 'player.cache.read_failed', {
        source: 'indexeddb',
        cacheKey: short,
        bytes: idb.sizeBytes,
        mimeType: idb.mimeType,
        errorKind: 'invalid_audio_blob',
      });
    }
  } catch (error) {
    logDiag('warn', 'player.cache.read_failed', {
      source: 'indexeddb',
      cacheKey: short,
      errorKind: error instanceof Error ? error.name : 'read_error',
    });
  }
  try {
    const native = await readNativeCachedAudioEntry(key);
    if (native) {
      if (await isValidAudioBlob(native.blob, native.mimeType)) {
        bumpTelemetry('nativeCacheHits');
        logDiag('info', 'player.cache.hit', {
          source: 'native',
          cacheKey: short,
          bytes: native.sizeBytes,
          mimeType: native.mimeType,
        });
        return { entry: native, source: 'native' };
      }
      logDiag('warn', 'player.cache.read_failed', {
        source: 'native',
        cacheKey: short,
        bytes: native.sizeBytes,
        mimeType: native.mimeType,
        errorKind: 'invalid_audio_blob',
      });
    }
  } catch (error) {
    logDiag('warn', 'player.cache.read_failed', {
      source: 'native',
      cacheKey: short,
      errorKind: error instanceof Error ? error.name : 'read_error',
    });
  }
  bumpTelemetry('cacheMisses');
  logDiag('info', 'player.cache.miss', { cacheKey: short });
  return undefined;
}

export async function getCachedAudio(key: string): Promise<AudioCacheEntry | undefined> {
  return (await getCachedAudioWithSource(key))?.entry;
}

/** 解码失败时，从另一个缓存来源再取一份有效音频（不跨来源删）。 */
export async function getAlternateCachedAudioSource(
  key: string,
  failedSource: CachedAudioSource,
): Promise<CachedAudioHit | undefined> {
  if (failedSource === 'indexeddb') {
    const native = await readNativeCachedAudioEntry(key);
    if (native && (await isValidAudioBlob(native.blob, native.mimeType))) {
      return { entry: native, source: 'native' };
    }
    return undefined;
  }
  try {
    const idb = await readIndexedDbAudio(key);
    if (idb && (await isValidAudioBlob(idb.blob, idb.mimeType))) {
      return { entry: idb, source: 'indexeddb' };
    }
  } catch {
    // ignore
  }
  return undefined;
}

/** 只清 IndexedDB 单侧坏记录（不能触发 deleteCachedAudio 把有效原生副本一并删掉）。 */
export async function deleteIndexedDbCachedAudioOnly(key: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('audioCache', 'readwrite');
  tx.objectStore('audioCache').delete(key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('删除音频缓存失败'));
  });
  notifyAudioCacheChanged();
}

export interface PutCachedAudioParams {
  key: string;
  bookId: string;
  bytes: Uint8Array;
  mimeType: AudioMimeType;
}

async function writeCachedAudio(
  params: PutCachedAudioParams,
  shouldWrite?: () => boolean,
  signal?: AbortSignal,
): Promise<AudioCacheEntry | undefined> {
  const db = await openDb();
  // openDb yields; recheck after it resolves and immediately before creating the IDB transaction
  // so stale normal synthesis cannot queue a write behind a newer forced replacement.
  if (signal?.aborted || (shouldWrite && !shouldWrite())) return undefined;
  const copy = new Uint8Array(params.bytes.byteLength);
  copy.set(params.bytes);
  const blob = new Blob([copy.buffer], { type: params.mimeType });
  const entry: AudioCacheEntry = {
    key: params.key,
    bookId: params.bookId,
    mimeType: params.mimeType,
    blob,
    sizeBytes: params.bytes.byteLength,
    createdAt: Date.now(),
  };
  const tx = db.transaction('audioCache', 'readwrite');
  const abortTransaction = (): void => {
    try {
      tx.abort();
    } catch {
      // Transaction may have already completed; completion is the commit point.
    }
  };
  if (signal) {
    if (signal.aborted) {
      abortTransaction();
      return undefined;
    }
    signal.addEventListener('abort', abortTransaction, { once: true });
  }
  tx.objectStore('audioCache').put(entry);
  try {
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('写入音频缓存失败'));
      tx.onabort = () => reject(tx.error ?? new Error('音频缓存写入已取消'));
    });
  } finally {
    signal?.removeEventListener('abort', abortTransaction);
  }
  notifyAudioCacheChanged();
  return entry;
}

export async function putCachedAudio(params: PutCachedAudioParams): Promise<AudioCacheEntry> {
  const entry = await writeCachedAudio(params);
  if (!entry) throw new Error('音频缓存写入未执行');
  return entry;
}

/** 条件写缓存：若异步等待期间 cache key 已被强制更新，则不写入旧结果。 */
export async function putCachedAudioIfCurrent(
  params: PutCachedAudioParams,
  shouldWrite: () => boolean,
  signal?: AbortSignal,
): Promise<AudioCacheEntry | undefined> {
  return writeCachedAudio(params, shouldWrite, signal);
}

export async function deleteCachedAudio(key: string): Promise<void> {
  await deleteIndexedDbCachedAudioOnly(key);
  await deleteNativeCachedAudio(key);
}

export interface CacheBookStat {
  count: number;
  sizeBytes: number;
}

export async function getBookCacheStat(bookId: string): Promise<CacheBookStat> {
  const db = await openDb();
  const index = db.transaction('audioCache').objectStore('audioCache').index('by_bookId');
  const entries = await wrapRequest(index.getAll(bookId) as IDBRequest<AudioCacheEntry[]>);
  const nativeStats = await getNativeAudioCacheStats(bookId);
  return {
    count: entries.length + nativeStats.count,
    sizeBytes: entries.reduce((sum, entry) => sum + (entry.sizeBytes || 0), 0) + nativeStats.sizeBytes,
  };
}

export async function clearBookAudioCache(bookId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('audioCache', 'readwrite');
  const index = tx.objectStore('audioCache').index('by_bookId');
  await new Promise<void>((resolve, reject) => {
    const request = index.openKeyCursor(bookId);
    request.onerror = () => reject(request.error ?? new Error('清理缓存失败'));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      tx.objectStore('audioCache').delete(cursor.primaryKey);
      cursor.continue();
    };
  });
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('清理缓存失败'));
  });
  await clearNativeBookAudioCache(bookId);
  notifyAudioCacheChanged();
}
