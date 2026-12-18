/**
 * IndexedDB 封装（纯 TypeScript，无第三方依赖）
 * 数据库：qinggu_tts_db v1 —— 对齐设计规格书 §4.2
 */

import type {
  AudioCacheEntry,
  Book,
  BookPendingReparse,
  Chapter,
  ClonedVoice,
  CharacterProfile,
  ScriptLine,
} from '../types/models';
import { validateBackupDbSnapshot } from '../core/backupValidation';

export const DB_NAME = 'qinggu_tts_db';
export const DB_VERSION = 1;

export type StoreName =
  | 'books'
  | 'chapters'
  | 'characters'
  | 'clonedVoices'
  | 'audioCache'
  | 'aiHistory';

export interface StoreStat {
  name: StoreName;
  count: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

/** 恢复期间写入被阻断时抛出，防止并发编辑/后台解析污染正在还原的数据库 */
export class RestoreInProgressError extends Error {
  constructor(message = '正在恢复历史备份，请等待恢复完成后再进行操作') {
    super(message);
    this.name = 'RestoreInProgressError';
  }
}

let dbWritesBlocked = false;
let activeDbWrites = 0;
let writeDrainResolvers: Array<() => void> = [];

/** 恢复协调器专用：开启或解除业务写库保护锁 */
export function setDbWritesBlocked(blocked: boolean): void {
  dbWritesBlocked = blocked;
}

export function isDbWritesBlocked(): boolean {
  return dbWritesBlocked;
}

/** 等待所有已经开始的 IndexedDB 写事务完成 */
export function waitForInFlightDbWrites(): Promise<void> {
  if (activeDbWrites <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    writeDrainResolvers.push(resolve);
  });
}

async function trackDbWrite<T>(task: () => Promise<T>, allowDuringRestore = false): Promise<T> {
  if (dbWritesBlocked && !allowDuringRestore) {
    throw new RestoreInProgressError();
  }
  activeDbWrites += 1;
  try {
    return await task();
  } finally {
    activeDbWrites = Math.max(0, activeDbWrites - 1);
    if (activeDbWrites === 0 && writeDrainResolvers.length > 0) {
      const pending = writeDrainResolvers;
      writeDrainResolvers = [];
      for (const resolve of pending) resolve();
    }
  }
}

function wrapRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
  });
}

function wrapTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务被中止'));
  });
}

function upgrade(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains('books')) {
    db.createObjectStore('books', { keyPath: 'id' });
  }
  if (!db.objectStoreNames.contains('chapters')) {
    const store = db.createObjectStore('chapters', { keyPath: 'id' });
    store.createIndex('by_bookId', 'bookId', { unique: false });
  }
  if (!db.objectStoreNames.contains('characters')) {
    const store = db.createObjectStore('characters', { keyPath: 'id' });
    store.createIndex('by_bookId', 'bookId', { unique: false });
  }
  if (!db.objectStoreNames.contains('clonedVoices')) {
    db.createObjectStore('clonedVoices', { keyPath: 'id' });
  }
  if (!db.objectStoreNames.contains('audioCache')) {
    const store = db.createObjectStore('audioCache', { keyPath: 'key' });
    store.createIndex('by_bookId', 'bookId', { unique: false });
  }
  if (!db.objectStoreNames.contains('aiHistory')) {
    db.createObjectStore('aiHistory', { keyPath: 'bookId' });
  }
}

export function openDb(factory: IDBFactory = globalThis.indexedDB): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => upgrade(request.result);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('无法打开本地数据库'));
      request.onblocked = () => reject(new Error('数据库升级被其他页面阻塞，请关闭其他标签页'));
    });
  }
  return dbPromise;
}

/** 仅用于测试：丢弃缓存的连接 */
export function resetDbCacheForTest(): void {
  dbPromise = null;
}

// ---------------------------------------------------------------------------
// 书架
// ---------------------------------------------------------------------------

export async function listBooks(): Promise<Book[]> {
  const db = await openDb();
  const books = await wrapRequest(db.transaction('books').objectStore('books').getAll() as IDBRequest<Book[]>);
  return books.sort((a, b) => b.importedAt - a.importedAt);
}

