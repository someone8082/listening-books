import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter } from '../src/types/models';
import { buildBookFromBuffer, streamImportBookFromBlob } from '../src/core/bookImporter';
import { buildBm25Index } from '../src/core/aiService';
import { selectReaderContextBlocks, type ReaderDocChunk } from '../src/core/aiReaderContext';
import {
  clearAllStores,
  commitStreamedBook,
  deleteOrphanBookChapters,
  getAudioCacheTotalBytes,
  listBooks,
  listChapters,
  putAudioCache,
  putChaptersBatch,
  resetDbCacheForTest,
} from '../src/storage/db';

describe('M4 & M5: streaming million-char import, cache size, AI reader context & PWA shell', () => {
  beforeEach(async () => {
    resetDbCacheForTest();
    await clearAllStores();
  });

  it('streams a 1,000,000+ character TXT in 256KB chunks with exact parity to full-buffer import', async () => {
    const parts: string[] = [];
    const bodyPara =
      '青石板长街在细雨里泛着暖黄灯光，林晚拎着旧灯笼走过码头，低声问：“今夜的渡船还开吗？”老船夫抬头答道：“风浪不大，再等一刻便启航。”';
    // Each chapter ~3,000 chars; 340 chapters => >1,020,000 Chinese chars (~3 MB UTF-8)
    const chapterBody = Array.from({ length: 45 }, () => bodyPara).join('\n');
    for (let i = 1; i <= 340; i += 1) {
      parts.push(`第${i}章 长街夜渡${i}\n${chapterBody}`);
    }
    const fullText = parts.join('\n\n');
    const utf8Bytes = new TextEncoder().encode(fullText);
    const blob = new Blob([utf8Bytes], { type: 'text/plain' });

    const fixedDeps = { newBookId: () => 'book-million', now: () => 1_700_000_000_000 };
    const fullBuilt = buildBookFromBuffer(
      utf8Bytes.buffer.slice(utf8Bytes.byteOffset, utf8Bytes.byteOffset + utf8Bytes.byteLength),
      '百万长卷.txt',
      fixedDeps,
    );

    const batches: number[] = [];
    const streamedChapters: Chapter[] = [];
    const streamed = await streamImportBookFromBlob(blob, '百万长卷.txt', {
      chunkSizeBytes: 256 * 1024,
      batchSize: 25,
      deps: fixedDeps,
      onChapterBatch: (batch) => {
        batches.push(batch.length);
        streamedChapters.push(...batch);
      },
    });

    expect(streamed.book.totalChars).toBeGreaterThan(1_000_000);
    expect(batches.length).toBeGreaterThanOrEqual(10);
    expect(streamed.book.chapterCount).toBe(fullBuilt.book.chapterCount);
    expect(streamed.book.totalChars).toBe(fullBuilt.book.totalChars);
    expect(streamed.book.totalLines).toBe(fullBuilt.book.totalLines);
    expect(streamedChapters[0].title).toBe(fullBuilt.chapters[0].title);
    expect(streamedChapters[streamedChapters.length - 1]?.title).toBe(
      fullBuilt.chapters[fullBuilt.chapters.length - 1]?.title,
    );
    expect(streamedChapters[0].lines.length).toBe(fullBuilt.chapters[0].lines.length);
  });

  it('decodes GBK multi-byte characters split across odd chunk boundaries identically to full-buffer', async () => {
    // Construct valid GBK bytes: "第一章 雾夜\n" + repeated "长街灯光" (each GBK Chinese char = 2 bytes)
    // GBK encodings: 第=B5DA 一=D2BB 章=D5C2 雾=CEED 夜=D2B9 长=B3A4 街=BDD6 灯=B5C6 光=B9E2
    const header = [0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xce, 0xed, 0xd2, 0xb9, 0x0a];
    const unit = [0xb3, 0xa4, 0xbd, 0xd6, 0xb5, 0xc6, 0xb9, 0xe2]; // "长街灯光" (8 bytes)
    const raw: number[] = [...header];
    for (let i = 0; i < 320; i += 1) {
      raw.push(...unit);
      if (i % 10 === 9) raw.push(0x0a);
    }
    const gbkBytes = new Uint8Array(raw);
    const blob = new Blob([gbkBytes]);
    const deps = { newBookId: () => 'book-gbk', now: () => 1_700_000_000_001 };

    const fullBuilt = buildBookFromBuffer(gbkBytes.buffer, 'gbk测试.txt', deps);
    // Odd chunkSizeBytes = 1025 forces a 2-byte GBK character to be split right at the slice edge
    const streamed = await streamImportBookFromBlob(blob, 'gbk测试.txt', {
      chunkSizeBytes: 1025,
      deps,
    });

    expect(streamed.encoding).toBe('gbk');
    expect(streamed.book.chapterCount).toBe(fullBuilt.book.chapterCount);
    expect(streamed.book.totalChars).toBe(fullBuilt.book.totalChars);
    expect(streamed.chapters[0].title).toBe(fullBuilt.chapters[0].title);
    expect(streamed.chapters[0].lines.map((l) => l.text)).toEqual(
      fullBuilt.chapters[0].lines.map((l) => l.text),
    );
  });

  it('cleans up all orphan chapters if streaming import fails mid-way (zero DB residue)', async () => {
    const text = Array.from({ length: 12 }, (_, i) => `第${i + 1}章 标题${i + 1}\n这是第${i + 1}章正文内容。`).join(
      '\n\n',
    );
    const blob = new Blob([new TextEncoder().encode(text)], { type: 'text/plain' });
    const bookId = 'book-fail-midway';
    let batchIndex = 0;

    await expect(
      streamImportBookFromBlob(blob, '中断测试.txt', {
        batchSize: 3,
        deps: { newBookId: () => bookId, now: () => 1_700_000_000_002 },
        onChapterBatch: async (batch) => {
          batchIndex += 1;
          await putChaptersBatch(batch);
          if (batchIndex === 2) {
            throw new Error('simulated disk quota error');
          }
        },
        onAbortCleanup: (id) => deleteOrphanBookChapters(id),
      }),
    ).rejects.toThrow('simulated disk quota error');

    expect(await listBooks()).toHaveLength(0);
    expect(await listChapters(bookId)).toHaveLength(0);

    // Succeeding afterwards commits chapters + book cleanly
    const ok = await streamImportBookFromBlob(blob, '恢复测试.txt', {
      batchSize: 4,
      deps: { newBookId: () => 'book-ok', now: () => 1_700_000_000_003 },
      onChapterBatch: (batch) => putChaptersBatch(batch),
      onAbortCleanup: (id) => deleteOrphanBookChapters(id),
    });
    await commitStreamedBook(ok.book);
    expect(await listBooks()).toHaveLength(1);
    expect(await listChapters('book-ok')).toHaveLength(12);
  });

  it('calculates total IndexedDB audio cache bytes accurately via cursor', async () => {
    await putAudioCache({
      key: 'k1',
      bookId: 'b1',
      mimeType: 'audio/mpeg',
      blob: new Blob([new Uint8Array(1200)], { type: 'audio/mpeg' }),
      sizeBytes: 1200,
      createdAt: 1,
    });
    await putAudioCache({
      key: 'k2',
      bookId: 'b1',
      mimeType: 'audio/wav',
      blob: new Blob([new Uint8Array(3800)], { type: 'audio/wav' }),
      sizeBytes: 3800,
      createdAt: 2,
    });
    expect(await getAudioCacheTotalBytes()).toBe(5000);
  });

  it('guarantees current chapter context in AI Reader even when absent from global BM25 top 12', () => {
    const docs: ReaderDocChunk[] = [];
    // 18 chapters saturated with "玄铁剑"
    for (let ch = 0; ch < 18; ch += 1) {
      docs.push({
        chapterIndex: ch,
        chapterTitle: `第${ch + 1}章`,
        text: `第${ch + 1}章详述玄铁剑的来历，玄铁剑锋利无比，玄铁剑曾斩断铁索。`,
      });
    }
    // Current chapter (ch 18) does NOT mention "玄铁剑", talks about current scene
    docs.push({
      chapterIndex: 18,
      chapterTitle: '第19章 雨夜客栈',
      text: '林晚独自坐在雨夜客栈二楼，望着窗外闪烁的灯火思索前路。',
    });
    docs.push({
      chapterIndex: 18,
      chapterTitle: '第19章 雨夜客栈',
      text: '楼梯传来轻响，掌柜端来一壶热茶提醒她小心夜路。',
    });

    const index = buildBm25Index(docs.map((d) => d.text));
    const selected = selectReaderContextBlocks({
      docs,
      index,
      query: '玄铁剑的来历是什么？',
      currentChapterIndex: 18,
      maxBlocks: 8,
      minCurrentChapterBlocks: 2,
    });

    expect(selected.length).toBeLessThanOrEqual(8);
    const currentChapterBlocks = selected.filter((b) => b.chapterIndex === 18);
    expect(currentChapterBlocks.length).toBe(2);
    expect(selected.some((b) => b.text.includes('玄铁剑'))).toBe(true);
  });

  it('ships valid PWA manifest and safe static-only Service Worker filter', () => {
    const manifestRaw = readFileSync(resolve('public/manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as {
      name: string;
      short_name: string;
      display: string;
      icons: Array<{ src: string; sizes: string }>;
    };
    expect(manifest.name).toContain('轻咕听书');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    const swSource = readFileSync(resolve('public/sw.js'), 'utf8');
    expect(swSource).toContain("request.method !== 'GET'");
    expect(swSource).toContain('url.origin !== self.location.origin');
    expect(swSource).toContain("url.pathname.startsWith('/api/')");
  });
});
