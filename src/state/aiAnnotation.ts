/**
 * 应用级 AI 角色解析队列（单章 / 全书续跑）
 *
 * 设计要点：
 * - 驻留应用级内存而非页面组件 state：切换「本书 / 播放 / 设置 / 书架」Tab 时不中断任务、不丢失进度、取消按钮与精标勾选状态。
 * - 任务启动时绑定 LLM 端点/模型/Key 快照：运行期间若用户在设置页更改 LLM 配置，绝不自动把后续章节书稿发往新端点，
 *   而是保存已完成章并暂停任务，等用户明确确认后以新配置续跑。
 * - 删书时通过钩子立即取消并等待该书任务退出；落盘走单事务原子校验书仍存在，绝不残留孤儿章节或角色。
 * - 「解析全书」默认智能续跑：自动跳过已完整解析（aiAnnotated === true 且非 partial）的章节，只补未解析与部分解析章节。
 */

import type { Chapter, CharacterProfile, LlmSettings } from '../types/models';
import { annotateChapter, type LlmDeps } from '../core/aiService';
import { logDiag } from '../core/diagnostics';
import { normalizeBaseUrl } from '../core/httpClient';
import { getBook, listChapters, listCharacters } from '../storage/db';
import { createStore } from './signal';
import { appStore, applyAnnotation, registerBeforeRemoveBookHook, showToast } from './store';

export interface AiAnnotationProgress {
  status: 'running' | 'paused' | 'done' | 'cancelled' | 'error';
  mode: 'chapter' | 'book';
  bookId: string;
  bookTitle: string;
  detailedDirecting: boolean;
  totalChapters: number;
  completedChapters: number;
  skippedChapters: number;
  partialChapters: number;
  currentChapterNumber: number;
  currentChapterTitle: string;
  bookChapterCount: number;
  message: string;
}

export const aiAnnotationProgress = createStore<AiAnnotationProgress | null>(null);