export async function getBook(id: string): Promise<Book | undefined> {
  const db = await openDb();
  return wrapRequest<Book | undefined>(
    db.transaction('books').objectStore('books').get(id) as IDBRequest<Book | undefined>,
  );
}

export async function putBook(book: Book): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').put(book);
    await wrapTransaction(tx);
  });
}

/** 单事务写入书籍、章节（及可选角色），保证不会出现「有书无章/无角色」的半成品 */
export async function saveBookWithChapters(
  book: Book,
  chapters: Chapter[],
  characters: CharacterProfile[] = [],
): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const stores: StoreName[] = characters.length
      ? ['books', 'chapters', 'characters']
      : ['books', 'chapters'];
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore('books').put(book);
    const chapterStore = tx.objectStore('chapters');
    for (const chapter of chapters) chapterStore.put(chapter);
    if (characters.length) {
      const characterStore = tx.objectStore('characters');
      for (const character of characters) characterStore.put(character);
    }
    await wrapTransaction(tx);
  });
}

/** 分批写入章节（供百万字流式导入复用，避免单事务内存峰值） */
export async function putChaptersBatch(chapters: readonly Chapter[]): Promise<void> {
  if (chapters.length === 0) return;
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('chapters', 'readwrite');
    const chapterStore = tx.objectStore('chapters');
    for (const chapter of chapters) chapterStore.put(chapter);
    await wrapTransaction(tx);
  });
}

/** 流式导入终提交：全部章节分批落盘完成后，最后写入 Book（及可选角色）使书籍对外可见 */
export async function commitStreamedBook(
  book: Book,
  characters: readonly CharacterProfile[] = [],
): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const stores: StoreName[] = characters.length > 0 ? ['books', 'characters'] : ['books'];
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore('books').put(book);
    if (characters.length > 0) {
      const characterStore = tx.objectStore('characters');
      for (const character of characters) characterStore.put(character);
    }
    await wrapTransaction(tx);
  });
}

/** 清理流式导入中途失败残留的孤儿章节（此时 Book 尚未写入） */
export async function deleteOrphanBookChapters(bookId: string): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('chapters', 'readwrite');
    await deleteByIndex(tx.objectStore('chapters').index('by_bookId'), bookId);
    await wrapTransaction(tx);
  });
}

export async function listChapters(bookId: string): Promise<Chapter[]> {
  const db = await openDb();
  const index = db.transaction('chapters').objectStore('chapters').index('by_bookId');
  const chapters = await wrapRequest(index.getAll(bookId) as IDBRequest<Chapter[]>);
  return chapters.sort((a, b) => a.index - b.index);
}

export async function getChapter(id: string): Promise<Chapter | undefined> {
  const db = await openDb();
  return wrapRequest<Chapter | undefined>(
    db.transaction('chapters').objectStore('chapters').get(id) as IDBRequest<Chapter | undefined>,
  );
}

/** 按书 + 章序号直接取章（章节 id 约定为 `${bookId}:${index}`） */
export async function getChapterByIndex(
  bookId: string,
  index: number,
): Promise<Chapter | undefined> {
  if (!Number.isInteger(index) || index < 0) return undefined;
  return getChapter(`${bookId}:${index}`);
}

/** 单章覆盖写入（改派台词 / 合并角色后回写） */
export async function putChapter(chapter: Chapter): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('chapters', 'readwrite');
    tx.objectStore('chapters').put(chapter);
    await wrapTransaction(tx);
  });
}

/** 在单个章节 readwrite 事务内读取最新行并写回校正字段，避免旧快照覆盖并发章节更新。 */
export async function updateChapterLine(
  chapterId: string,
  lineId: string,
  patch: Partial<Pick<ScriptLine, 'speakerId' | 'styleTag' | 'inlineTag' | 'directingHint' | 'manualSpeaker' | 'manualDirecting' | 'audioVersion'>>,
): Promise<Chapter | null> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('chapters', 'readwrite');
    const chapterStore = tx.objectStore('chapters');
    const chapter = await wrapRequest<Chapter | undefined>(
      chapterStore.get(chapterId) as IDBRequest<Chapter | undefined>,
    );
    if (!chapter) {
      await wrapTransaction(tx);
      return null;
    }
    const lineIndex = chapter.lines.findIndex((line) => line.id === lineId);
    if (lineIndex < 0) {
      await wrapTransaction(tx);
      return null;
    }
    const lines = [...chapter.lines];
    lines[lineIndex] = { ...lines[lineIndex], ...patch };
    const updated = { ...chapter, lines };
    chapterStore.put(updated);
    await wrapTransaction(tx);
    return updated;
  });
}

