import { credentialRef } from '../storage/settings';
import { Capacitor } from '@capacitor/core';
import { annotationDigest } from '../core/annotationJob';
import {
  bookAnnotationPlugin as plugin,
  type NativeAnnotationState as NativeState,
} from '../core/nativeAnnotationPlugin';
import { getBook, getChapter, listChapters, listCharacters } from '../storage/db';
import type { Book, Chapter, CharacterProfile, LlmSettings } from '../types/models';
import type { AiAnnotationProgress } from './aiAnnotation';
import type { WritableStore } from './signal';
import { appStore, showToast } from './store';
import { sanitizeChapterInlineTags } from '../core/aiService';
import { logDiag } from '../core/diagnostics';
import { nowMs, recordPerfSpan } from '../core/perfMonitor';

interface NativeProgressDetail extends Partial<AiAnnotationProgress> {
  lastCompletedChapterId?: string;
}

export const supportsBackgroundAnnotation = Capacitor.getPlatform() === 'android';
let current: NativeState = {};
let revision = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastRefreshedJobId = '';
let lastRefreshedCompleted = -1;
let refreshInFlight = false;
let pendingRefreshRequest: { bookId: string; chapterId?: string; full: boolean } | null = null;
type Progress = WritableStore<AiAnnotationProgress | null>;

function chaptersStructurallyEqual(a: Chapter, b: Chapter): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.aiAnnotated !== b.aiAnnotated ||
    a.aiAnnotationStatus !== b.aiAnnotationStatus ||
    a.aiOmittedDialogues !== b.aiOmittedDialogues ||
    a.aiOmittedDetailed !== b.aiOmittedDetailed ||
    a.lines.length !== b.lines.length
  ) {
    return false;
  }
  for (let i = 0; i < a.lines.length; i += 1) {
    const la = a.lines[i];
    const lb = b.lines[i];
    if (
      la.speakerId !== lb.speakerId ||
      la.styleTag !== lb.styleTag ||
      la.inlineTag !== lb.inlineTag ||
      la.directingHint !== lb.directingHint ||
      la.manualSpeaker !== lb.manualSpeaker ||
      la.manualDirecting !== lb.manualDirecting ||
      la.audioVersion !== lb.audioVersion
    ) {
      return false;
    }
  }
  return true;
}

function charactersStructurallyEqual(
  prev: readonly CharacterProfile[],
  next: readonly CharacterProfile[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.sentenceCount !== b.sentenceCount ||
      a.engine !== b.engine ||
      a.presetVoice !== b.presetVoice ||
      a.clonedVoiceId !== b.clonedVoiceId ||
      a.gender !== b.gender ||
      a.ageGroup !== b.ageGroup ||
      a.aliases.length !== b.aliases.length ||
      a.disambiguationConfirmed !== b.disambiguationConfirmed
    ) {
      return false;
    }
  }
  return true;
}

function mergeBookMetaInList(books: readonly Book[], updated: Book): Book[] {
  let changed = false;
  const next = books.map((item) => {
    if (item.id !== updated.id) return item;
    if (
      item.aiParsedChapters === updated.aiParsedChapters &&
      item.pendingReparse?.completedChapters === updated.pendingReparse?.completedChapters &&
      item.pendingReparse?.remainingChapterIds.length === updated.pendingReparse?.remainingChapterIds.length
    ) {
      return item;
    }
    changed = true;
    return {
      ...item,
      aiParsedChapters: updated.aiParsedChapters,
      ...(updated.pendingReparse ? { pendingReparse: updated.pendingReparse } : { pendingReparse: undefined }),
    };
  });
  return changed ? next : (books as Book[]);
}

/**
 * 增量刷新后台解析结果（RC2 §7）：
 * - 仅更新目标书籍的书架元数据，不重读整库书架；
 * - 非当前打开书籍绝不读取其章节与角色；
 * - 单章完成时仅读取并清洗该 1 章，其余未变章节保持原有对象引用（避免触发无谓消歧计算与重渲染）；
 * - 合并短时间内连续刷新请求，绝不并发叠写。
 */
