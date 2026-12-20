import { annotationDigest, type AnnotationJob } from './core/annotationJob';
import { logDiag } from './core/diagnostics';
import type { HttpResponse, HttpTransport } from './core/httpClient';
import { startPerfMonitor } from './core/perfMonitor';
import { getBook, listChapters } from './storage/db';
import { credentialRef, loadSettings } from './storage/settings';
import { aiAnnotationProgress, resumeBookReparse, startAnnotateChapter } from './state/aiAnnotation';
import { flushPendingAutoBackup, setBackupExecutionContext } from './state/backupManager';
import { appStore } from './state/store';

declare global {
  interface Window {
    AnnotationHost?: {
      input(): string;
      request(url: string, authorization: string, body: string): void;
      progress(value: string, label: string): void;
      finish(message: string, retry: boolean, completed: boolean): void;
      isRestoreInProgress?: () => boolean;
      getRestoreEpoch?: () => number;
      backupInvokeAsync?: (requestId: string, method: string, payloadJson: string) => void;
      backupReportFailure?: (detail: string) => void;
    };
    receiveAnnotation?: (response: HttpResponse | null) => void;
  }
}

function workerSettings() {
  const settings = loadSettings();
  settings.llm.apiKey = credentialRef('llm') ?? settings.llm.apiKey;
  return settings;
}

async function run(host: NonNullable<Window['AnnotationHost']>): Promise<void> {
  setBackupExecutionContext('background_worker');
  startPerfMonitor('annotation_worker');
  if (host.isRestoreInProgress?.()) {
    host.finish('正在恢复历史备份，后台解析已暂停', false, false);
    return;
  }
  const initialEpoch = Number(host.getRestoreEpoch?.() ?? 0);
  const job: AnnotationJob = JSON.parse(host.input());
  const book = await getBook(job.bookId);
  if (!book || (!job.chapterId && !book.pendingReparse)) {
    host.finish('解析任务已结束', false, true);
    return;
  }
  const settings = workerSettings();
  const changed = '模型配置已更改，解析已暂停，请确认后继续';
  if (await annotationDigest(settings.llm) !== job.digest) {
    host.finish(changed, false, false);
    return;
  }
  appStore.set((state) => ({ ...state, settings }));
  // 传输错误由逐请求重试处理，禁止 WorkManager 叠加整章重试。
  let failure = '解析失败，请打开原书重试';
  const transport: HttpTransport = async (request) => {
    if (host.isRestoreInProgress?.() || Number(host.getRestoreEpoch?.() ?? 0) !== initialEpoch) {
      failure = '检测到数据恢复，已暂停后台解析';
      throw new Error(failure);
    }
    if (await annotationDigest(workerSettings().llm) !== job.digest) {
      failure = changed;
      throw new Error(changed);
    }
    return new Promise((resolve, reject) => {
      window.receiveAnnotation = (response) => {
        window.receiveAnnotation = undefined;
        const status = response?.status ?? 0;
        if (status === 429 || status === 408 || status >= 500) {
          failure = `解析服务暂不可用（HTTP ${status}），请稍后继续`;
        }
        else if (status !== 200) failure = status ? `解析请求失败（HTTP ${status}），请检查配置后继续` : '网络不可用';
        if (response) resolve({ ...response, headers: response.headers ?? {} });
        else reject(new Error(failure));
      };
      host.request(request.url, request.headers?.Authorization ?? '', request.body ?? '');
    });
  };
  const reportBgBackupError = (stage: string, error: unknown): void => {
    const detail = `${stage}: ${error instanceof Error ? error.message : String(error)}`;
    logDiag('warn', 'backup.background.failed', { stage, detail });
    host.backupReportFailure?.(detail);
  };

  let lastBackedUpCompleted = 0;
  let lastProgressCompleted = 0;
  let lastProgressChapterId: string | undefined;
  let bgBackupInFlight = false;
  aiAnnotationProgress.subscribe(() => {
    const state = aiAnnotationProgress.get();
    if (state?.status !== 'running') return;
    const {
      mode,
      currentChapterNumber,
      bookChapterCount,
      completedChapters,
      detailedDirecting,
      isReparse,
      remainingChapterIds,
    } = state;
    const prevChapterId = lastProgressChapterId;
    const nextCurrentId = remainingChapterIds[0];
    const completedChapterId =
      completedChapters > lastProgressCompleted && prevChapterId && prevChapterId !== nextCurrentId
        ? prevChapterId
        : undefined;
    lastProgressCompleted = completedChapters;
    lastProgressChapterId = nextCurrentId;
    const label = state.retryMessage ?? state.batchMessage ?? `正在解析第 ${currentChapterNumber} / ${bookChapterCount} 章`;
    host.progress(
      JSON.stringify({
        mode,
        retryMessage: state.retryMessage,
        batchMessage: state.batchMessage,
        currentChapterNumber,
        bookChapterCount,
        completedChapters,
        detailedDirecting,
        isReparse,
        ...(completedChapterId ? { lastCompletedChapterId: completedChapterId } : {}),
      }),
      label,
    );
    // 后台 AI 解析独立运行时，每累积完成 5 章即异步刷新一次原生加密增量备份（单飞不堆叠，失败仅记入诊断绝不中断解析）
    if (
      !bgBackupInFlight &&
      completedChapters > lastBackedUpCompleted &&
      completedChapters - lastBackedUpCompleted >= 5
    ) {
      lastBackedUpCompleted = completedChapters;
      bgBackupInFlight = true;
      void flushPendingAutoBackup('ai_background_batch')
        .catch((err) => reportBgBackupError('ai_background_batch', err))
        .finally(() => {
          bgBackupInFlight = false;
        });
    }
  });
  const options = { bookId: book.id, bookTitle: book.title, deps: { transport } };
  if (job.chapterId) {
    const chapterIndex = (await listChapters(book.id)).findIndex((chapter) => chapter.id === job.chapterId);
    if (chapterIndex < 0) return host.finish('原章节已删除', false, false);
    await startAnnotateChapter({ ...options, chapterIndex, detailedDirecting: job.detailed });
  } else {
    await resumeBookReparse(options);
  }
  if (!host.isRestoreInProgress?.() && Number(host.getRestoreEpoch?.() ?? 0) === initialEpoch) {
    await flushPendingAutoBackup('ai_background_finish').catch((err) =>
      reportBgBackupError('ai_background_finish', err),
    );
  }
  const result = aiAnnotationProgress.get();
  if (result?.status === 'done') host.finish(result.message.slice(0, 240), false, true);
  else host.finish(result?.message.includes('额度不足') ? '解析额度不足，请检查账户后继续' : failure, false, false);
}

const host = window.AnnotationHost;
if (host) void run(host).catch(() => host.finish('解析任务异常中断，请回原书继续', false, false));
