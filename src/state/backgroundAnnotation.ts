import { Capacitor, registerPlugin } from '@capacitor/core';
import { annotationDigest, type AnnotationJob } from '../core/annotationJob';
import { getBook, listChapters, listCharacters } from '../storage/db';
import type { LlmSettings } from '../types/models';
import type { AiAnnotationProgress } from './aiAnnotation';
import type { WritableStore } from './signal';
import { appStore, refreshBooks, showToast } from './store';
import { sanitizeChapterInlineTags } from '../core/aiService';
import { logDiag } from '../core/diagnostics';

interface NativeState {
  id?: string;
  bookId?: string;
  progress?: string;
  waiting?: boolean;
}

interface NativeAnnotation {
  start(job: AnnotationJob): Promise<NativeState>;
  status(): Promise<NativeState>;
  pause(params: { id: string }): Promise<void>;
  result(params: { id: string }): Promise<{ message?: string; completed?: boolean }>;
}

const plugin = registerPlugin<NativeAnnotation>('BookAnnotation');
export const supportsBackgroundAnnotation = Capacitor.getPlatform() === 'android';
let current: NativeState = {};
let revision = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
type Progress = WritableStore<AiAnnotationProgress | null>;

async function refreshAnnotation(bookId: string): Promise<void> {
  await refreshBooks();
  if (appStore.get().activeBookId !== bookId) return;
  const [book, chapters, characters] = await Promise.all([
    getBook(bookId), listChapters(bookId), listCharacters(bookId),
  ]);
  if (!book) return;
  appStore.set((state) => state.activeBookId !== bookId || !state.activeBook ? state : {
    ...state,
    activeBook: { ...state.activeBook, pendingReparse: book.pendingReparse, aiParsedChapters: book.aiParsedChapters },
    activeChapters: chapters.map(sanitizeChapterInlineTags),
    characters,
  });
}

async function publish(state: NativeState, progress: Progress, version: number): Promise<void> {
  const { bookId, id } = state;
  const previous = current;
  if (!bookId || !id) {
    if (!previous.id || !previous.bookId) return;
    const result = await plugin.result({ id: previous.id });
    await refreshAnnotation(previous.bookId);
    if (version !== revision) return;
    current = {};
    const message = result.message || '已暂停解析，已完成章节已保存';
    progress.set((old) => old && old.bookId === previous.bookId
      ? { ...old, status: result.completed ? 'done' : 'paused', message } : old);
    logDiag('info', 'ai.background.end', { bookId: previous.bookId });
    if (appStore.get().activeBookId === previous.bookId) showToast(message, 'info');
    return;
  }
  if (previous.id === id && previous.progress === state.progress && previous.waiting === state.waiting) return;
  const book = await getBook(bookId);
  if (!book || version !== revision) return;
  const detail: Partial<AiAnnotationProgress> = JSON.parse(state.progress || '{}');
  const number = detail.currentChapterNumber ?? 0;
  current = state;
  progress.set({
    status: 'running', bookId, bookTitle: book.title, mode: detail.mode ?? 'book',
    detailedDirecting: detail.detailedDirecting ?? book.pendingReparse?.detailedDirecting ?? false,
    isReparse: detail.isReparse ?? false, totalChapters: book.chapterCount,
    completedChapters: detail.completedChapters ?? 0, skippedChapters: 0, partialChapters: 0,
    currentChapterNumber: number, currentChapterTitle: '', bookChapterCount: book.chapterCount,
    remainingChapterIds: book.pendingReparse?.remainingChapterIds ?? [],
    message: state.waiting ? '等待网络或系统调度，满足条件后自动继续'
      : number ? `后台解析第 ${number} / ${book.chapterCount} 章…` : '正在准备后台解析…',
  });
  logDiag('info', 'ai.background.progress', { bookId, chapterNumber: number, waiting: state.waiting });
  await refreshAnnotation(bookId);
}

export async function syncBackgroundAnnotation(progress: Progress): Promise<void> {
  if (!supportsBackgroundAnnotation) return;
  clearTimeout(timer);
  const version = ++revision;
  let failed = false;
  try {
    const state = await plugin.status();
    if (version === revision) await publish(state, progress, version);
  } catch {
    failed = true;
    logDiag('warn', 'ai.background.sync_failed');
  } finally {
    if (version === revision && (current.id || failed)) {
      timer = setTimeout(() => void syncBackgroundAnnotation(progress), failed ? 5000 : 2000);
    }
  }
}

export async function enqueueAnnotation(
  progress: Progress, bookId: string, chapterId: string | undefined, detailed: boolean,
  llm: LlmSettings, signal: AbortSignal,
): Promise<void> {
  if (new URL(llm.baseUrl).protocol !== 'https:') throw new Error('后台解析需要 HTTPS 端点');
  const digest = await annotationDigest(llm);
  signal.throwIfAborted();
  const state = await plugin.start({ bookId, chapterId, detailed, digest });
  if (state.id && state.bookId === bookId) current = { id: state.id, bookId, progress: 'initializing' };
  if (state.bookId === bookId && state.id && signal.aborted) await plugin.pause({ id: state.id });
  await syncBackgroundAnnotation(progress);
}

export async function pauseBackgroundAnnotation(progress: Progress, bookId?: string): Promise<void> {
  if (!supportsBackgroundAnnotation) return;
  const state = await plugin.status();
  if (state.id && (!bookId || bookId === state.bookId)) await plugin.pause({ id: state.id });
  await syncBackgroundAnnotation(progress);
}
