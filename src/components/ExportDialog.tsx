/**
 * 整章音频导出弹窗：逐句复用缓存 / 补齐缺失句，纯前端拼接为单一文件。
 * 支持随时取消，实时显示「已合成 / 命中缓存」进度。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Chapter } from '../types/models';
import { describeError, logDiag } from '../core/diagnostics';
import { findSpeakerCharacter } from '../core/characterBinding';
import { buildExportAudioUnified, buildExportFileName } from '../core/mp3Exporter';
import { shareAudioFile } from '../core/nativeExport';
import {
  inspectChapterExportability,
  planChapterExportSegments,
  synthesizeSegmentAudio,
  type ChapterExportabilityReport,
} from '../state/player';
import { useAppStore } from '../state/store';

interface ExportDialogProps {
  open: boolean;
  chapter: Chapter | null;
  bookTitle: string;
  onClose: () => void;
}

type ExportStatus = 'idle' | 'confirm' | 'running' | 'done' | 'error';

export function ExportDialog({ open, chapter, bookTitle, onClose }: ExportDialogProps) {
  const characters = useAppStore((state) => state.characters);
  const [status, setStatus] = useState<ExportStatus>('idle');
  const [done, setDone] = useState(0);
  const [cached, setCached] = useState(0);
  const [message, setMessage] = useState('');
  const [cooldownSec, setCooldownSec] = useState(0);
  const [precheck, setPrecheck] = useState<ChapterExportabilityReport | null>(null);
  const aborterRef = useRef<AbortController | null>(null);

  const total = chapter?.lines.length ?? 0;

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = setInterval(() => setCooldownSec((prev) => Math.max(0, prev - 1)), 1000);
    return () => clearInterval(timer);
  }, [cooldownSec > 0]);

  const startExportTask = (targetChapter: Chapter, skipOfflineLines: boolean): void => {
    aborterRef.current?.abort();
    const aborter = new AbortController();
    aborterRef.current = aborter;
    setStatus('running');
    setDone(0);
    setCached(0);
    setMessage('');
    setCooldownSec(0);

    void (async () => {
      try {
        const chunks: Array<{ bytes: Uint8Array; mimeType: string }> = [];
        const segments = planChapterExportSegments(targetChapter);
        let cachedCount = 0;
        let doneLines = 0;
        let skippedOfflineCount = 0;

        for (const segment of segments) {
          if (aborter.signal.aborted) return;
          if (segment.lines.every((line) => line.skip)) {
            doneLines += segment.lines.length;
            setDone(doneLines);
            continue;
          }
          try {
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
          } catch (segErr) {
            if (
              skipOfflineLines &&
              segErr instanceof Error &&
              /离线音色|暂不支持导出/.test(segErr.message)
            ) {
              skippedOfflineCount += segment.lines.length;
              doneLines += segment.lines.length;
              setDone(doneLines);
              continue;
            }
            throw segErr;
          }
        }

        if (aborter.signal.aborted) return;

        const result = await buildExportAudioUnified(chunks);
        const fileName = buildExportFileName(bookTitle, targetChapter.title, result.extension);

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
        const notes: string[] = [];
        if (result.unifiedToWav) notes.push('混合格式已统一解码为 WAV');
        if (skippedOfflineCount > 0) notes.push(`已跳过 ${skippedOfflineCount} 句离线语音`);
        setMessage(
          `已导出 ${targetChapter.lines.length - skippedOfflineCount} 句 · ${(
            result.bytes.byteLength /
            1024 /
            1024
          ).toFixed(2)} MB（命中缓存 ${cachedCount} 句${notes.length > 0 ? `；${notes.join('，')}` : ''}）`,
        );
      } catch (error) {
        if (aborter.signal.aborted) return;
        const msg = error instanceof Error ? error.message : '导出失败';
        logDiag('error', 'export.failed', { ...describeError(error), chapter: targetChapter.title });
        setStatus('error');
        setMessage(msg);
      } finally {
        if (aborterRef.current === aborter) aborterRef.current = null;
      }
    })();
  };

  useEffect(() => {
    if (!open || !chapter) {
      aborterRef.current?.abort();
      aborterRef.current = null;
      setPrecheck(null);
      return;
    }

    const report = inspectChapterExportability(
      chapter,
      (speakerId) =>
        speakerId === 'unknown'
          ? '未归属对白'
          : (findSpeakerCharacter(characters, speakerId)?.name ?? '旁白'),
    );
    setPrecheck(report);
    if (report.offlineLines > 0) {
      setStatus('confirm');
      setMessage('');
      return;
    }

    startExportTask(chapter, false);

    return () => {
      aborterRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
          {status === 'confirm'
            ? '导出前音色核对'
            : status === 'running'
              ? '正在导出本章'
              : status === 'done'
                ? '导出完成'
                : '导出失败'}
        </h2>

        {status === 'confirm' && precheck ? (
          <div class="modal__body">
            <p style={{ margin: '0 0 8px' }}>
              本章共有 <strong>{precheck.offlineLines} 句</strong>使用「系统离线音色」，系统语音无法直接导出为音频文件（为避免先消耗在线额度再中断，已提前拦截）：
            </p>
            <p style={{ margin: '0 0 8px', color: 'var(--warning)' }}>
              涉及角色：
              {precheck.offlineCharacters.map((c) => `${c.name}（${c.count} 句）`).join('、')}
            </p>
            <p style={{ margin: 0 }}>
              {precheck.exportableLines > 0
                ? `其余 ${precheck.exportableLines} 句可正常导出。您可以返回为这些角色改绑在线音色，或跳过离线句继续导出。`
                : '本章所有有效句均为系统离线音色，请先在「本书 → 角色与音色」或「设置」中配置 MiMo / 自定义 TTS 音色后再导出。'}
            </p>
          </div>
        ) : (
          <p class="modal__body">
            {status === 'running'
              ? `正在合成 ${done} / ${total} 句 · 命中缓存 ${cached} 句${
                  cooldownSec > 0 ? ` · 限流冷却 ${cooldownSec}s` : ''
                }`
              : message}
          </p>
        )}

        {status === 'running' ? (
          <div class="progress" style={{ marginTop: '12px' }}>
            <span class="progress__fill" style={{ width: `${percent}%` }} />
          </div>
        ) : null}

        <div class="modal__actions">
          {status === 'confirm' && precheck ? (
            <>
              <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>
                返回改绑音色
              </button>
              {precheck.exportableLines > 0 ? (
                <button
                  type="button"
                  class="btn btn--primary btn--sm"
                  onClick={() => startExportTask(chapter, true)}
                >
                  跳过离线句并导出（{precheck.exportableLines} 句）
                </button>
              ) : null}
            </>
          ) : status === 'running' ? (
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