/** 原子提交跨章角色合并：目标角色、所有改派章节和源角色删除共享同一 IDB 事务。 */
export async function commitCharacterMerge(
  target: CharacterProfile | null,
  changedChapters: readonly Chapter[],
  sourceIds: readonly string[],
): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction(['chapters', 'characters'], 'readwrite');
    try {
      const chapterStore = tx.objectStore('chapters');
      const characterStore = tx.objectStore('characters');
      if (target) characterStore.put(target);
      for (const chapter of changedChapters) chapterStore.put(chapter);
      for (const sourceId of sourceIds) characterStore.delete(sourceId);
    } catch (error) {
      tx.abort();
      throw error;
    }
    await wrapTransaction(tx);
  });
}

/**
 * 原子更新或清理单本书的重跑断点（仅当书籍仍存在时写入，避免删书后回写）。
 */
export async function updateBookPendingReparse(
  bookId: string,
  pendingReparse: BookPendingReparse | null,
): Promise<Book | null> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('books', 'readwrite');
    const booksStore = tx.objectStore('books');
    const existingBook = await wrapRequest<Book | undefined>(
      booksStore.get(bookId) as IDBRequest<Book | undefined>,
    );
    if (!existingBook) {
      await wrapTransaction(tx);
      return null;
    }
    const nextBook: Book = { ...existingBook };
    if (!pendingReparse || pendingReparse.remainingChapterIds.length === 0) {
      delete nextBook.pendingReparse;
    } else {
      nextBook.pendingReparse = {
        ...pendingReparse,
        remainingChapterIds: [...pendingReparse.remainingChapterIds],
      };
    }
    booksStore.put(nextBook);
    await wrapTransaction(tx);
    return nextBook;
  });
}

/**
 * 原子提交单章 AI 标注结果：在同一 IndexedDB readwrite 事务内校验书籍仍存在。
 * 若解析期间书籍已被删除，放弃全部章节与角色写入（避免残留孤儿数据）并返回 null；
 * 否则一次性写入章节、角色列表、书籍 aiParsedChapters，以及可选的 pendingReparse 更新（同事务保证不出现「章已落盘但断点未推进」）。
 */
export async function commitChapterAnnotationIfBookExists(
  bookId: string,
  nextChapter: Chapter,
  characters: readonly CharacterProfile[],
  aiParsedChapters: number,
  pendingReparseUpdate?: BookPendingReparse | null,
): Promise<Book | null> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction(['books', 'chapters', 'characters'], 'readwrite');
    const booksStore = tx.objectStore('books');
    const existingBook = await wrapRequest<Book | undefined>(
      booksStore.get(bookId) as IDBRequest<Book | undefined>,
    );
    if (!existingBook) {
      await wrapTransaction(tx);
      return null;
    }
    const nextBook: Book = { ...existingBook, aiParsedChapters };
    if (pendingReparseUpdate === null) {
      delete nextBook.pendingReparse;
    } else if (pendingReparseUpdate !== undefined) {
      if (pendingReparseUpdate.remainingChapterIds.length === 0) {
        delete nextBook.pendingReparse;
      } else {
        nextBook.pendingReparse = {
          ...pendingReparseUpdate,
          remainingChapterIds: [...pendingReparseUpdate.remainingChapterIds],
        };
      }
    }
    booksStore.put(nextBook);
    tx.objectStore('chapters').put(nextChapter);
    const charStore = tx.objectStore('characters');
    for (const character of characters) {
      charStore.put(character);
    }
    await wrapTransaction(tx);
    return nextBook;
  });
}

/**
 * 在单一 readwrite 事务内读取最新 Book 并仅更新播放进度字段，
 * 避免与并发的 AI 标注提交 / 重跑断点更新互相覆盖。
 */