/** 应用级「精标导演模式」勾选偏好（切换 Tab 不重置） */
export const aiDetailedDirectingStore = createStore<boolean>(false);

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
): Promise<{ partial: boolean; omittedDialogueCount: number; bookDeleted?: boolean }> {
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

/** 取消并等待目标书籍的 AI 解析任务彻底退出（供删书流程调用，杜绝竞态回写） */
export async function stopAiAnnotationAndWait(bookId?: string): Promise<void> {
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
        totalChapters: 1,
        completedChapters: 0,
        skippedChapters: 0,
        partialChapters: 0,
        currentChapterNumber: chNum,
        currentChapterTitle: chapter.title,
        bookChapterCount: chapters.length,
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
          totalChapters: 1,
          completedChapters: 0,
          skippedChapters: 0,
          partialChapters: 0,
          currentChapterNumber: chNum,
          currentChapterTitle: chapter.title,
          bookChapterCount: chapters.length,
          message: msg,
        });
        return;
      }
      const msg = outcome.partial
        ? `第 ${chNum} 章部分解析（仍有 ${outcome.omittedDialogueCount} 句对白未归属，已保留原说话人，可重试）`
        : `已解析第 ${chNum} 章`;
      aiAnnotationProgress.set({
        status: 'done',
        mode: 'chapter',
        bookId: options.bookId,
        bookTitle: options.bookTitle,
        detailedDirecting,
        totalChapters: 1,
        completedChapters: 1,
        skippedChapters: 0,
        partialChapters: outcome.partial ? 1 : 0,
        currentChapterNumber: chNum,
        currentChapterTitle: chapter.title,
        bookChapterCount: chapters.length,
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
          totalChapters: 1,
          completedChapters: 0,
          skippedChapters: 0,
          partialChapters: 0,
          currentChapterNumber: options.chapterIndex + 1,
          currentChapterTitle: '',
          bookChapterCount: 0,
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
          totalChapters: 1,
          completedChapters: 0,
          skippedChapters: 0,
          partialChapters: 0,
          currentChapterNumber: options.chapterIndex + 1,
          currentChapterTitle: '',
          bookChapterCount: 0,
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
  /** true 时强制从第 1 章全量重跑；false（默认）自动跳过已完整解析的章节，实现断点续跑 */
  forceReparseAll?: boolean;
  deps?: LlmDeps;
}

/** 解析全书（绑定启动时 LLM 快照、切页不断、删书不回写；中断后下次自动续跑剩余章） */
export function startAnnotateBook(options: AnnotateBookTaskOptions): Promise<void> {
  if (activeTask) {
    showToast('已有 AI 解析任务正在进行，请先等待或取消', 'info');
    return activeTask.promise;
  }
  const boundLlm = captureBoundLlm();
  if (!boundLlm) return Promise.resolve();

  const detailedDirecting = options.detailedDirecting ?? aiDetailedDirectingStore.get();
  const controller = new AbortController();
  const promise = (async () => {
    let completed = 0;
    let partialChapters = 0;
    let skippedChapters = 0;
    let totalTargets = 0;
    let bookChapterCount = 0;
    let currentChapterNumber = 0;
    let currentChapterTitle = '';

    try {
      const initialChapters = await loadLatestChapters(options.bookId);
      bookChapterCount = initialChapters.length;
      if (bookChapterCount === 0) {
        showToast('本书没有可解析的章节', 'error');
        return;
      }

      const targetIndices: number[] = [];
      for (let i = 0; i < initialChapters.length; i += 1) {
        const ch = initialChapters[i];
        const isComplete = Boolean(ch.aiAnnotated) && ch.aiAnnotationStatus !== 'partial';
        if (!options.forceReparseAll && isComplete) {
          skippedChapters += 1;
        } else {
          targetIndices.push(i);
        }
      }
      totalTargets = targetIndices.length;

      if (totalTargets === 0) {
        const msg = `全书 ${bookChapterCount} 章均已解析完成`;
        aiAnnotationProgress.set({
          status: 'done',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          totalChapters: 0,
          completedChapters: 0,
          skippedChapters,
          partialChapters: 0,
          currentChapterNumber: bookChapterCount,
          currentChapterTitle: '',
          bookChapterCount,
          message: msg,
        });
        showToast(msg, 'success');
        return;
      }

      logDiag('info', 'ai.annotate.book_start', {
        bookId: options.bookId,
        targets: totalTargets,
        skipped: skippedChapters,
        total: bookChapterCount,
      });

      for (const chIdx of targetIndices) {
        if (controller.signal.aborted) break;

        // P1：启动时已绑定 LLM 端点/模型/Key，若期间用户改了设置则暂停并等待确认，绝不自动把书稿发往新端点
        if (hasLlmConfigChanged(boundLlm, appStore.get().settings.llm)) {
          const remaining = Math.max(0, totalTargets - completed);
          const msg = `检测到 AI 模型/端点设置已变更，已暂停全书解析（已保存 ${completed} 章，剩余 ${remaining} 章）；如需改用新配置继续，请重新点击「继续解析」。`;
          aiAnnotationProgress.set({
            status: 'paused',
            mode: 'book',
            bookId: options.bookId,
            bookTitle: options.bookTitle,
            detailedDirecting,
            totalChapters: totalTargets,
            completedChapters: completed,
            skippedChapters,
            partialChapters,
            currentChapterNumber,
            currentChapterTitle,
            bookChapterCount,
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
        const chapter = liveChapters[chIdx];
        if (!chapter) continue;

        currentChapterNumber = chIdx + 1;
        currentChapterTitle = chapter.title;
        const skipNote = skippedChapters > 0 ? `（已跳过 ${skippedChapters} 章已完成）` : '';
        aiAnnotationProgress.set({
          status: 'running',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          message: `AI 解析第 ${currentChapterNumber}/${bookChapterCount} 章（本轮 ${completed + 1}/${totalTargets}）${skipNote}…`,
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
      }

      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        const remaining = Math.max(0, totalTargets - completed);
        const msg = deleted
          ? '书籍已删除，已终止全书解析'
          : completed > 0
            ? `已停止全书解析（本轮已保存 ${completed} 章，剩余 ${remaining} 章下次可续跑）`
            : '已取消全书解析';
        aiAnnotationProgress.set({
          status: 'cancelled',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          message: msg,
        });
        if (!deleted) showToast(msg, 'info');
        return;
      }

      const msg =
        partialChapters > 0
          ? `本轮 ${completed} 章解析完成，其中 ${partialChapters} 章为部分解析（可在章节目录或续跑重试）`
          : skippedChapters > 0
            ? `已续跑完成剩余 ${completed} 章（全书共 ${bookChapterCount} 章）`
            : `已解析全书 ${completed} 章`;
      aiAnnotationProgress.set({
        status: 'done',
        mode: 'book',
        bookId: options.bookId,
        bookTitle: options.bookTitle,
        detailedDirecting,
        totalChapters: totalTargets,
        completedChapters: completed,
        skippedChapters,
        partialChapters,
        currentChapterNumber,
        currentChapterTitle,
        bookChapterCount,
        message: msg,
      });
      showToast(msg, partialChapters > 0 ? 'info' : 'success');
    } catch (error) {
      if (controller.signal.aborted) {
        const deleted = controller.signal.reason === '书籍已删除';
        const remaining = Math.max(0, totalTargets - completed);
        const msg = deleted
          ? '书籍已删除，已终止全书解析'
          : completed > 0
            ? `已停止全书解析（本轮已保存 ${completed} 章，剩余 ${remaining} 章下次可续跑）`
            : '已取消全书解析';
        aiAnnotationProgress.set({
          status: 'cancelled',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
          message: msg,
        });
        if (!deleted) showToast(msg, 'info');
      } else {
        const errMsg = error instanceof Error ? error.message : 'AI 解析失败';
        const remaining = Math.max(0, totalTargets - completed);
        const msg =
          completed > 0
            ? `第 ${currentChapterNumber} 章失败：${errMsg}（已保存前 ${completed} 章，剩余 ${remaining} 章可继续续跑）`
            : `第 ${currentChapterNumber || 1} 章失败：${errMsg}`;
        logDiag('error', 'ai.annotate.book_error', {
          bookId: options.bookId,
          chapterNumber: currentChapterNumber,
          completed,
          remaining,
        });
        aiAnnotationProgress.set({
          status: 'error',
          mode: 'book',
          bookId: options.bookId,
          bookTitle: options.bookTitle,
          detailedDirecting,
          totalChapters: totalTargets,
          completedChapters: completed,
          skippedChapters,
          partialChapters,
          currentChapterNumber,
          currentChapterTitle,
          bookChapterCount,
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

/** 测试用：清空应用级 AI 解析任务与进度 */
export function resetAiAnnotationForTest(): void {
  if (activeTask && !activeTask.controller.signal.aborted) {
    activeTask.controller.abort('test reset');
  }
  activeTask = null;
  aiAnnotationProgress.set(null);
  aiDetailedDirectingStore.set(false);
}
