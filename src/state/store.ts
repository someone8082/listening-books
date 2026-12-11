/**
 * 轻量响应式状态：极简 store（订阅 + Preact hook），不引入状态管理框架。
 */

import { useEffect, useState } from 'preact/hooks';
import type { Book, Chapter } from '../types/models';
import { buildBookFromBuffer, type ImportResult } from '../core/bookImporter';
import {
  deleteBook as deleteBookRecord,
  getBook,
  listBooks,
  listChapters,
  saveBookWithChapters,
  updateReadingProgress,
} from '../storage/db';
import { applyTheme, loadSettings, patchSettings } from '../storage/settings';
import { SAMPLE_BOOK_TEXT, SAMPLE_BOOK_TITLE } from '../core/txtParser';
import {
  loadChapter,
  releasePlaybackResources,
  setChapterAdvanceHandler,
  setPlayerNotifier,
  setProgressSink,
} from './player';

export type Unsubscribe = () => void;
export type ToastKind = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  text: string;
  kind: ToastKind;
}

export interface AppState {
  theme: 'dark' | 'light';
  books: Book[];
  booksLoading: boolean;
  toast: Toast | null;
  /** 当前打开的书籍与章节（书 → 本书 → 播放三个 Tab 共用） */
  activeBookId: string | null;
  activeBook: Book | null;
  activeChapters: Chapter[];
  activeChapterIndex: number;
  chaptersLoading: boolean;
}

export interface ReadableStore<T> {
  get(): T;
  subscribe(listener: () => void): Unsubscribe;
}

export interface WritableStore<T> extends ReadableStore<T> {
  set(next: T | ((prev: T) => T)): void;
}