export async function updateReadingProgress(
  bookId: string,
  chapterIndex: number,
  lineIndex: number,
): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('books', 'readwrite');
    const booksStore = tx.objectStore('books');
    const existingBook = await wrapRequest<Book | undefined>(
      booksStore.get(bookId) as IDBRequest<Book | undefined>,
    );
    if (!existingBook) {
      await wrapTransaction(tx);
      return;
    }
    const nextBook: Book = {
      ...existingBook,
      lastChapterIndex: chapterIndex,
      lastLineIndex: lineIndex,
    };
    booksStore.put(nextBook);
    await wrapTransaction(tx);
  });
}

/**
 * 在单一 readwrite 事务内读取最新 Book 并仅更新配音模式（castMode），
 * 避免内存中旧 Book 快照回写覆盖并发更新的 aiParsedChapters 或 pendingReparse。
 */
export async function updateBookCastMode(
  bookId: string,
  castMode: 'multi' | 'single',
): Promise<Book | null> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('books', 'readwrite');
    const booksStore = tx.objectStore('books');
    const existingBook = await wrapRequest<Book | undefined>(
      booksStore.get(bookId) as IDBRequest<Book | undefined>,
    );
    if (!existingBook) {
      await wrapTransaction(tx);
      return null;
    }
    const nextBook: Book = { ...existingBook, castMode };
    booksStore.put(nextBook);
    await wrapTransaction(tx);
    return nextBook;
  });
}

/** 在最新 Book 行上原子更新本书默认克隆音色；undefined 表示恢复跟随全局默认。 */
export async function updateBookDefaultClonedVoice(
  bookId: string,
  defaultClonedVoiceId: string | undefined,
): Promise<Book | null> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('books', 'readwrite');
    const booksStore = tx.objectStore('books');
    const existingBook = await wrapRequest<Book | undefined>(
      booksStore.get(bookId) as IDBRequest<Book | undefined>,
    );
    if (!existingBook) {
      await wrapTransaction(tx);
      return null;
    }
    const nextBook: Book = { ...existingBook };
    if (defaultClonedVoiceId) nextBook.defaultClonedVoiceId = defaultClonedVoiceId;
    else delete nextBook.defaultClonedVoiceId;
    booksStore.put(nextBook);
    await wrapTransaction(tx);
    return nextBook;
  });
}

/** 级联删除：书籍、章节、角色、音频缓存、AI 历史 */
export async function deleteBook(bookId: string): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction(['books', 'chapters', 'characters', 'audioCache', 'aiHistory'], 'readwrite');

    tx.objectStore('books').delete(bookId);
    tx.objectStore('aiHistory').delete(bookId);

    const chapterIndex = tx.objectStore('chapters').index('by_bookId');
    await deleteByIndex(chapterIndex, bookId);

    const characterIndex = tx.objectStore('characters').index('by_bookId');
    await deleteByIndex(characterIndex, bookId);

    const cacheIndex = tx.objectStore('audioCache').index('by_bookId');
    await deleteByIndex(cacheIndex, bookId);

    await wrapTransaction(tx);
  });
}

function deleteByIndex(index: IDBIndex, key: IDBValidKey): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = index.openKeyCursor(key);
    request.onerror = () => reject(request.error ?? new Error('索引游标失败'));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      index.objectStore.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
}

// ---------------------------------------------------------------------------
// 角色 / 克隆音色
// ---------------------------------------------------------------------------

export async function listCharacters(bookId: string): Promise<CharacterProfile[]> {
  const db = await openDb();
  const index = db.transaction('characters').objectStore('characters').index('by_bookId');
  const rows = await wrapRequest(index.getAll(bookId) as IDBRequest<CharacterProfile[]>);
  return rows.sort((a, b) => a.colorIndex - b.colorIndex);
}

export async function putCharacter(character: CharacterProfile): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('characters', 'readwrite');
    tx.objectStore('characters').put(character);
    await wrapTransaction(tx);
  });
}

export async function deleteCharacter(id: string): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('characters', 'readwrite');
    tx.objectStore('characters').delete(id);
    await wrapTransaction(tx);
  });
}

