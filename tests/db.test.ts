import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearAudioCache,
  deleteBook,
  getBook,
  getChapterByIndex,
  getStoreStats,
  listBooks,
  listChapters,
  listCharacters,
  openDb,
  putBook,
  putCharacter,
  resetDbCacheForTest,
  saveBookWithChapters,
  updateReadingProgress,
  type StoreName,
} from '../src/storage/db';
import type { Book, Chapter, CharacterProfile } from '../src/types/models';

const ALL_STORES: StoreName[] = [
  'books',
  'chapters',
  'characters',
  'clonedVoices',
  'audioCache',
  'aiHistory',
];

function makeBook(id: string, overrides: Partial<Book> = {}): Book {
  return {
    id,
    title: `书 ${id}`,
    importedAt: 1_700_000_000_000,
    chapterCount: 2,
    totalChars: 100,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
    ...overrides,
  };
}

function makeChapter(bookId: string, index: number): Chapter {
  return {
    id: `${bookId}:${index}`,
    bookId,
    index,
    title: `第 ${index + 1} 章`,
    charCount: 10,
    lines: [
      { id: `${bookId}:${index}:L0`, index: 0, text: '旁白。', isDialogue: false, speakerId: 'narrator' },
      { id: `${bookId}:${index}:L1`, index: 1, text: '对白。', isDialogue: true, speakerId: 'unknown' },
    ],
  };
}

function makeCharacter(bookId: string, id: string): CharacterProfile {
  return {
    id,
    bookId,
    name: id,
    aliases: [],
    isNarrator: false,
    colorIndex: 1,
    engine: 'system_tts',
    voiceDescription: '',
    sentenceCount: 3,
  };
}

async function clearAllStores(): Promise<void> {
  resetDbCacheForTest();
  const db = await openDb();
  await Promise.all(
    ALL_STORES.map(
      (name) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(name, 'readwrite');
          tx.objectStore(name).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        }),
    ),
  );
}

beforeEach(async () => {
  await clearAllStores();
});

describe('books / chapters CRUD', () => {
  it('单事务写入书籍与章节后可读回', async () => {
    const book = makeBook('b1');
    await saveBookWithChapters(book, [makeChapter('b1', 0), makeChapter('b1', 1)]);

    const books = await listBooks();
    expect(books).toHaveLength(1);
    expect(books[0]?.title).toBe('书 b1');

    const chapters = await listChapters('b1');
    expect(chapters.map((c) => c.index)).toEqual([0, 1]);
    expect(chapters[0]?.lines).toHaveLength(2);
  });

  it('书单按导入时间倒序', async () => {
    await putBook(makeBook('old', { importedAt: 100 }));
    await putBook(makeBook('new', { importedAt: 200 }));
    expect((await listBooks()).map((b) => b.id)).toEqual(['new', 'old']);
  });

  it('更新阅读进度并持久化', async () => {
    await putBook(makeBook('b2'));
    await updateReadingProgress('b2', 1, 7);
    const book = await getBook('b2');
    expect(book?.lastChapterIndex).toBe(1);
    expect(book?.lastLineIndex).toBe(7);
  });

  it('不存在的书更新进度时安全返回', async () => {
    await expect(updateReadingProgress('missing', 3, 3)).resolves.toBeUndefined();
  });

  it('按书 + 章序号直接取章', async () => {
    await saveBookWithChapters(makeBook('b6'), [makeChapter('b6', 0), makeChapter('b6', 1)]);

    expect((await getChapterByIndex('b6', 1))?.title).toBe('第 2 章');
    expect(await getChapterByIndex('b6', 9)).toBeUndefined();
    expect(await getChapterByIndex('b6', -1)).toBeUndefined();
    expect(await getChapterByIndex('missing', 0)).toBeUndefined();
  });
});

describe('级联删除', () => {
  it('删除书籍时同步清理章节与角色', async () => {
    await saveBookWithChapters(makeBook('b3'), [makeChapter('b3', 0)]);
    await putCharacter(makeCharacter('b3', 'c1'));
    await putBook(makeBook('keep', { importedAt: 1 }));

    await deleteBook('b3');

    expect(await getBook('b3')).toBeUndefined();
    expect(await listChapters('b3')).toEqual([]);
    expect(await listCharacters('b3')).toEqual([]);
    expect((await listBooks()).map((b) => b.id)).toEqual(['keep']);
  });
});

describe('存储统计', () => {
  it('统计每张表的条目数', async () => {
    await saveBookWithChapters(makeBook('b4'), [makeChapter('b4', 0), makeChapter('b4', 1)]);
    const stats = await getStoreStats();
    const byName = Object.fromEntries(stats.map((s) => [s.name, s.count]));
    expect(byName.books).toBe(1);
    expect(byName.chapters).toBe(2);
  });

  it('清空音频缓存不影响书籍', async () => {
    await putBook(makeBook('b5'));
    await clearAudioCache();
    expect(await getBook('b5')).toBeDefined();
  });
});
