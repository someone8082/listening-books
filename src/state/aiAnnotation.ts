import { formatTaskRate } from '../core/exportQueue';
/**
 * 应用级 AI 角色解析队列（单章 / 全书续跑 / 重跑全书续跑）
 *
 * 设计要点：
 * - 驻留应用级内存而非页面组件 state：切换「本书 / 播放 / 设置 / 书架」Tab 时不中断任务、不丢失进度、取消按钮与精标勾选状态。
 * - 任务启动时绑定 LLM 端点/模型/Key 快照：运行期间若用户在设置页更改 LLM 配置，绝不自动把后续章节书稿发往新端点，
 *   而是保存已完成章并暂停任务，等用户明确确认后以新配置续跑。
 * - 全书重跑断点按 bookId 持久化在 IndexedDB `Book.pendingReparse` 内：
 *   1. 多本书各自隔离（切去重跑 B 书绝不覆盖或清空 A 书的断点）；
 *   2. 每章落盘与从 `remainingChapterIds` 剔除该章在同一个 IndexedDB 事务内原子完成，
 *      不依赖 localStorage，进程任意时刻中止或重启都不会重复请求已提交章节；
 *   3. 续跑严格沿用本轮断点记录的 `detailedDirecting` 模式，并同步回显界面勾选框，避免重启后退化为普通模式。
 * - 删书时通过钩子立即取消并等待该书任务退出；落盘单事务校验书仍存在，绝不残留孤儿章节或角色。
 */

import type { BookPendingReparse, Chapter, CharacterProfile, LlmSettings } from '../types/models';
import { annotationDigest } from '../core/annotationJob';
import { annotateChapter, type LlmDeps } from '../core/aiService';
import { logDiag } from '../core/diagnostics';
import { normalizeBaseUrl } from '../core/httpClient';
import { getBook, listChapters, listCharacters } from '../storage/db';
import { createStore } from './signal';
import { enqueueAnnotation, pauseBackgroundAnnotation, supportsBackgroundAnnotation } from './backgroundAnnotation';
import {
  appStore,
  applyAnnotation,
  registerBeforeRemoveBookHook,
  registerBeforeRestoreHook,
  setBookPendingReparse,
  showToast,
  type ReparseChapterCommit,
} from './store';
import { flushPendingAutoBackup, getRestoreEpoch } from './backupManager';
import { isDbWritesBlocked } from '../storage/db';

export interface AiAnnotationProgress {
  retryMessage?: string;
  batchMessage?: string;
  status: 'running' | 'paused' | 'done' | 'cancelled' | 'error';
  mode: 'chapter' | 'book';
  bookId: string;
  bookTitle: string;
  detailedDirecting: boolean;
  /** 是否属于「重跑全书」轮次 */
  isReparse: boolean;
  totalChapters: number;
  completedChapters: number;
  skippedChapters: number;
  partialChapters: number;
  currentChapterNumber: number;
  currentChapterTitle: string;
  bookChapterCount: number;
  /** 暂停/中断时本轮尚未处理的章节 ID 列表 */
  remainingChapterIds: string[];
  message: string;
}

export const aiAnnotationProgress = createStore<AiAnnotationProgress | null>(null);

/** 应用级「精标导演模式」勾选偏好（切换 Tab 不重置） */
export const aiDetailedDirectingStore = createStore<boolean>(false);

export function setAiDetailedDirecting(enabled: boolean): void {
  aiDetailedDirectingStore.set(enabled);
}

/** 读取指定书籍在 IndexedDB 中持久化的重跑断点（按 bookId 严格隔离） */
export async function getBookPendingReparse(bookId: string): Promise<BookPendingReparse | null> {
  const book = await getBook(bookId);
  const pending = book?.pendingReparse;
  if (!pending || pending.remainingChapterIds.length === 0) return null;
  return pending;
}

/** 放弃指定书籍的未完成重跑断点（不影响原书已落盘标注） */
export async function discardPendingBookReparse(bookId: string): Promise<void> {
  await setBookPendingReparse(bookId, null);
}

/**
 * 判断单章重跑/重试入口是否应使用精标模式：
 * - 若该章是精标漏行导致的未完成状态（aiOmittedDetailed > 0），必须强制使用精标模式重试，
 *   绝不能误走普通模式把纯旁白章按空标注覆盖成 complete；
 * - 若该书当前存在精标重跑断点，同样保持精标模式一致。
 */