export async function refreshAnnotationIncremental(
  bookId: string,
  options: { chapterId?: string; full?: boolean } = {},
): Promise<void> {
  if (refreshInFlight) {
    pendingRefreshRequest = {
      bookId,
      chapterId: pendingRefreshRequest?.full || options.full ? undefined : options.chapterId,
      full: Boolean(pendingRefreshRequest?.full || options.full || pendingRefreshRequest?.bookId !== bookId),
    };
    return;
  }
  refreshInFlight = true;
  const t0 = nowMs();
  try {
    const book = await getBook(bookId);
    if (!book) return;

    const isActive = appStore.get().activeBookId === bookId;
    if (!isActive) {
      // 非当前书籍：仅轻量更新书架条目，不读取其章节或角色
      appStore.set((state) => {
        const nextBooks = mergeBookMetaInList(state.books, book);
        return nextBooks === state.books ? state : { ...state, books: nextBooks };
      });
      recordPerfSpan('chapter_refresh', 'bg_refresh_inactive_meta', nowMs() - t0);
      return;
    }

    const stateBefore = appStore.get();
    const canSingleChapter =
      !options.full &&
      Boolean(options.chapterId) &&
      stateBefore.activeChapters.length === book.chapterCount;

    let refreshedChapterCount = 0;
    let nextChapters: Chapter[] | null = null;
    const tCharStart = nowMs();
    const freshCharacters = await listCharacters(bookId);
    recordPerfSpan('character_refresh', 'bg_list_characters', nowMs() - tCharStart, {
      characters: freshCharacters.length,
    });

    if (canSingleChapter && options.chapterId) {
      const updatedRaw = await getChapter(options.chapterId);
      if (updatedRaw && updatedRaw.bookId === bookId) {
        const sanitized = sanitizeChapterInlineTags(updatedRaw);
        const idx = stateBefore.activeChapters.findIndex((c) => c.id === sanitized.id);
        if (idx >= 0) {
          const prevChapter = stateBefore.activeChapters[idx];
          if (!chaptersStructurallyEqual(prevChapter, sanitized)) {
            nextChapters = [...stateBefore.activeChapters];
            nextChapters[idx] = sanitized;
            refreshedChapterCount = 1;
          }
        }
      }
    } else {
      const allFresh = await listChapters(bookId);
      const prevById = new Map(stateBefore.activeChapters.map((c) => [c.id, c]));
      let anyChapterChanged = allFresh.length !== stateBefore.activeChapters.length;
      const merged: Chapter[] = new Array(allFresh.length);
      for (let i = 0; i < allFresh.length; i += 1) {
        const fresh = allFresh[i];
        const prev = prevById.get(fresh.id);
        if (prev && chaptersStructurallyEqual(prev, fresh)) {
          merged[i] = prev;
        } else {
          merged[i] = sanitizeChapterInlineTags(fresh);
          anyChapterChanged = true;
          refreshedChapterCount += 1;
        }
      }
      if (anyChapterChanged) {
        nextChapters = merged;
      }
    }

    appStore.set((state) => {
      const nextBooks = mergeBookMetaInList(state.books, book);
      if (state.activeBookId !== bookId || !state.activeBook) {
        return nextBooks === state.books ? state : { ...state, books: nextBooks };
      }
      const charsChanged = !charactersStructurallyEqual(state.characters, freshCharacters);
      const activeBookMetaChanged =
        state.activeBook.aiParsedChapters !== book.aiParsedChapters ||
        state.activeBook.pendingReparse?.completedChapters !== book.pendingReparse?.completedChapters ||
        state.activeBook.pendingReparse?.remainingChapterIds.length !==
          book.pendingReparse?.remainingChapterIds.length;
      if (!nextChapters && !charsChanged && !activeBookMetaChanged && nextBooks === state.books) {
        return state;
      }
      const nextActiveBook: Book = activeBookMetaChanged
        ? {
            ...state.activeBook,
            aiParsedChapters: book.aiParsedChapters,
            ...(book.pendingReparse
              ? { pendingReparse: book.pendingReparse }
              : { pendingReparse: undefined }),
          }
        : state.activeBook;
      return {
        ...state,
        books: nextBooks,
        activeBook: nextActiveBook,
        activeChapters: nextChapters ?? state.activeChapters,
        characters: charsChanged ? freshCharacters : state.characters,
      };
    });
    recordPerfSpan('chapter_refresh', canSingleChapter ? 'bg_refresh_single' : 'bg_refresh_diff', nowMs() - t0, {
      changedChapters: refreshedChapterCount,
      characters: freshCharacters.length,
    });
  } finally {
    refreshInFlight = false;
    const queued = pendingRefreshRequest;
    pendingRefreshRequest = null;
    if (queued) {
      void refreshAnnotationIncremental(queued.bookId, {
        chapterId: queued.chapterId,
        full: queued.full,
      });
    }
  }
}

