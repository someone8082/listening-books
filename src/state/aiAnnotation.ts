/**
 * 应用级 AI 角色解析队列（单章 / 全书续跑 / 重跑全书续跑）
 *
 * 设计要点：
 * - 驻留应用级内存而非页面组件 state：切换「本书 / 播放 / 设置 / 书架」Tab 时不中断任务、不丢失进度、取消按钮与精标勾选状态。
 * - 任务启动时绑定 LLM 端点/模型/Key 快照：运行期间若用户在设置页更改 LLM 配置，绝不自动把后续章节书稿发往新端点，
 *   而是保存已完成章并暂停任务，等用户明确确认后以新配置续跑。
 * - 全书重跑（forceReparseAll）会持久化本轮剩余章节 ID：即使原书所有章节仍保留旧标注供播放，
 *   暂停/取消/出错后仍可点击「继续本轮重跑」从剩余章节继续，不重复请求已完成章节。
 * - 删书时通过钩子立即取消并等待该书任务退出并清理重跑队列；落盘走单事务原子校验书仍存在，绝不残留孤儿章节或角色。
 */

import type { Chapter, CharacterProfile, LlmSettings } from '../types/models';
import { annotateChapter, type LlmDeps } from '../core/aiService';
import { logDiag } from '../core/diagnostics';
import { normalizeBaseUrl } from '../core/httpClient';
import { getBook, listChapters, listCharacters } from '../storage/db';
import { createStore } from './signal';
import { appStore, applyAnnotation, registerBeforeRemoveBookHook, showToast } from './store';

const REPARSE_QUEUE_STORAGE_KEY = 'qinggu_ai_reparse_queue_v1';

export interface AiAnnotationProgress {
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

export interface PendingBookReparse {
  bookId: string;
  bookTitle: string;
  remainingChapterIds: string[];
  totalChapters: number;
  completedChapters: number;
  detailedDirecting: boolean;
  updatedAt: number;
}

function hasStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    return false;
  }
}