export function shouldRetryChapterDetailed(
  chapter: Pick<Chapter, 'aiAnnotationStatus' | 'aiOmittedDetailed'> | null | undefined,
  bookPendingReparse?: BookPendingReparse | null,
): boolean {
  if (chapter?.aiAnnotationStatus === 'partial' && (chapter.aiOmittedDetailed ?? 0) > 0) {
    return true;
  }
  if (
    bookPendingReparse &&
    bookPendingReparse.remainingChapterIds.length > 0 &&
    bookPendingReparse.detailedDirecting
  ) {
    return true;
  }
  return false;
}

interface ActiveAnnotationTask {
  bookId: string;
  controller: AbortController;
  promise: Promise<void>;
}

let activeTask: ActiveAnnotationTask | null = null;

function clearActiveTask(controller: AbortController): void {
  if (activeTask?.controller === controller) activeTask = null;
}

function hasLlmConfigChanged(bound: LlmSettings, current: LlmSettings): boolean {
  return (
    normalizeBaseUrl(bound.baseUrl) !== normalizeBaseUrl(current.baseUrl) ||
    bound.model.trim() !== current.model.trim() ||
    bound.apiKey.trim() !== current.apiKey.trim()
  );
}

function captureBoundLlm(): LlmSettings | null {
  const llm = appStore.get().settings.llm;
  if (!llm.apiKey.trim() || !llm.baseUrl.trim() || !llm.model.trim()) {
    showToast('请先在设置页填写 AI 解析模型（LLM）', 'error');
    return null;
  }
  return { ...llm };
}

async function loadLatestChapters(bookId: string): Promise<Chapter[]> {
  const state = appStore.get();
  if (state.activeBookId === bookId && state.activeChapters.length > 0) {
    return state.activeChapters;
  }
  return listChapters(bookId);
}

async function loadLatestCharacters(bookId: string): Promise<CharacterProfile[]> {
  const state = appStore.get();
  if (state.activeBookId === bookId && state.characters.length > 0) {
    return state.characters;
  }
  return listCharacters(bookId);
}

async function runSingleChapter(
  bookId: string,
  chapter: Chapter,
  boundLlm: LlmSettings,
  detailedDirecting: boolean,
  signal: AbortSignal,
  deps?: LlmDeps,
  reparseCommit?: ReparseChapterCommit,
): Promise<{
  partial: boolean;
  omittedDialogueCount: number;
  omittedDetailedCount: number;
  incompleteDetailed?: boolean;
  bookDeleted?: boolean;
  restoreStale?: boolean;
}> {
  const startEpoch = getRestoreEpoch();
  const liveCharacters = await loadLatestCharacters(bookId);
  const started = Date.now();
  const result = await annotateChapter(
    boundLlm,
    {
      lines: chapter.lines.map((l) => l.text),
      onBatchProgress: (done, total) => {
        if (signal.aborted) return;
        const message = `第 ${chapter.index + 1} 章 · 本章已处理 ${done}/${total} 句` +
          (done === total ? ' · 正在校验' : formatTaskRate(done, total, Date.now() - started));
        aiAnnotationProgress.set(old => old?.bookId === bookId && old.status === 'running'
          ? { ...old, message, batchMessage: message, retryMessage: undefined } : old);
      },
      lineIsDialogue: chapter.lines.map((l) => l.isDialogue),
      manualSpeakerFlags: chapter.lines.map((l) => Boolean(l.manualSpeaker)),
      // 读实时角色表（含别名与性别年龄），避免全书连跑沿用旧闭包导致角色分裂或性别漂移
      knownNames: liveCharacters.map((c) => c.name),
      knownCharacters: liveCharacters
        .filter((c) => !c.isNarrator)
        .map((c) => ({
          name: c.name,
          aliases: c.aliases,
          gender: c.gender,
          ageGroup: c.ageGroup,
        })),
      detailedDirecting,
      signal,
    },
    {
      ...deps,
      annotationRetry: {
        scope: await annotationDigest(boundLlm),
        notify: (message) => {
          if (!signal.aborted) aiAnnotationProgress.set(old => old?.bookId === bookId && old.status === 'running'
            ? { ...old, message, retryMessage: message } : old);
        },
      },
    },
  );
  if (signal.aborted || isDbWritesBlocked() || getRestoreEpoch() !== startEpoch) {
    logDiag('info', 'ai.annotate.discarded_after_restore', { bookId, chapterId: chapter.id });
    return {
      partial: false,
      omittedDialogueCount: 0,
      omittedDetailedCount: 0,
      restoreStale: true,
    };
  }
  return applyAnnotation(bookId, chapter.id, result, reparseCommit);
}