export function createStore<T>(initial: T): WritableStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => value,
    set(next) {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
      if (Object.is(resolved, value)) return;
      value = resolved;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const appStore = createStore<AppState>({
  theme: 'dark',
  books: [],
  booksLoading: true,
  toast: null,
  activeBookId: null,
  activeBook: null,
  activeChapters: [],
  activeChapterIndex: 0,
  chaptersLoading: false,
});

/** Preact 侧订阅 hook */
export function useAppStore<T>(selector: (state: AppState) => T): T {
  const [selected, setSelected] = useState<T>(() => selector(appStore.get()));

  useEffect(() => {
    const sync = (): void => {
      const next = selector(appStore.get());
      setSelected(() => next);
    };
    sync();
    return appStore.subscribe(sync);
    // selector 由调用方以稳定函数传入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return selected;
}

let toastSeq = 0;

export function showToast(text: string, kind: ToastKind = 'info'): void {
  const toast: Toast = { id: (toastSeq += 1), text, kind };
  appStore.set((prev) => ({ ...prev, toast }));
  const currentId = toast.id;
  setTimeout(() => {
    appStore.set((prev) => (prev.toast?.id === currentId ? { ...prev, toast: null } : prev));
  }, 3200);
}

export function dismissToast(): void {
  appStore.set((prev) => ({ ...prev, toast: null }));
}

export async function refreshBooks(): Promise<void> {
  appStore.set((prev) => ({ ...prev, booksLoading: true }));
  try {
    const books = await listBooks();
    appStore.set((prev) => ({ ...prev, books, booksLoading: false }));
  } catch (error) {
    appStore.set((prev) => ({ ...prev, booksLoading: false }));
    showToast(error instanceof Error ? error.message : '读取书架失败', 'error');
  }
}

async function persistImport(result: ImportResult): Promise<void> {
  await saveBookWithChapters(result.book, result.chapters);
  await refreshBooks();
}

export async function importBookFile(file: File): Promise<Book> {
  const name = file.name ?? '';
  if (!/\.txt$/i.test(name)) {
    throw new Error('目前仅支持 .txt 文本文件');
  }
  if (file.size === 0) {
    throw new Error('文件为空，请换一个有效的 TXT 文件');
  }

  const buffer = await file.arrayBuffer();
  const result = buildBookFromBuffer(buffer, name);
  await persistImport(result);
  showToast(
    `已导入《${result.book.title}》· ${result.book.chapterCount} 章 · ${result.book.totalChars} 字`,
    'success',
  );
  return result.book;
}

export async function importSampleBook(): Promise<Book> {
  const buffer = new TextEncoder().encode(SAMPLE_BOOK_TEXT).buffer as ArrayBuffer;
  const result = buildBookFromBuffer(buffer, `${SAMPLE_BOOK_TITLE}.txt`);
  await persistImport(result);
  showToast(`示例小说已加入书架 · ${result.book.chapterCount} 章`, 'success');
  return result.book;
}

export async function removeBook(bookId: string): Promise<void> {
  await deleteBookRecord(bookId);
  if (appStore.get().activeBookId === bookId) {
    clearActiveBook();
    releasePlaybackResources();
  }
  await refreshBooks();
  showToast('已从书架移除', 'success');
}

// ---------------------------------------------------------------------------
// 当前书籍 / 章节
// ---------------------------------------------------------------------------

export function clearActiveBook(): void {
  appStore.set((prev) => ({
    ...prev,
    activeBookId: null,
    activeBook: null,
    activeChapters: [],
    activeChapterIndex: 0,
  }));
}

/** 打开一本书：读取章节列表，并把句游标同步给播放引擎 */
export async function openBook(bookId: string, chapterIndex?: number): Promise<void> {
  appStore.set((prev) => ({ ...prev, chaptersLoading: true }));
  try {
    const book = await getBook(bookId);
    if (!book) throw new Error('这本书已不在书架中');
    const chapters = await listChapters(bookId);
    if (chapters.length === 0) throw new Error('这本书没有可朗读的章节');

    const targetIndex = Math.min(
      Math.max(0, chapterIndex ?? book.lastChapterIndex),
      chapters.length - 1,
    );
    const target = chapters[targetIndex];
    if (!target) throw new Error('章节索引超出范围');

    loadChapter(target, chapterIndex == null ? book.lastLineIndex : 0);

    appStore.set((prev) => ({
      ...prev,
      activeBookId: bookId,
      activeBook: book,
      activeChapters: chapters,
      activeChapterIndex: targetIndex,
      chaptersLoading: false,
    }));
  } catch (error) {
    appStore.set((prev) => ({ ...prev, chaptersLoading: false }));
    showToast(error instanceof Error ? error.message : '打开书籍失败', 'error');
  }
}

/** 切换到指定章节：从头开始朗读，并记住阅读进度 */
export async function selectChapter(index: number): Promise<void> {
  const { activeChapters, activeBookId } = appStore.get();
  const chapter = activeChapters[index];
  if (!chapter) return;

  loadChapter(chapter, 0);
  appStore.set((prev) => ({ ...prev, activeChapterIndex: index }));

  if (!activeBookId) return;
  try {
    await updateReadingProgress(activeBookId, index, 0);
    const book = await getBook(activeBookId);
    if (book) appStore.set((prev) => ({ ...prev, activeBook: book }));
    await refreshBooks();
  } catch {
    // 进度落库失败不影响朗读
  }
}

/**
 * 继续上次的位置朗读：保留 lastLineIndex，不重置到第 1 句。
 * 与 selectChapter（点击章节 = 从本章第 1 句开始）区分开。
 */
export function resumeFromProgress(): void {
  const { activeBook, activeChapters, activeChapterIndex } = appStore.get();
  if (!activeBook || activeChapters.length === 0) return;

  const index = Math.min(Math.max(0, activeBook.lastChapterIndex), activeChapters.length - 1);
  const chapter = activeChapters[index];
  if (!chapter) return;

  if (index !== activeChapterIndex) {
    appStore.set((prev) => ({ ...prev, activeChapterIndex: index }));
  }
  loadChapter(chapter, activeBook.lastLineIndex);
}

/** 播放器回调：把「当前章节 + 句号」落盘，并同步内存中的 Book 进度 */
async function persistPlaybackProgress(chapterId: string, lineIndex: number): Promise<void> {
  const state = appStore.get();
  const bookId = state.activeBookId;
  if (!bookId) return;

  const chapter = state.activeChapters.find((item) => item.id === chapterId);
  const chapterIndex = chapter?.index ?? state.activeChapterIndex;

  try {
    await updateReadingProgress(bookId, chapterIndex, lineIndex);
    appStore.set((prev) => {
      const book = prev.activeBook;
      if (!book || book.id !== bookId) return prev;
      if (book.lastChapterIndex === chapterIndex && book.lastLineIndex === lineIndex) return prev;
      return { ...prev, activeBook: { ...book, lastChapterIndex: chapterIndex, lastLineIndex: lineIndex } };
    });
  } catch {
    // 存储失败不打断播放
  }
}

export function toggleTheme(): void {
  const next = appStore.get().theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  patchSettings({ theme: next });
  appStore.set((prev) => ({ ...prev, theme: next }));
}

/** 应用启动：加载设置 → 应用主题 → 载入书架 → 接线播放器 */
export async function initApp(): Promise<void> {
  setPlayerNotifier((text, kind) => showToast(text, kind ?? 'info'));
  setProgressSink((chapterId, lineIndex) => {
    void persistPlaybackProgress(chapterId, lineIndex);
  });
  setChapterAdvanceHandler(async () => {
    const { activeChapters, activeChapterIndex } = appStore.get();
    const nextIndex = activeChapterIndex + 1;
    const next = activeChapters[nextIndex];
    if (!next) return null;
    appStore.set((prev) => ({ ...prev, activeChapterIndex: nextIndex }));
    return { chapter: next, index: nextIndex };
  });

  const settings = loadSettings();
  applyTheme(settings.theme);
  appStore.set((prev) => ({ ...prev, theme: settings.theme }));
  await refreshBooks();
}