export async function listClonedVoices(): Promise<ClonedVoice[]> {
  const db = await openDb();
  const rows = await wrapRequest(
    db.transaction('clonedVoices').objectStore('clonedVoices').getAll() as IDBRequest<ClonedVoice[]>,
  );
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getClonedVoice(id: string): Promise<ClonedVoice | undefined> {
  const db = await openDb();
  return wrapRequest<ClonedVoice | undefined>(
    db.transaction('clonedVoices').objectStore('clonedVoices').get(id) as IDBRequest<
      ClonedVoice | undefined
    >,
  );
}

export async function putClonedVoice(voice: ClonedVoice): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('clonedVoices', 'readwrite');
    tx.objectStore('clonedVoices').put(voice);
    await wrapTransaction(tx);
  });
}

export async function deleteClonedVoice(id: string): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('clonedVoices', 'readwrite');
    tx.objectStore('clonedVoices').delete(id);
    await wrapTransaction(tx);
  });
}

export async function getAudioCache(key: string): Promise<AudioCacheEntry | undefined> {
  const db = await openDb();
  return wrapRequest<AudioCacheEntry | undefined>(
    db.transaction('audioCache').objectStore('audioCache').get(key) as IDBRequest<
      AudioCacheEntry | undefined
    >,
  );
}

// ---------------------------------------------------------------------------
// AI 阅读历史（aiHistory，keyPath: bookId）
// ---------------------------------------------------------------------------

export interface AiHistoryRecord {
  bookId: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  updatedAt: number;
}

export async function getAiHistory(bookId: string): Promise<AiHistoryRecord | undefined> {
  const db = await openDb();
  return wrapRequest<AiHistoryRecord | undefined>(
    db.transaction('aiHistory').objectStore('aiHistory').get(bookId) as IDBRequest<
      AiHistoryRecord | undefined
    >,
  );
}

export async function putAiHistory(record: AiHistoryRecord): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction('aiHistory', 'readwrite');
    tx.objectStore('aiHistory').put(record);
    await wrapTransaction(tx);
  });
}

export async function putAudioCache(entry: AudioCacheEntry): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('audioCache', 'readwrite');
  tx.objectStore('audioCache').put(entry);
  await wrapTransaction(tx);
}

// ---------------------------------------------------------------------------
// 存储统计与清理
// ---------------------------------------------------------------------------

const STORE_NAMES: readonly StoreName[] = [
  'books',
  'chapters',
  'characters',
  'clonedVoices',
  'audioCache',
  'aiHistory',
];

export async function getStoreStats(): Promise<StoreStat[]> {
  const db = await openDb();
  return Promise.all(
    STORE_NAMES.map(async (name) => ({
      name,
      count: await wrapRequest(db.transaction(name).objectStore(name).count()),
    })),
  );
}

/** 统计 IndexedDB 音频缓存总字节数（游标逐条累加 sizeBytes，避免一次拉起全部 Blob） */
export async function getAudioCacheTotalBytes(): Promise<number> {
  const db = await openDb();
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction('audioCache', 'readonly');
    const req = tx.objectStore('audioCache').openCursor();
    let total = 0;
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(total);
        return;
      }
      const entry = cursor.value as Partial<AudioCacheEntry> | undefined;
      const size =
        typeof entry?.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes)
          ? entry.sizeBytes
          : entry?.blob?.size ?? 0;
      total += Math.max(0, size);
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error('统计音频缓存大小失败'));
  });
}

export async function clearAudioCache(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('audioCache', 'readwrite');
  tx.objectStore('audioCache').clear();
  await wrapTransaction(tx);
}

export async function clearAudioCacheByBook(bookId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('audioCache', 'readwrite');
  await deleteByIndex(tx.objectStore('audioCache').index('by_bookId'), bookId);
  await wrapTransaction(tx);
}

export async function clearAllStores(): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction([...STORE_NAMES], 'readwrite');
    for (const name of STORE_NAMES) tx.objectStore(name).clear();
    await wrapTransaction(tx);
  });
}

// ---------------------------------------------------------------------------
// 备份与恢复（不含可重新合成的 audioCache 音频缓存）
// ---------------------------------------------------------------------------

export interface BackupDbSnapshot {
  books: Book[];
  chapters: Chapter[];
  characters: CharacterProfile[];
  clonedVoices: ClonedVoice[];
  aiHistory: AiHistoryRecord[];
}

export interface BookBackupBundle {
  book: Book;
  chapters: Chapter[];
  characters: CharacterProfile[];
  aiHistory?: AiHistoryRecord;
}

