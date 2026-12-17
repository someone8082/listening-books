import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildCacheKey,
  clearBookAudioCache,
  deleteCachedAudio,
  getBookCacheStat,
  getCachedAudio,
  getCachedAudioPresenceBatch,
  hashKey,
  isValidAudioBytes,
  putCachedAudio,
} from '../src/core/audioCache';
import { registerNativeIdleCacheBridgeForTest, type NativeIdleCacheBridge } from '../src/core/nativeIdleCache';
import { openDb, resetDbCacheForTest } from '../src/storage/db';
import { validMp3, validWav } from './audioFixtures';

async function clearCacheStore(): Promise<void> {
  resetDbCacheForTest();
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('audioCache', 'readwrite');
    tx.objectStore('audioCache').clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

beforeEach(async () => {
  await clearCacheStore();
});

describe('hashKey / buildCacheKey', () => {
  it('输出 16 位十六进制且稳定', () => {
    const first = hashKey('温柔|voice-1|旁白|夜色渐深。');
    const second = hashKey('温柔|voice-1|旁白|夜色渐深。');
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toBe(first);
  });

  it('文本或场景变化会得到不同键', () => {
    const base = buildCacheKey({ engine: 'mimo_clone', voiceKey: 'v1', style: '旁白', text: '甲' });
    expect(buildCacheKey({ engine: 'mimo_clone', voiceKey: 'v1', style: '旁白', text: '乙' })).not.toBe(base);
    expect(buildCacheKey({ engine: 'mimo_clone', voiceKey: 'v1', style: '对话', text: '甲' })).not.toBe(base);
    expect(buildCacheKey({ engine: 'mimo_clone', voiceKey: 'v2', style: '旁白', text: '甲' })).not.toBe(base);
  });
});

describe('缓存 CRUD', () => {
  it('写入后可命中并保留 mime 与大小', async () => {
    const key = buildCacheKey({ engine: 'mimo_clone', voiceKey: 'v1', style: '', text: '夜色渐深。' });
    const bytes = validWav(16);
    await putCachedAudio({
      key,
      bookId: 'book-1',
      bytes,
      mimeType: 'audio/wav',
    });

    const hit = await getCachedAudio(key);
    expect(hit?.mimeType).toBe('audio/wav');
    expect(hit?.sizeBytes).toBe(bytes.byteLength);
    expect(hit?.bookId).toBe('book-1');
    expect(hit?.blob.size).toBe(bytes.byteLength);
  });

  it('未命中返回 undefined', async () => {
    expect(await getCachedAudio('not-exist')).toBeUndefined();
  });

  it('按书统计条数与体积', async () => {
    await putCachedAudio({ key: 'k1', bookId: 'b1', bytes: new Uint8Array(10), mimeType: 'audio/mpeg' });
    await putCachedAudio({ key: 'k2', bookId: 'b1', bytes: new Uint8Array(20), mimeType: 'audio/mpeg' });
    await putCachedAudio({ key: 'k3', bookId: 'b2', bytes: new Uint8Array(5), mimeType: 'audio/mpeg' });

    const stat = await getBookCacheStat('b1');
    expect(stat.count).toBe(2);
    expect(stat.sizeBytes).toBe(30);
  });

  it('按书清理不影响其它书', async () => {
    await putCachedAudio({ key: 'a', bookId: 'b1', bytes: validWav(16), mimeType: 'audio/wav' });
    await putCachedAudio({ key: 'b', bookId: 'b2', bytes: validWav(16), mimeType: 'audio/wav' });

    await clearBookAudioCache('b1');

    expect(await getCachedAudio('a')).toBeUndefined();
    expect(await getCachedAudio('b')).toBeDefined();
  });

  it('删除单条缓存', async () => {
    await putCachedAudio({ key: 'x', bookId: 'b1', bytes: new Uint8Array(2), mimeType: 'audio/wav' });
    await deleteCachedAudio('x');
    expect(await getCachedAudio('x')).toBeUndefined();
  });
});

describe('音频格式轻量校验（Batch 4.1.1 P1-3）', () => {
  it('接受合法 WAV/MP3 魔数，拒绝垃圾数据与截断 WAV', () => {
    expect(isValidAudioBytes(validWav(16), 'audio/wav')).toBe(true);
    expect(isValidAudioBytes(validMp3(), 'audio/mpeg')).toBe(true);
    expect(isValidAudioBytes(new Uint8Array([1, 2, 3, 4]), 'audio/mpeg')).toBe(false);
    expect(isValidAudioBytes(new Uint8Array([1, 2, 3, 4]), 'audio/wav')).toBe(false);
    const truncated = validWav(16).slice(0, 20);
    expect(isValidAudioBytes(truncated, 'audio/wav')).toBe(false);
    expect(isValidAudioBytes(validWav(16), 'audio/mpeg')).toBe(false);
  });

  it('非空垃圾和截断 WAV 的 IndexedDB 记录不再被 getCachedAudio 当作命中', async () => {
    await putCachedAudio({ key: 'garbage', bookId: 'b1', bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/mpeg' });
    expect(await getCachedAudio('garbage')).toBeUndefined();
    await putCachedAudio({ key: 'trunc', bookId: 'b1', bytes: validWav(16).slice(0, 20), mimeType: 'audio/wav' });
    expect(await getCachedAudio('trunc')).toBeUndefined();
  });
});

describe('整章缓存徽章元数据批量查询', () => {
  it('批量区分 IndexedDB 与原生缓存，不读取音频内容', async () => {
    await putCachedAudio({ key: 'idb-key', bookId: 'b1', bytes: validWav(16), mimeType: 'audio/wav' });
    registerNativeIdleCacheBridgeForTest({
      hasCachedAudioBatch: async (keys: string[]) => new Set(keys.filter((key) => key === 'native-key')),
    } as unknown as NativeIdleCacheBridge);

    const result = await getCachedAudioPresenceBatch(['idb-key', 'native-key', 'missing-key']);

    expect(result).toEqual({
      'idb-key': 'cached-indexeddb',
      'native-key': 'cached-native',
      'missing-key': 'missing',
    });
    registerNativeIdleCacheBridgeForTest(null);
  });
});