export function isAiAnnotationRunning(): boolean {
  return activeTask !== null || aiAnnotationProgress.get()?.status === 'running';
}

export function cancelAiAnnotation(bookId?: string): void {
  if (supportsBackgroundAnnotation) {
    void pauseBackgroundAnnotation(aiAnnotationProgress, bookId)
      .catch(() => showToast('未能确认暂停，请重试', 'error'));
  }
  if (!activeTask) return;
  if (bookId && activeTask.bookId !== bookId) return;
  if (!activeTask.controller.signal.aborted) {
    activeTask.controller.abort('用户手动取消 AI 解析');
  }
}

/** 取消并等待目标书籍的 AI 解析任务彻底退出（供删书流程调用，删书事务会自动一并删除该书断点） */
export async function stopAiAnnotationAndWait(bookId?: string, reason = '书籍已删除'): Promise<void> {
  if (supportsBackgroundAnnotation) await pauseBackgroundAnnotation(aiAnnotationProgress, bookId);
  const task = activeTask;
  if (!task) return;
  if (bookId && task.bookId !== bookId) return;
  if (!task.controller.signal.aborted) {
    task.controller.abort(reason);
  }
  try {
    await task.promise;
  } catch {
    // 退出等待不向上抛错
  }
}

registerBeforeRemoveBookHook((bookId) => stopAiAnnotationAndWait(bookId));
registerBeforeRestoreHook(() => stopAiAnnotationAndWait());

export interface AnnotateChapterTaskOptions {
  bookId: string;
  bookTitle: string;
  chapterIndex: number;
  detailedDirecting?: boolean;
  deps?: LlmDeps;
}