/** 增量备份专用：按单本书读取其元数据、章节、角色与 AI 历史，避免高频整库 getAll() */
export async function readBookBackupBundle(bookId: string): Promise<BookBackupBundle | null> {
  const db = await openDb();
  const tx = db.transaction(['books', 'chapters', 'characters', 'aiHistory'], 'readonly');
  const [book, chapters, characters, aiHistory] = await Promise.all([
    wrapRequest<Book | undefined>(tx.objectStore('books').get(bookId) as IDBRequest<Book | undefined>),
    wrapRequest<Chapter[]>(tx.objectStore('chapters').index('by_bookId').getAll(bookId) as IDBRequest<Chapter[]>),
    wrapRequest<CharacterProfile[]>(
      tx.objectStore('characters').index('by_bookId').getAll(bookId) as IDBRequest<CharacterProfile[]>,
    ),
    wrapRequest<AiHistoryRecord | undefined>(
      tx.objectStore('aiHistory').get(bookId) as IDBRequest<AiHistoryRecord | undefined>,
    ),
  ]);
  if (!book) return null;
  return {
    book,
    chapters: chapters.sort((a, b) => a.index - b.index),
    characters: characters.sort((a, b) => a.colorIndex - b.colorIndex),
    aiHistory: aiHistory ?? undefined,
  };
}

export async function exportBackupDbSnapshot(): Promise<BackupDbSnapshot> {
  const db = await openDb();
  const tx = db.transaction(['books', 'chapters', 'characters', 'clonedVoices', 'aiHistory'], 'readonly');
  const [books, chapters, characters, clonedVoices, aiHistory] = await Promise.all([
    wrapRequest(tx.objectStore('books').getAll() as IDBRequest<Book[]>),
    wrapRequest(tx.objectStore('chapters').getAll() as IDBRequest<Chapter[]>),
    wrapRequest(tx.objectStore('characters').getAll() as IDBRequest<CharacterProfile[]>),
    wrapRequest(tx.objectStore('clonedVoices').getAll() as IDBRequest<ClonedVoice[]>),
    wrapRequest(tx.objectStore('aiHistory').getAll() as IDBRequest<AiHistoryRecord[]>),
  ]);
  return { books, chapters, characters, clonedVoices, aiHistory };
}

/**
 * 合并导入外部备份数据（按主键 upsert，保留本机既有书籍与音频缓存）。
 * 适用于用户手动从文件补充导入；完整灾难恢复请使用 {@link restoreExactSnapshot}。
 */
export async function mergeBackupSnapshot(snapshot: BackupDbSnapshot): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction(
      ['books', 'chapters', 'characters', 'clonedVoices', 'aiHistory'],
      'readwrite',
    );
    const booksStore = tx.objectStore('books');
    const chaptersStore = tx.objectStore('chapters');
    const charactersStore = tx.objectStore('characters');
    const voicesStore = tx.objectStore('clonedVoices');
    const historyStore = tx.objectStore('aiHistory');

    for (const book of snapshot.books) booksStore.put(book);
    for (const chapter of snapshot.chapters) chaptersStore.put(chapter);
    for (const character of snapshot.characters) charactersStore.put(character);
    for (const voice of snapshot.clonedVoices) voicesStore.put(voice);
    for (const history of snapshot.aiHistory) historyStore.put(history);

    await wrapTransaction(tx);
  });
}

/** 兼容既有调用方（backup.ts 等）的合并导入别名 */
export const importBackupDbSnapshot = mergeBackupSnapshot;

/**
 * 精确灾难恢复：在同一 IndexedDB readwrite 事务内清空并原子替换全部 5 个受保护对象存储
 * （books / chapters / characters / clonedVoices / aiHistory），不触碰可重新生成的 audioCache。
 * 调用方必须先完成解密、完整性校验、停写保护与恢复前快照保存。
 */
