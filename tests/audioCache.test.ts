import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildCacheKey,
  clearBookAudioCache,
  deleteCachedAudio,
  getBookCacheStat,
  getCachedAudio,
  hashKey,
  putCachedAudio,
} from '../src/core/audioCache';
import { openDb, resetDbCacheForTest } from '../src/storage/db';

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
    await putCachedAudio({
      key,
      bookId: 'book-1',
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/mpeg',
    });

    const hit = await getCachedAudio(key);
    expect(hit?.mimeType).toBe('audio/mpeg');
    expect(hit?.sizeBytes).toBe(4);
    expect(hit?.bookId).toBe('book-1');
    expect(hit?.blob.size).toBe(4);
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
    await putCachedAudio({ key: 'a', bookId: 'b1', bytes: new Uint8Array(4), mimeType: 'audio/mpeg' });
    await putCachedAudio({ key: 'b', bookId: 'b2', bytes: new Uint8Array(4), mimeType: 'audio/mpeg' });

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