/** 解析单个章节（挂在应用级状态，切换 Tab 不丢失状态且阻止并发冲突） */
export function startAnnotateChapter(options: AnnotateChapterTaskOptions): Promise<void> {
  if (supportsBackgroundAnnotation && aiAnnotationProgress.get()?.status === 'running') return Promise.resolve();
  if (activeTask) {
    showToast('已有 AI 解析任务正在进行，请先等待或取消', 'info');
    return activeTask.promise;
  }
  const boundLlm = captureBoundLlm();
  if (!boundLlm) return Promise.resolve();

  const detailedDirecting = options.detailedDirecting ?? aiDetailedDirectingStore.get();
  const controller = new AbortController();
  const promise = (async () => {
    try {
      const chapters = await loadLatestChapters(options.bookId);
      const chapter = chapters[options.chapterIndex];
      if (!chapter) {
        showToast('未找到要解析的章节', 'error');
        return;
      }
      const chNum = options.chapterIndex + 1;
      if (supportsBackgroundAnnotation && !options.deps) {
        await enqueueAnnotation(aiAnnotationProgress, options.bookId, chapter.id, detailedDirecting, boundLlm, controller.signal);
        return;
      }
      aiAnnotationProgress.set({
        status: 'running',
        mode: 'chapter',
        bookId: options.bookId,
        bookTitle: options.bookTitle,
        detailedDirecting,
        isReparse: false,
        totalChapters: 1,
        completedChapters: 0,
        skippedChapters: 0,
        partialChapters: 0,
        currentChapterNumber: chNum,
        currentChapterTitle: chapter.title,
        bookChapterCount: chapters.length,
        remainingChapterIds: [chapter.id],
        message: `AI 解析第 ${chNum} 章《${chapter.title}》…`,
      });

      const savedPending = await getBookPendingReparse(options.bookId);
      const satisfiesPendingMode =
        savedPending !== null &&
        (savedPending.detailedDirecting === detailedDirecting ||
          (savedPending.kind === 'parse' && !savedPending.detailedDirecting && detailedDirecting));
      const chapterReparseCommit: ReparseChapterCommit | undefined =
        savedPending && satisfiesPendingMode && savedPending.remainingChapterIds.includes(chapter.id)
          ? { currentPending: savedPending, chapterId: chapter.id }
          : undefined;

      const outcome = await runSingleChapter(
        options.bookId,
        chapter,
        boundLlm,
        detailedDirecting,
        controller.signal,
        options.deps,
        chapterReparseCommit,
      );
      if (outcome.bookDeleted) {
        const msg = '书籍已删除，已终止本章解析';
        aiAnnotationProgress.set({
          status: 'cancelled',
          mode: 'chapter',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse: false,
          totalChapters: 1,
          completedChapters: 0,
          skippedChapters: 0,
          partialChapters: 0,
          currentChapterNumber: chNum,
          currentChapterTitle: chapter.title,
          bookChapterCount: chapters.length,
          remainingChapterIds: [],
          message: msg,
        });
        return;
      }
      const msg = outcome.partial
        ? outcome.omittedDialogueCount > 0
          ? `第 ${chNum} 章部分解析（仍有 ${outcome.omittedDialogueCount} 句对白未归属，已保留原说话人，可重试）`
          : `第 ${chNum} 章精标未完成（漏标 ${outcome.omittedDetailedCount} 句，已保留漏标行原数据，可重试）`
        : `已解析第 ${chNum} 章`;
      aiAnnotationProgress.set({
        status: 'done',
        mode: 'chapter',
        bookId: options.bookId,
        bookTitle: options.bookTitle,
        detailedDirecting,
        isReparse: false,
        totalChapters: 1,
        completedChapters: 1,
        skippedChapters: 0,
        partialChapters: outcome.partial ? 1 : 0,
        currentChapterNumber: chNum,
        currentChapterTitle: chapter.title,
        bookChapterCount: chapters.length,
        remainingChapterIds: [],
        message: msg,
      });
      showToast(msg, outcome.partial ? 'info' : 'success');
    } catch (error) {
      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        const msg = deleted ? '书籍已删除，已终止本章解析' : '已取消本章 AI 解析';
        aiAnnotationProgress.set({
          status: 'cancelled',
          mode: 'chapter',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse: false,
          totalChapters: 1,
          completedChapters: 0,
          skippedChapters: 0,
          partialChapters: 0,
          currentChapterNumber: options.chapterIndex + 1,
          currentChapterTitle: '',
          bookChapterCount: 0,
          remainingChapterIds: [],
          message: msg,
        });
        if (!deleted) showToast(msg, 'info');
      } else {
        const msg = error instanceof Error ? error.message : 'AI 解析失败';
        aiAnnotationProgress.set({
          status: 'error',
          mode: 'chapter',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse: false,
          totalChapters: 1,
          completedChapters: 0,
          skippedChapters: 0,
          partialChapters: 0,
          currentChapterNumber: options.chapterIndex + 1,
          currentChapterTitle: '',
          bookChapterCount: 0,
          remainingChapterIds: [],
          message: msg,
        });
        showToast(msg, 'error');
      }
    } finally {
      clearActiveTask(controller);
    }
  })();

  activeTask = { bookId: options.bookId, controller, promise };
  return promise;
}

export interface AnnotateBookTaskOptions {
  bookId: string;
  bookTitle: string;
  detailedDirecting?: boolean;
  /** true 时强制从第 1 章全量重跑，并将本轮断点按 bookId 持久化在 IndexedDB 供暂停后续跑 */
  forceReparseAll?: boolean;
  /** true 时从该书在 IndexedDB 持久化的重跑断点继续，强制沿用本轮保存的 detailedDirecting 模式 */
  resumeReparse?: boolean;
  deps?: LlmDeps;
}

/** 从暂停/中断的全书重跑断点继续处理剩余章节（自动沿用本轮保存的精标/普通模式，不读取当前复选框） */
export function resumeBookReparse(
  options: Omit<AnnotateBookTaskOptions, 'forceReparseAll' | 'resumeReparse' | 'detailedDirecting'>,
): Promise<void> {
  return startAnnotateBook({ ...options, resumeReparse: true });
}