export async function restoreExactSnapshot(snapshot: BackupDbSnapshot): Promise<void> {
  return trackDbWrite(async () => {
    const db = await openDb();
    const tx = db.transaction(
      ['books', 'chapters', 'characters', 'clonedVoices', 'aiHistory'],
      'readwrite',
    );
    const booksStore = tx.objectStore('books');
    const chaptersStore = tx.objectStore('chapters');
    const charactersStore = tx.objectStore('characters');
    const voicesStore = tx.objectStore('clonedVoices');
    const historyStore = tx.objectStore('aiHistory');

    booksStore.clear();
    chaptersStore.clear();
    charactersStore.clear();
    voicesStore.clear();
    historyStore.clear();

    for (const book of snapshot.books) booksStore.put(book);
    for (const chapter of snapshot.chapters) chaptersStore.put(chapter);
    for (const character of snapshot.characters) charactersStore.put(character);
    for (const voice of snapshot.clonedVoices) voicesStore.put(voice);
    for (const history of snapshot.aiHistory) historyStore.put(history);

    await wrapTransaction(tx);
  }, true);
}

export type DbIntegrityStatus = 'healthy' | 'empty' | 'partial_missing' | 'read_error';

export interface DbIntegrityReport {
  status: DbIntegrityStatus;
  bookCount: number;
  chapterCount: number;
  characterCount: number;
  clonedVoiceCount: number;
  aiHistoryCount: number;
  bookIds: string[];
  clonedVoiceIds: string[];
  issues: string[];
  errorMessage?: string;
}

/**
 * 数据库启动与备份前完整性自检（P1-4）：
 * 在单一 readonly 事务内读取受保护 5 表，全面校验章节数严格相等、序号连续唯一、
 * 章节/角色归属、台词说话人归属、克隆音色引用、阅读进度范围、AI 解析数与重跑断点。
 */
export async function inspectDatabaseIntegrity(): Promise<DbIntegrityReport> {
  try {
    const db = await openDb();
    const requiredStores: StoreName[] = ['books', 'chapters', 'characters', 'clonedVoices', 'aiHistory'];
    const missingStores = requiredStores.filter((s) => !db.objectStoreNames.contains(s));
    if (missingStores.length > 0) {
      return {
        status: 'read_error',
        bookCount: 0,
        chapterCount: 0,
        characterCount: 0,
        clonedVoiceCount: 0,
        aiHistoryCount: 0,
        bookIds: [],
        clonedVoiceIds: [],
        issues: [`缺少必需的对象存储: ${missingStores.join(', ')}`],
        errorMessage: `对象存储不完整: ${missingStores.join(', ')}`,
      };
    }

    const tx = db.transaction(requiredStores, 'readonly');
    const [books, chapters, characters, clonedVoices, aiHistory] = await Promise.all([
      wrapRequest<Book[]>(tx.objectStore('books').getAll() as IDBRequest<Book[]>),
      wrapRequest<Chapter[]>(tx.objectStore('chapters').getAll() as IDBRequest<Chapter[]>),
      wrapRequest<CharacterProfile[]>(tx.objectStore('characters').getAll() as IDBRequest<CharacterProfile[]>),
      wrapRequest<ClonedVoice[]>(tx.objectStore('clonedVoices').getAll() as IDBRequest<ClonedVoice[]>),
      wrapRequest<AiHistoryRecord[]>(tx.objectStore('aiHistory').getAll() as IDBRequest<AiHistoryRecord[]>),
    ]);

    if (books.length === 0 && chapters.length === 0 && characters.length === 0 && clonedVoices.length === 0) {
      return {
        status: 'empty',
        bookCount: 0,
        chapterCount: 0,
        characterCount: 0,
        clonedVoiceCount: 0,
        aiHistoryCount: aiHistory.length,
        bookIds: [],
        clonedVoiceIds: [],
        issues: [],
      };
    }

    const validation = validateBackupDbSnapshot({
      books,
      chapters,
      characters,
      clonedVoices,
      aiHistory,
    });

    return {
      status: validation.valid ? 'healthy' : 'partial_missing',
      bookCount: books.length,
      chapterCount: chapters.length,
      characterCount: characters.length,
      clonedVoiceCount: clonedVoices.length,
      aiHistoryCount: aiHistory.length,
      bookIds: books.map((b) => b.id),
      clonedVoiceIds: clonedVoices.map((v) => v.id),
      issues: validation.errors,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      status: 'read_error',
      bookCount: 0,
      chapterCount: 0,
      characterCount: 0,
      clonedVoiceCount: 0,
      aiHistoryCount: 0,
      bookIds: [],
      clonedVoiceIds: [],
      issues: [`读取本地数据库失败：${msg}`],
      errorMessage: msg,
    };
  }
}
