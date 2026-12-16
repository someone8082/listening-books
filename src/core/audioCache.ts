/**
 * 句级音频缓存（IndexedDB `audioCache`）
 *
 * 缓存键 = engine | voiceKey | style | text 的 64 位 FNV-1a。
 * 命中即零 API 消耗；按书可统计与清理。
 */

import type { AudioCacheEntry, AudioMimeType } from '../types/models';
import { openDb } from '../storage/db';
import {
  clearNativeBookAudioCache,
  deleteNativeCachedAudio,
  getNativeAudioCacheStats,
  readNativeCachedAudioEntry,
} from './nativeIdleCache';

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

export async function getCachedAudio(key: string): Promise<AudioCacheEntry | undefined> {
  try {
    const db = await openDb();
    const entry = await wrapRequest<AudioCacheEntry | undefined>(
      db.transaction('audioCache').objectStore('audioCache').get(key) as IDBRequest<
        AudioCacheEntry | undefined
      >,
    );
    if (entry && entry.blob && entry.blob.size > 0) return entry;
  } catch {
    // IndexedDB 读异常/记录损坏时继续回退原生文件缓存（双缓存共存时不能遮蔽原生有效音频）
  }
  // Android 后台闲时缓存写入私有文件目录：IndexedDB 未命中时自动回退读取原生文件缓存，实现断网无缝播放与导出
  return readNativeCachedAudioEntry(key);
}

export async function putCachedAudio(params: {
  key: string;
  bookId: string;
  bytes: Uint8Array;
  mimeType: AudioMimeType;
}): Promise<AudioCacheEntry> {
  const db = await openDb();
  const blob = new Blob([new Uint8Array(params.bytes)], { type: params.mimeType });
  const entry: AudioCacheEntry = {
    key: params.key,
    bookId: params.bookId,
    mimeType: params.mimeType,
    blob,
    sizeBytes: params.bytes.byteLength,
    createdAt: Date.now(),
  };
  const tx = db.transaction('audioCache', 'readwrite');
  tx.objectStore('audioCache').put(entry);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('写入音频缓存失败'));
  });
  return entry;
}

export async function deleteCachedAudio(key: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('audioCache', 'readwrite');
  tx.objectStore('audioCache').delete(key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('删除音频缓存失败'));
  });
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
}