async function publish(state: NativeState, progress: Progress, version: number): Promise<void> {
  const { bookId, id } = state;
  const previous = current;
  if (!bookId || !id) {
    if (!previous.id || !previous.bookId) return;
    const result = await plugin.result({ id: previous.id });
    await refreshAnnotationIncremental(previous.bookId, { full: true });
    if (version !== revision) return;
    current = {};
    lastRefreshedJobId = '';
    lastRefreshedCompleted = -1;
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
  const detail: NativeProgressDetail = JSON.parse(state.progress || '{}');
  const number = detail.currentChapterNumber ?? 0;
  const completedNow = detail.completedChapters ?? 0;
  const isNewJob = lastRefreshedJobId !== id;
  const completedDelta = isNewJob ? completedNow : completedNow - Math.max(0, lastRefreshedCompleted);
  current = state;
  progress.set({
    status: 'running', bookId, bookTitle: book.title, mode: detail.mode ?? 'book',
    detailedDirecting: detail.detailedDirecting ?? book.pendingReparse?.detailedDirecting ?? false,
    isReparse: detail.isReparse ?? false, totalChapters: book.chapterCount,
    completedChapters: completedNow, skippedChapters: 0, partialChapters: 0,
    currentChapterNumber: number, currentChapterTitle: '', bookChapterCount: book.chapterCount,
    remainingChapterIds: book.pendingReparse?.remainingChapterIds ?? [],
    message: detail.retryMessage || (state.waiting ? '等待网络或系统调度，满足条件后自动继续'
      : detail.batchMessage ? detail.batchMessage : number ? `后台解析第 ${number} / ${book.chapterCount} 章…` : '正在准备后台解析…'),
  });
  logDiag('info', 'ai.background.progress', { bookId, chapterNumber: number, waiting: state.waiting });
  // 单纯等待/章节开始进度变动不重读章节与角色；仅在实际新增已完成章节时增量刷新
  if (isNewJob) {
    lastRefreshedJobId = id;
    lastRefreshedCompleted = completedNow;
    if (completedNow > 0) {
      await refreshAnnotationIncremental(bookId, {
        chapterId: detail.lastCompletedChapterId,
        full: completedNow > 1 || !detail.lastCompletedChapterId,
      });
    }
  } else if (completedDelta > 0) {
    lastRefreshedCompleted = completedNow;
    await refreshAnnotationIncremental(bookId, {
      chapterId: completedDelta === 1 ? detail.lastCompletedChapterId : undefined,
      full: completedDelta > 1 || !detail.lastCompletedChapterId,
    });
  }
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
  const ref = credentialRef('llm');
  const digest = await annotationDigest(ref ? { ...llm, apiKey: ref } : llm);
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
