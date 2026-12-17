import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  commitCharacterMerge,
  clearAudioCache,
  deleteBook,
  deleteClonedVoice,
  getAudioCache,
  getBook,
  getChapterByIndex,
  getClonedVoice,
  getStoreStats,
  listBooks,
  listChapters,
  listCharacters,
  listClonedVoices,
  openDb,
  putAudioCache,
  putBook,
  putCharacter,
  putClonedVoice,
  resetDbCacheForTest,
  saveBookWithChapters,
  updateReadingProgress,
  updateBookDefaultClonedVoice,
  type StoreName,
} from '../src/storage/db';
import type { Book, Chapter, CharacterProfile, ClonedVoice } from '../src/types/models';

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

  it('仅更新目标书默认音色并保留其余最新书籍字段', async () => {
    await putBook(makeBook('voice-a', { pendingReparse: {
      remainingChapterIds: ['voice-a:1'],
      totalChapters: 2,
      completedChapters: 1,
      detailedDirecting: false,
      updatedAt: 123,
    } }));
    await putBook(makeBook('voice-b', { defaultClonedVoiceId: 'voice-b-default' }));

    const updated = await updateBookDefaultClonedVoice('voice-a', 'voice-a-default');

    expect(updated?.defaultClonedVoiceId).toBe('voice-a-default');
    expect(updated?.pendingReparse?.remainingChapterIds).toEqual(['voice-a:1']);
    expect((await getBook('voice-a'))?.defaultClonedVoiceId).toBe('voice-a-default');
    expect((await getBook('voice-b'))?.defaultClonedVoiceId).toBe('voice-b-default');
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

describe('跨章节角色合并事务', () => {
  it('在同一数据库写事务中保存目标、改派章节并删除源角色', async () => {
    const target = makeCharacter('merge-book', 'target');
    const source = makeCharacter('merge-book', 'source');
    const chapter0 = makeChapter('merge-book', 0);
    const chapter1 = makeChapter('merge-book', 1);
    await saveBookWithChapters(makeBook('merge-book'), [chapter0, chapter1], [target, source]);

    const targetUpdated = { ...target, aliases: ['source-name'] };
    const changedChapters = [
      { ...chapter0, lines: [{ ...chapter0.lines[0] }, { ...chapter0.lines[1], speakerId: target.id }] },
      { ...chapter1, lines: [{ ...chapter1.lines[0] }, { ...chapter1.lines[1], speakerId: target.id }] },
    ];
    await commitCharacterMerge(targetUpdated, changedChapters, [source.id]);

    expect((await listCharacters('merge-book')).map((character) => character.id)).toEqual([target.id]);
    expect((await listCharacters('merge-book'))[0].aliases).toEqual(['source-name']);
    expect((await listChapters('merge-book')).map((chapter) => chapter.lines[1].speakerId)).toEqual([
      target.id,
      target.id,
    ]);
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

describe('克隆音色与音频缓存 CRUD', () => {
  it('克隆音色写入、倒序列表、读取与删除', async () => {
    const v1: ClonedVoice = {
      id: 'v1',
      name: '旧音色',
      gender: 'male',
      ageGroup: 'youth',
      tags: ['旁白'],
      defaultStyle: '自然朗读',
      mimeType: 'audio/wav',
      base64Data: 'UklGRg==',
      durationSec: 10.5,
      sizeBytes: 512000,
      createdAt: 1000,
    };
    const v2: ClonedVoice = { ...v1, id: 'v2', name: '新音色', createdAt: 2000 };

    await putClonedVoice(v1);
    await putClonedVoice(v2);

    const list = await listClonedVoices();
    expect(list.map((v) => v.id)).toEqual(['v2', 'v1']);
    expect((await getClonedVoice('v1'))?.name).toBe('旧音色');

    await deleteClonedVoice('v1');
    expect(await getClonedVoice('v1')).toBeUndefined();
    expect((await listClonedVoices()).map((v) => v.id)).toEqual(['v2']);
  });

  it('音频缓存写入读取与清空', async () => {
    await putAudioCache({
      key: 'k1',
      bookId: 'b1',
      mimeType: 'audio/mpeg',
      blob: new Blob([new Uint8Array([0x49, 0x44, 0x33])], { type: 'audio/mpeg' }),
      sizeBytes: 3,
      createdAt: 100,
    });
    const cached = await getAudioCache('k1');
    expect(cached?.key).toBe('k1');
    expect(cached?.sizeBytes).toBe(3);

    await clearAudioCache();
    expect(await getAudioCache('k1')).toBeUndefined();
  });
});
