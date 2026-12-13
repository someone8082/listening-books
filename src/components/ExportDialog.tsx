/**
 * 整章音频导出弹窗：逐句复用缓存 / 补齐缺失句，纯前端拼接为单一文件。
 * 支持随时取消，实时显示「已合成 / 命中缓存」进度。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Chapter } from '../types/models';
import { describeError, logDiag } from '../core/diagnostics';
import { buildExportAudio, buildExportFileName } from '../core/mp3Exporter';
import { shareAudioFile } from '../core/nativeExport';
import { planChapterExportSegments, synthesizeSegmentAudio } from '../state/player';

interface ExportDialogProps {
  open: boolean;
  chapter: Chapter | null;
  bookTitle: string;
  onClose: () => void;
}

type ExportStatus = 'idle' | 'running' | 'done' | 'error';

export function ExportDialog({ open, chapter, bookTitle, onClose }: ExportDialogProps) {
  const [status, setStatus] = useState<ExportStatus>('idle');
  const [done, setDone] = useState(0);
  const [cached, setCached] = useState(0);
  const [message, setMessage] = useState('');
  const [cooldownSec, setCooldownSec] = useState(0);
  const aborterRef = useRef<AbortController | null>(null);

  const total = chapter?.lines.length ?? 0;

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = setInterval(() => setCooldownSec((prev) => Math.max(0, prev - 1)), 1000);
    return () => clearInterval(timer);
  }, [cooldownSec > 0]);

  useEffect(() => {
    if (!open || !chapter) {
      aborterRef.current?.abort();
      aborterRef.current = null;
      return;
    }

    const aborter = new AbortController();
    aborterRef.current = aborter;
    setStatus('running');
    setDone(0);
    setCached(0);
    setMessage('');
    // 上次冷却中途被取消时这里会残留旧秒数，重开必须清零
    setCooldownSec(0);

    void (async () => {
      try {
        const chunks: Array<{ bytes: Uint8Array; mimeType: string }> = [];
        // 与播放一致的合并规则：连续同说话人短句合成一段，显著减少导出请求次数
        const segments = planChapterExportSegments(chapter);
        let cachedCount = 0;
        let doneLines = 0;

        for (const segment of segments) {
          if (aborter.signal.aborted) return;
          // 跳过行（音效 / 纯标点）不合成，直接计入进度
          if (segment.lines.every((line) => line.skip)) {
            doneLines += segment.lines.length;
            setDone(doneLines);
            continue;
          }
          const chunk = await synthesizeSegmentAudio(segment, aborter.signal, (waitSec) => {
            setCooldownSec(waitSec);
          });
          setCooldownSec(0);
          const lineCount = segment.lines.length;
          if (chunk.cached) cachedCount += lineCount;
          chunks.push({ bytes: chunk.bytes, mimeType: chunk.mimeType });
          doneLines += lineCount;
          setDone(doneLines);
          setCached(cachedCount);
        }

        if (aborter.signal.aborted) return;

        const result = buildExportAudio(chunks);
        const fileName = buildExportFileName(bookTitle, chapter.title, result.extension);

        // Android WebView 里 a[download] 不会落盘：原生端写缓存目录并拉起分享面板
        const shared = await shareAudioFile(fileName, result.bytes);
        if (!shared) {
          const blob = new Blob([new Uint8Array(result.bytes)], { type: result.mimeType });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = fileName;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }

        setStatus('done');
        setMessage(
          `已导出 ${chapter.lines.length} 句 · ${(result.bytes.byteLength / 1024 / 1024).toFixed(2)} MB（命中缓存 ${cachedCount} 句）`,
        );
      } catch (error) {
        if (aborter.signal.aborted) return;
        const message = error instanceof Error ? error.message : '导出失败';
        logDiag('error', 'export.failed', { ...describeError(error), chapter: chapter.title });
        setStatus('error');
        setMessage(message);
      } finally {
        if (aborterRef.current === aborter) aborterRef.current = null;
      }
    })();

    return () => {
      aborter.abort();
    };
  }, [open, chapter, bookTitle]);

  if (!open || !chapter) return null;

  const percent = total === 0 ? 0 : Math.round((done / total) * 100);

  return (
    <div class="scrim" role="presentation" onClick={status === 'running' ? undefined : onClose}>
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-label="导出本章音频"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title">
          {status === 'running' ? '正在导出本章' : status === 'done' ? '导出完成' : '导出失败'}
        </h2>

        <p class="modal__body">
          {status === 'running'
            ? `正在合成 ${done} / ${total} 句 · 命中缓存 ${cached} 句${
                cooldownSec > 0 ? ` · 限流冷却 ${cooldownSec}s` : ''
              }`
            : message}
        </p>

        {status === 'running' ? (
          <div class="progress" style={{ marginTop: '12px' }}>
            <span class="progress__fill" style={{ width: `${percent}%` }} />
          </div>
        ) : null}

        <div class="modal__actions">
          {status === 'running' ? (
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              onClick={() => {
                aborterRef.current?.abort();
                setStatus('error');
                setMessage('已取消导出');
              }}
            >
              取消
            </button>
          ) : (
            <button type="button" class="btn btn--primary btn--sm" onClick={onClose}>
              关闭
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