function loadPersistedReparse(): PendingBookReparse | null {
  if (!hasStorage()) return null;
  try {
    const raw = localStorage.getItem(REPARSE_QUEUE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingBookReparse>;
    if (typeof parsed.bookId !== 'string' || !Array.isArray(parsed.remainingChapterIds)) return null;
    const remainingChapterIds = parsed.remainingChapterIds.filter(
      (id): id is string => typeof id === 'string' && Boolean(id),
    );
    if (remainingChapterIds.length === 0) return null;
    return {
      bookId: parsed.bookId,
      bookTitle: typeof parsed.bookTitle === 'string' ? parsed.bookTitle : '',
      remainingChapterIds,
      totalChapters:
        typeof parsed.totalChapters === 'number' && parsed.totalChapters >= remainingChapterIds.length
          ? parsed.totalChapters
          : remainingChapterIds.length,
      completedChapters:
        typeof parsed.completedChapters === 'number' && parsed.completedChapters >= 0
          ? parsed.completedChapters
          : 0,
      detailedDirecting: Boolean(parsed.detailedDirecting),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function savePersistedReparse(pending: PendingBookReparse | null): void {
  if (!hasStorage()) return;
  try {
    if (!pending || pending.remainingChapterIds.length === 0) {
      localStorage.removeItem(REPARSE_QUEUE_STORAGE_KEY);
    } else {
      localStorage.setItem(REPARSE_QUEUE_STORAGE_KEY, JSON.stringify(pending));
    }
  } catch {
    // 忽略配额限制
  }
}

export const aiAnnotationProgress = createStore<AiAnnotationProgress | null>(null);

/** 应用级「精标导演模式」勾选偏好（切换 Tab 不重置） */
export const aiDetailedDirectingStore = createStore<boolean>(false);

/** 本轮全书重跑尚未完成的剩余章节（支持暂停/切换配置/切页后精准续跑剩余章，不重跑已完成章） */
export const pendingBookReparseStore = createStore<PendingBookReparse | null>(loadPersistedReparse());

function setPendingReparse(next: PendingBookReparse | null): void {
  const normalized = next && next.remainingChapterIds.length > 0 ? next : null;
  pendingBookReparseStore.set(normalized);
  savePersistedReparse(normalized);
}

export function discardPendingBookReparse(bookId?: string): void {
  const current = pendingBookReparseStore.get();
  if (!current) return;
  if (bookId && current.bookId !== bookId) return;
  setPendingReparse(null);
}

export function setAiDetailedDirecting(enabled: boolean): void {
  aiDetailedDirectingStore.set(enabled);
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
): Promise<{
  partial: boolean;
  omittedDialogueCount: number;
  incompleteDetailed?: boolean;
  bookDeleted?: boolean;
}> {
  const liveCharacters = await loadLatestCharacters(bookId);
  const result = await annotateChapter(
    boundLlm,
    {
      lines: chapter.lines.map((l) => l.text),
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
    deps,
  );
  return applyAnnotation(bookId, chapter.id, result);
}

export function isAiAnnotationRunning(): boolean {
  return activeTask !== null;
}

export function cancelAiAnnotation(bookId?: string): void {
  if (!activeTask) return;
  if (bookId && activeTask.bookId !== bookId) return;
  if (!activeTask.controller.signal.aborted) {
    activeTask.controller.abort('用户手动取消 AI 解析');
  }
}

/** 取消并等待目标书籍的 AI 解析任务彻底退出，同时清理该书残留的重跑队列（供删书流程调用） */
export async function stopAiAnnotationAndWait(bookId?: string): Promise<void> {
  discardPendingBookReparse(bookId);
  const task = activeTask;
  if (!task) return;
  if (bookId && task.bookId !== bookId) return;
  if (!task.controller.signal.aborted) {
    task.controller.abort('书籍已删除');
  }
  try {
    await task.promise;
  } catch {
    // 退出等待不向上抛错
  }
  discardPendingBookReparse(bookId);
}

registerBeforeRemoveBookHook((bookId) => stopAiAnnotationAndWait(bookId));

export interface AnnotateChapterTaskOptions {
  bookId: string;
  bookTitle: string;
  chapterIndex: number;
  detailedDirecting?: boolean;
  deps?: LlmDeps;
}

/** 解析单个章节（挂在应用级状态，切换 Tab 不丢失状态且阻止并发冲突） */
export function startAnnotateChapter(options: AnnotateChapterTaskOptions): Promise<void> {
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

      const outcome = await runSingleChapter(
        options.bookId,
        chapter,
        boundLlm,
        detailedDirecting,
        controller.signal,
        options.deps,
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
          : `第 ${chNum} 章精标未完成（模型返回空标注，已保留原数据，可重试）`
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
  /** true 时强制从第 1 章全量重跑，并持久化本轮剩余章节 ID 以便暂停后续跑 */
  forceReparseAll?: boolean;
  /** true 时从已保存的本轮重跑剩余章节继续，绝不重跑已完成章 */
  resumeReparse?: boolean;
  deps?: LlmDeps;
}

/** 从暂停/中断的全书重跑队列继续处理剩余章节 */
export function resumeBookReparse(
  options: Omit<AnnotateBookTaskOptions, 'forceReparseAll' | 'resumeReparse'>,
): Promise<void> {
  return startAnnotateBook({ ...options, resumeReparse: true });
}

/** 解析全书（绑定启动时 LLM 快照、切页不断、删书不回写；重跑暂停后支持按剩余章节 ID 精准续跑） */
export function startAnnotateBook(options: AnnotateBookTaskOptions): Promise<void> {
  if (activeTask) {
    showToast('已有 AI 解析任务正在进行，请先等待或取消', 'info');
    return activeTask.promise;
  }
  const boundLlm = captureBoundLlm();
  if (!boundLlm) return Promise.resolve();

  const detailedDirecting = options.detailedDirecting ?? aiDetailedDirectingStore.get();
  const isReparse = Boolean(options.forceReparseAll || options.resumeReparse);
  const controller = new AbortController();
  const promise = (async () => {
    let completed = 0;
    let baseCompleted = 0;
    let partialChapters = 0;
    let skippedChapters = 0;
    let totalTargets = 0;
    let bookChapterCount = 0;
    let currentChapterNumber = 0;
    let currentChapterTitle = '';
    let remainingIds: string[] = [];

    const syncPendingReparse = (): void => {
      if (!isReparse) return;
      if (remainingIds.length === 0) {
        setPendingReparse(null);
        return;
      }
      setPendingReparse({
        bookId: options.bookId,
        bookTitle: options.bookTitle,
        remainingChapterIds: [...remainingIds],
        totalChapters: baseCompleted + totalTargets,
        completedChapters: baseCompleted + completed,
        detailedDirecting,
        updatedAt: Date.now(),
      });
    };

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
        const saved = pendingBookReparseStore.get();
        if (!saved || saved.bookId !== options.bookId) {
          showToast('没有可继续的重跑队列', 'info');
          return;
        }
        targetChapterIds = saved.remainingChapterIds.filter((id) => chapterIdSet.has(id));
        baseCompleted = saved.completedChapters;
        skippedChapters = Math.max(0, bookChapterCount - targetChapterIds.length);
      } else if (options.forceReparseAll) {
        targetChapterIds = initialChapters.map((c) => c.id);
        baseCompleted = 0;
        skippedChapters = 0;
      } else {
        for (const ch of initialChapters) {
          const isComplete = Boolean(ch.aiAnnotated) && ch.aiAnnotationStatus !== 'partial';
          if (isComplete) {
            skippedChapters += 1;
          } else {
            targetChapterIds.push(ch.id);
          }
        }
      }

      totalTargets = targetChapterIds.length;
      remainingIds = [...targetChapterIds];

      if (totalTargets === 0) {
        if (isReparse) setPendingReparse(null);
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

      if (isReparse) syncPendingReparse();

      logDiag('info', 'ai.annotate.book_start', {
        bookId: options.bookId,
        targets: totalTargets,
        skipped: skippedChapters,
        total: bookChapterCount,
        reparse: isReparse,
      });

      for (const chapterId of targetChapterIds) {
        if (controller.signal.aborted) break;

        // P1：启动时已绑定 LLM 端点/模型/Key，若期间用户改了设置则暂停并等待确认，绝不自动把书稿发往新端点
        if (hasLlmConfigChanged(boundLlm, appStore.get().settings.llm)) {
          if (isReparse) syncPendingReparse();
          const remainingCount = remainingIds.length;
          const resumeHint = isReparse ? '继续本轮重跑' : '继续解析';
          const msg = `检测到 AI 模型/端点设置已变更，已暂停${isReparse ? '本轮重跑' : '全书解析'}（本轮已保存 ${completed} 章，剩余 ${remainingCount} 章）；如需改用新配置继续，请点击「${resumeHint}」。`;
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
          if (isReparse) syncPendingReparse();
          continue;
        }

        currentChapterNumber = chIdx + 1;
        currentChapterTitle = chapter.title;
        const skipNote =
          !isReparse && skippedChapters > 0
            ? `（已跳过 ${skippedChapters} 章已完成）`
            : isReparse && baseCompleted > 0
              ? `（续跑本轮剩余）`
              : '';
        aiAnnotationProgress.set({
          status: 'running',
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
          message: `AI ${isReparse ? '重跑' : '解析'}第 ${currentChapterNumber}/${bookChapterCount} 章（本轮 ${completed + 1}/${totalTargets}）${skipNote}…`,
        });

        const outcome = await runSingleChapter(
          options.bookId,
          chapter,
          boundLlm,
          detailedDirecting,
          controller.signal,
          options.deps,
        );
        if (outcome.bookDeleted) {
          controller.abort('书籍已删除');
          break;
        }
        completed += 1;
        if (outcome.partial) partialChapters += 1;
        remainingIds = remainingIds.filter((id) => id !== chapterId);
        if (isReparse) syncPendingReparse();
      }

      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        if (deleted && isReparse) setPendingReparse(null);
        else if (isReparse) syncPendingReparse();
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
        return;
      }

      if (isReparse) setPendingReparse(null);
      const msg =
        partialChapters > 0
          ? `本轮 ${completed} 章处理结束，其中 ${partialChapters} 章未完整解析（已保留原数据，可续跑或单章重试）`
          : isReparse && baseCompleted > 0
            ? `已续跑完成本轮剩余 ${completed} 章重跑（全书共 ${bookChapterCount} 章）`
            : skippedChapters > 0 && !isReparse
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
        remainingChapterIds: [],
        message: msg,
      });
      showToast(msg, partialChapters > 0 ? 'info' : 'success');
    } catch (error) {
      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        if (deleted && isReparse) setPendingReparse(null);
        else if (isReparse) syncPendingReparse();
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
        if (isReparse) syncPendingReparse();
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

/** 测试用：清空应用级 AI 解析任务、进度与待续跑重跑队列 */
export function resetAiAnnotationForTest(): void {
  if (activeTask && !activeTask.controller.signal.aborted) {
    activeTask.controller.abort('test reset');
  }
  activeTask = null;
  aiAnnotationProgress.set(null);
  aiDetailedDirectingStore.set(false);
  setPendingReparse(null);
}