/** 解析全书（绑定启动时 LLM 快照、切页不断、删书不回写；重跑断点与章节标注在同一 IndexedDB 事务内原子更新） */
export function startAnnotateBook(options: AnnotateBookTaskOptions): Promise<void> {
  if (supportsBackgroundAnnotation && aiAnnotationProgress.get()?.status === 'running') return Promise.resolve();
  if (activeTask) {
    showToast('已有 AI 解析任务正在进行，请先等待或取消', 'info');
    return activeTask.promise;
  }
  const boundLlm = captureBoundLlm();
  if (!boundLlm) return Promise.resolve();

  const controller = new AbortController();
  const promise = (async () => {
    let detailedDirecting = options.detailedDirecting ?? aiDetailedDirectingStore.get();
    let roundKind: 'parse' | 'reparse' = options.forceReparseAll ? 'reparse' : 'parse';
    let isReparse = roundKind === 'reparse';
    let completed = 0;
    let attempted = 0;
    let baseCompleted = 0;
    let totalInRound = 0;
    let partialChapters = 0;
    let skippedChapters = 0;
    let totalTargets = 0;
    let bookChapterCount = 0;
    let currentChapterNumber = 0;
    let currentChapterTitle = '';
    let remainingIds: string[] = [];

    try {
      const initialChapters = await loadLatestChapters(options.bookId);
      bookChapterCount = initialChapters.length;
      if (bookChapterCount === 0) {
        showToast('本书没有可解析的章节', 'error');
        return;
      }

      const chapterIdSet = new Set(initialChapters.map((c) => c.id));
      let targetChapterIds: string[] = [];

      if (options.resumeReparse) {
        const saved = await getBookPendingReparse(options.bookId);
        if (!saved) {
          showToast('本书没有可继续的解析断点', 'info');
          return;
        }
        // P2：续跑严格沿用本轮断点保存的 kind 与 detailedDirecting，并同步回显界面勾选框，避免重启后退化为普通模式
        roundKind = saved.kind ?? 'reparse';
        isReparse = roundKind === 'reparse';
        detailedDirecting = saved.detailedDirecting;
        setAiDetailedDirecting(detailedDirecting);
        targetChapterIds = saved.remainingChapterIds.filter((id) => chapterIdSet.has(id));
        baseCompleted = saved.completedChapters;
        totalInRound = Math.max(saved.totalChapters, baseCompleted + targetChapterIds.length);
        skippedChapters = Math.max(0, bookChapterCount - targetChapterIds.length);
      } else if (options.forceReparseAll) {
        roundKind = 'reparse';
        isReparse = true;
        targetChapterIds = initialChapters.map((c) => c.id);
        baseCompleted = 0;
        totalInRound = targetChapterIds.length;
        skippedChapters = 0;
      } else {
        roundKind = 'parse';
        isReparse = false;
        for (const ch of initialChapters) {
          const isComplete = Boolean(ch.aiAnnotated) && ch.aiAnnotationStatus !== 'partial';
          if (isComplete) {
            skippedChapters += 1;
          } else {
            targetChapterIds.push(ch.id);
          }
        }
        baseCompleted = 0;
        totalInRound = targetChapterIds.length;
      }

      totalTargets = targetChapterIds.length;
      remainingIds = [...targetChapterIds];

      if (totalTargets === 0) {
        await setBookPendingReparse(options.bookId, null);
        const msg = `全书 ${bookChapterCount} 章均已解析完成`;
        aiAnnotationProgress.set({
          status: 'done',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse,
          totalChapters: 0,
          completedChapters: 0,
          skippedChapters,
          partialChapters: 0,
          currentChapterNumber: bookChapterCount,
          currentChapterTitle: '',
          bookChapterCount,
          remainingChapterIds: [],
          message: msg,
        });
        showToast(msg, 'success');
        return;
      }

      // 无论是「增量解析全书」还是「全量重跑全书」，启动前都先把本轮断点与精标模式落入该书的 IndexedDB Book 记录：
      // 即使第 1 章尚未完成就被切后台/强退重启，重进后依然保留本轮模式与剩余章节队列。
      const persisted = await setBookPendingReparse(options.bookId, {
        kind: roundKind,
        remainingChapterIds: [...remainingIds],
        totalChapters: totalInRound,
        completedChapters: baseCompleted,
        detailedDirecting,
        updatedAt: Date.now(),
      });
      if (!persisted) {
        controller.abort('书籍已删除');
        return;
      }

      if (supportsBackgroundAnnotation && !options.deps) {
        await enqueueAnnotation(aiAnnotationProgress, options.bookId, undefined, detailedDirecting, boundLlm, controller.signal);
        return;
      }

      logDiag('info', 'ai.annotate.book_start', {
        bookId: options.bookId,
        targets: totalTargets,
        skipped: skippedChapters,
        total: bookChapterCount,
        kind: roundKind,
        reparse: isReparse,
        resumed: Boolean(options.resumeReparse),
        detailed: detailedDirecting,
      });

      const roundLabel = isReparse ? '本轮重跑' : '本轮解析';
      const resumeBtnLabel = `继续本轮${detailedDirecting ? '精标' : '普通'}${isReparse ? '重跑' : '解析'}`;

      for (const chapterId of targetChapterIds) {
        if (controller.signal.aborted) break;

        // P1：启动时已绑定 LLM 端点/模型/Key，若期间用户改了设置则暂停并等待确认，绝不自动把书稿发往新端点
        if (hasLlmConfigChanged(boundLlm, appStore.get().settings.llm)) {
          const remainingCount = remainingIds.length;
          const msg = `检测到 AI 模型/端点设置已变更，已暂停${roundLabel}（本轮已保存 ${completed} 章，剩余 ${remainingCount} 章）；如需改用新配置继续，请点击「${resumeBtnLabel}」。`;
          aiAnnotationProgress.set({
            status: 'paused',
            mode: 'book',
            bookId: options.bookId,
            bookTitle: options.bookTitle,
            detailedDirecting,
            isReparse,
            totalChapters: totalTargets,
            completedChapters: completed,
            skippedChapters,
            partialChapters,
            currentChapterNumber,
            currentChapterTitle,
            bookChapterCount,
            remainingChapterIds: [...remainingIds],
            message: msg,
          });
          showToast(msg, 'info');
          return;
        }

        const stillExists = await getBook(options.bookId);
        if (!stillExists) {
          controller.abort('书籍已删除');
          break;
        }
        const liveChapters = await loadLatestChapters(options.bookId);
        const chIdx = liveChapters.findIndex((c) => c.id === chapterId);
        const chapter = chIdx >= 0 ? liveChapters[chIdx] : undefined;
        if (!chapter) {
          remainingIds = remainingIds.filter((id) => id !== chapterId);
          await setBookPendingReparse(
            options.bookId,
            remainingIds.length > 0
              ? {
                  kind: roundKind,
                  remainingChapterIds: [...remainingIds],
                  totalChapters: totalInRound,
                  completedChapters: baseCompleted + completed,
                  detailedDirecting,
                  updatedAt: Date.now(),
                }
              : null,
          );
          continue;
        }

        currentChapterNumber = chIdx + 1;
        currentChapterTitle = chapter.title;
        // 非重跑全书续跑时，对上次精标漏行的章节自动复用精标模式，
        // 避免普通模式下空回包把此前精标漏标章误记为 complete。
        const chapterDetailed = isReparse
          ? detailedDirecting
          : detailedDirecting || shouldRetryChapterDetailed(chapter);
        const skipNote =
          !isReparse && skippedChapters > 0
            ? `（已跳过 ${skippedChapters} 章已完成）`
            : isReparse && baseCompleted > 0
              ? `（续跑本轮${detailedDirecting ? '精标' : ''}剩余）`
              : '';
        aiAnnotationProgress.set({
          status: 'running',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting: chapterDetailed,
          isReparse,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          remainingChapterIds: [...remainingIds],
          message: `AI ${isReparse ? '重跑' : '解析'}第 ${currentChapterNumber}/${bookChapterCount} 章（本轮 ${attempted + 1}/${totalTargets}）${skipNote}…`,
        });

        // 仅当本章完整解析（!partial）时才在同事务内从断点待办移除；
        // 部分解析结果照常落盘供播放，但保留在 remainingIds 中供下次续跑沿用本轮模式重试。
        const reparseCommit: ReparseChapterCommit = {
          currentPending: {
            kind: roundKind,
            remainingChapterIds: [...remainingIds],
            totalChapters: totalInRound,
            completedChapters: baseCompleted + completed,
            detailedDirecting,
            updatedAt: Date.now(),
          },
          chapterId,
        };

        const outcome = await runSingleChapter(
          options.bookId,
          chapter,
          boundLlm,
          chapterDetailed,
          controller.signal,
          options.deps,
          reparseCommit,
        );
        if (outcome.bookDeleted) {
          controller.abort('书籍已删除');
          break;
        }
        if (outcome.restoreStale) {
          controller.abort('数据恢复已作废旧解析结果');
          break;
        }
        attempted += 1;
        if (outcome.partial) {
          partialChapters += 1;
        } else {
          completed += 1;
          remainingIds = remainingIds.filter((id) => id !== chapterId);
        }
      }

      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        const remainingCount = remainingIds.length;
        const msg = deleted
          ? '书籍已删除，已终止全书解析'
          : completed > 0
            ? `已停止${roundLabel}（本轮已保存 ${completed} 章，剩余 ${remainingCount} 章下次可续跑）`
            : `已取消${roundLabel}`;
        aiAnnotationProgress.set({
          status: 'cancelled',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          remainingChapterIds: deleted ? [] : [...remainingIds],
          message: msg,
        });
        if (!deleted) showToast(msg, 'info');
        return;
      }

      const msg =
        partialChapters > 0
          ? `${roundLabel}结束（完整 ${completed} 章，${partialChapters} 章未完整已保留在待办中，可点击「${resumeBtnLabel}」重试）`
          : isReparse && baseCompleted > 0
            ? `已续跑完成本轮剩余 ${completed} 章重跑（全书共 ${bookChapterCount} 章）`
            : !isReparse && (skippedChapters > 0 || baseCompleted > 0)
              ? `已续跑完成剩余 ${completed} 章（全书共 ${bookChapterCount} 章）`
              : `已解析全书 ${completed} 章`;
      aiAnnotationProgress.set({
        status: 'done',
        mode: 'book',
        bookId: options.bookId,
        bookTitle: options.bookTitle,
        detailedDirecting,
        isReparse,
        totalChapters: totalTargets,
        completedChapters: completed,
        skippedChapters,
        partialChapters,
        currentChapterNumber,
        currentChapterTitle,
        bookChapterCount,
        remainingChapterIds: [...remainingIds],
        message: msg,
      });
      showToast(msg, partialChapters > 0 ? 'info' : 'success');
      if (completed > 0 || partialChapters > 0) {
        void flushPendingAutoBackup('ai_annotation_batch').catch(() => {});
      }
    } catch (error) {
      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        const remainingCount = remainingIds.length;
        const msg = deleted
          ? '书籍已删除，已终止全书解析'
          : completed > 0
            ? `已停止${isReparse ? '本轮重跑' : '全书解析'}（本轮已保存 ${completed} 章，剩余 ${remainingCount} 章下次可续跑）`
            : `已取消${isReparse ? '本轮重跑' : '全书解析'}`;
        aiAnnotationProgress.set({
          status: 'cancelled',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          remainingChapterIds: deleted ? [] : [...remainingIds],
          message: msg,
        });
        if (!deleted) showToast(msg, 'info');
      } else {
        const errMsg = error instanceof Error ? error.message : 'AI 解析失败';
        const remainingCount = remainingIds.length;
        const msg =
          completed > 0
            ? `第 ${currentChapterNumber} 章失败：${errMsg}（已保存前 ${completed} 章，剩余 ${remainingCount} 章可继续续跑）`
            : `第 ${currentChapterNumber || 1} 章失败：${errMsg}`;
        logDiag('error', 'ai.annotate.book_error', {
          bookId: options.bookId,
          chapterNumber: currentChapterNumber,
          completed,
          remaining: remainingCount,
        });
        aiAnnotationProgress.set({
          status: 'error',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          isReparse,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          remainingChapterIds: [...remainingIds],
          message: msg,
        });
        showToast(msg, 'error');
      }
    } finally {
      clearActiveTask(controller);
    }
  })();

  activeTask = { bookId: options.bookId, controller, promise };
  return promise;
}

/** 测试用：清空应用级内存态 AI 解析任务、进度与精标勾选（模拟应用重启，不影响 IndexedDB 断点） */
export function resetAiAnnotationForTest(): void {
  if (activeTask && !activeTask.controller.signal.aborted) {
    activeTask.controller.abort('test reset');
  }
  activeTask = null;
  aiAnnotationProgress.set(null);
  aiDetailedDirectingStore.set(false);
}

let switching = false;
export async function switchAnnotation(
  pause: () => Promise<void>, allowed: () => boolean, start: () => void,
): Promise<void> {
  if (switching) return;
  switching = true;
  try {
    await pause();
    if (allowed()) start();
  } finally {
    switching = false;
  }
}
