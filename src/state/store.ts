/**
 * 轻量响应式状态：极简 store（订阅 + Preact hook），不引入状态管理框架。
 */

import { useEffect, useState } from 'preact/hooks';
import type { Book } from '../types/models';
import { buildBookFromBuffer, type ImportResult } from '../core/bookImporter';
import {
  deleteBook as deleteBookRecord,
  listBooks,
  saveBookWithChapters,
} from '../storage/db';
import { applyTheme, loadSettings, patchSettings } from '../storage/settings';
import { SAMPLE_BOOK_TEXT, SAMPLE_BOOK_TITLE } from '../core/txtParser';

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
  await refreshBooks();
  showToast('已从书架移除', 'success');
}

export function toggleTheme(): void {
  const next = appStore.get().theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  patchSettings({ theme: next });
  appStore.set((prev) => ({ ...prev, theme: next }));
}

/** 应用启动：加载设置 → 应用主题 → 载入书架 */
export async function initApp(): Promise<void> {
  const settings = loadSettings();
  applyTheme(settings.theme);
  appStore.set((prev) => ({ ...prev, theme: settings.theme }));
  await refreshBooks();
}
