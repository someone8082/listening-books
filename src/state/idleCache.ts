import type { AppSettings, Book, Chapter, CharacterProfile, ClonedVoice } from '../types/models';
import { resolveVoiceForLine } from '../core/characterBinding';
import { parseApiKeys } from '../core/mimoTts';
import { cacheSegmentAudio, engineToMode, planChapterSegments, playerEngine } from './player';
import { createStore } from './signal';

export interface IdleCacheInput {
  book: Book;
  chapters: readonly Chapter[];
  characters: readonly CharacterProfile[];
  clonedVoices: readonly ClonedVoice[];
  settings: AppSettings;
}

export interface IdleCacheProgress {
  status: 'running' | 'done' | 'stopped' | 'error';
  bookId: string;
  bookTitle: string;
  chapterTitle: string;
  chapterNumber: number;
  chapterCount: number;
  total: number;
  ready: number;
  hits: number;
  offline: number;
  cooldownUntil: number;
  message: string;
}

export const idleCacheProgress = createStore<IdleCacheProgress | null>(null);

let active: { bookId: string; controller: AbortController; finished: Promise<void> } | null = null;

export async function stopIdleCache(bookId?: string): Promise<void> {
  const task = active;
  if (!task || (bookId && task.bookId !== bookId)) return;
  if (!task.controller.signal.aborted) task.controller.abort('已停止，已缓存的音频会保留。');
  await task.finished;
}

/** 空闲时逐段补齐本地缓存，播放开始时立刻释放批量请求及其冷却等待。 */
export function startIdleCache(input: IdleCacheInput): void {
  if (active) throw new Error('已有闲时缓存任务正在运行');
  if (playerEngine.getSnapshot().status === 'playing') throw new Error('请暂停播放后再开始闲时缓存');
  if (!parseApiKeys(input.settings.mimo.apiKey).length) throw new Error('请先在设置中填写 MiMo API Key');
  if (!input.chapters.length) throw new Error('请选择要缓存的章节');

  const progress: IdleCacheProgress = {
    status: 'running',
    bookId: input.book.id,
    bookTitle: input.book.title,
    chapterTitle: input.chapters[0].title,
    chapterNumber: 1,
    chapterCount: input.chapters.length,
    total: input.chapters.reduce((sum, chapter) => sum + chapter.lines.filter((line) => !line.skip).length, 0),
    ready: 0,
    hits: 0,
    offline: 0,
    cooldownUntil: 0,
    message: '',
  };
  const controller = new AbortController();
  const publish = (): void => idleCacheProgress.set({ ...progress });
  const unsubscribe = playerEngine.subscribe((snapshot) => {
    if (snapshot.status === 'playing' && !controller.signal.aborted) {
      controller.abort('已开始播放，闲时缓存已停止。已缓存的音频会保留。');
    }
  });

  const finished = Promise.resolve().then(async () => {
    const { signal } = controller;
    try {
      for (const [index, chapter] of input.chapters.entries()) {
        signal.throwIfAborted();
        progress.chapterNumber = index + 1;
        progress.chapterTitle = chapter.title;
        publish();
        const { segments, plans } = planChapterSegments(chapter.lines, (line) =>
          resolveVoiceForLine({ ...input, line }),
        );
        for (const segment of segments) {
          signal.throwIfAborted();
          if (segment.lines[0].skip) continue;
          const plan = plans[segment.startIndex];
          if (!engineToMode(plan.engine)) {
            progress.offline += segment.lines.length;
            continue;
          }
          const result = await cacheSegmentAudio(plan, segment, signal, {
            settings: input.settings.mimo,
            onRateLimitCooldown(waitSec) {
              if (signal.aborted) return;
              progress.cooldownUntil = Date.now() + waitSec * 1000;
              publish();
            },
          });
          progress.ready += segment.lines.length;
          if (result.cached) progress.hits += segment.lines.length;
          progress.cooldownUntil = 0;
          publish();
        }
      }
      signal.throwIfAborted();
      if (!progress.ready) throw new Error('所选章节没有可缓存的 MiMo 配音，请在「角色与音色」中绑定音色。');
      progress.status = 'done';
    } catch (error) {
      progress.status = signal.aborted ? 'stopped' : 'error';
      progress.message = signal.aborted && typeof signal.reason === 'string'
        ? signal.reason
        : error instanceof Error ? error.message : '音频缓存失败';
    } finally {
      unsubscribe();
      active = null;
      progress.cooldownUntil = 0;
      publish();
    }
  });
  active = { bookId: input.book.id, controller, finished };
  publish();
}
