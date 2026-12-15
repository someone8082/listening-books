import { annotationDigest, type AnnotationJob } from './core/annotationJob';
import type { HttpResponse, HttpTransport } from './core/httpClient';
import { getBook, listChapters } from './storage/db';
import { loadSettings } from './storage/settings';
import { aiAnnotationProgress, resumeBookReparse, startAnnotateChapter } from './state/aiAnnotation';
import { appStore } from './state/store';

declare global {
  interface Window {
    AnnotationHost?: {
      input(): string;
      request(url: string, authorization: string, body: string): void;
      progress(value: string, label: string): void;
      finish(message: string, retry: boolean, completed: boolean): void;
    };
    receiveAnnotation?: (response: HttpResponse | null) => void;
  }
}

async function run(host: NonNullable<Window['AnnotationHost']>): Promise<void> {
  const job: AnnotationJob = JSON.parse(host.input());
  const book = await getBook(job.bookId);
  if (!book || (!job.chapterId && !book.pendingReparse)) {
    host.finish('解析任务已结束', false, true);
    return;
  }
  const settings = loadSettings();
  const changed = '模型配置已更改，解析已暂停，请确认后继续';
  if (await annotationDigest(settings.llm) !== job.digest) {
    host.finish(changed, false, false);
    return;
  }
  appStore.set((state) => ({ ...state, settings }));
  let retry = false;
  let failure = '解析失败，请打开原书重试';
  const transport: HttpTransport = async (request) => {
    if (await annotationDigest(loadSettings().llm) !== job.digest) {
      failure = changed;
      throw new Error(changed);
    }
    return new Promise((resolve, reject) => {
      window.receiveAnnotation = (response) => {
        window.receiveAnnotation = undefined;
        const status = response?.status ?? 0;
        retry = !status || status === 429 || status >= 500;
        if (status !== 200) failure = status ? `解析请求失败（HTTP ${status}），请检查配置后继续` : '网络不可用';
        if (response) resolve({ ...response, headers: {} });
        else reject(new Error(failure));
      };
      host.request(request.url, request.headers?.Authorization ?? '', request.body ?? '');
    });
  };
  aiAnnotationProgress.subscribe(() => {
    const state = aiAnnotationProgress.get();
    if (state?.status !== 'running') return;
    const { mode, currentChapterNumber, bookChapterCount, completedChapters, detailedDirecting, isReparse } = state;
    const label = `正在解析第 ${currentChapterNumber} / ${bookChapterCount} 章`;
    host.progress(JSON.stringify({ mode, currentChapterNumber, bookChapterCount, completedChapters, detailedDirecting, isReparse }), label);
  });
  const options = { bookId: book.id, bookTitle: book.title, deps: { transport } };
  if (job.chapterId) {
    const chapterIndex = (await listChapters(book.id)).findIndex((chapter) => chapter.id === job.chapterId);
    if (chapterIndex < 0) return host.finish('原章节已删除', false, false);
    await startAnnotateChapter({ ...options, chapterIndex, detailedDirecting: job.detailed });
  } else {
    await resumeBookReparse(options);
  }
  const result = aiAnnotationProgress.get();
  if (result?.status === 'done') host.finish(result.message.slice(0, 240), false, true);
  else host.finish(failure, retry, false);
}

const host = window.AnnotationHost;
if (host) void run(host).catch(() => host.finish('解析任务异常中断，请回原书继续', false, false));
