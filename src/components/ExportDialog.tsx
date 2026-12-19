/**
 * 整章音频导出弹窗：逐句复用缓存 / 补齐缺失句，纯前端拼接为单一文件。
 * 支持随时取消，实时显示「已合成 / 命中缓存」进度。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Chapter } from '../types/models';
import { describeError, logDiag } from '../core/diagnostics';
import { findSpeakerCharacter } from '../core/characterBinding';
import { buildExportAudioUnified, buildExportFileName } from '../core/mp3Exporter';
import {
  sha256Hex,
  shareWrittenNativeFile,
  writeNativeAudioFile,
} from '../core/nativeExport';
import {
  inspectChapterExportability,
  planChapterExportSegments,
  synthesizeSegmentAudio,
  type ChapterExportabilityReport,
} from '../state/player';
import { runExport, formatTaskRate } from '../core/exportQueue';
import { holdCacheForExport } from '../state/idleCache';
import { useAppStore } from '../state/store';

interface ExportDialogProps {
  open: boolean;
  chapter: Chapter | null;
  bookTitle: string;
  onClose: () => void;
}

type ExportStatus = 'idle' | 'confirm' | 'running' | 'sharing' | 'done' | 'cancelled' | 'error';

interface ExportedArtifact {
  fileName: string;
  uri?: string;
  path?: string;
  bytesLength: number;
  sha256: string;
  mimeType: string;
  extension: string;
  exportedLines: number;
  cachedCount: number;
  skippedOfflineCount: number;
  unifiedToWav: boolean;
}

export function ExportDialog({ open, chapter, bookTitle, onClose }: ExportDialogProps) {
  const characters = useAppStore((state) => state.characters);
  const [status, setStatus] = useState<ExportStatus>('idle');
  const [done, setDone] = useState(0);
  const [cached, setCached] = useState(0);
  const [message, setMessage] = useState('');
  const [cooldownSec, setCooldownSec] = useState(0);
  const [precheck, setPrecheck] = useState<ChapterExportabilityReport | null>(null);
  const [artifact, setArtifact] = useState<ExportedArtifact | null>(null);
  const started = useRef(0);
  const aborterRef = useRef<AbortController | null>(null);

  const total = chapter?.lines.length ?? 0;

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = setInterval(() => setCooldownSec((prev) => Math.max(0, prev - 1)), 1000);
    return () => clearInterval(timer);
  }, [cooldownSec > 0]);

  const formatDoneSummary = (
    art: ExportedArtifact,
    shareNote?: string,
  ): string => {
    const notes: string[] = [];
    if (art.unifiedToWav) notes.push('混合格式已统一解码为 WAV');
    if (art.skippedOfflineCount > 0) notes.push(`已跳过 ${art.skippedOfflineCount} 句离线语音`);
    if (shareNote) notes.push(shareNote);
    const sizeText =
      art.bytesLength >= 1024 * 1024
        ? `${(art.bytesLength / 1024 / 1024).toFixed(2)} MB`
        : `${Math.max(1, Math.round(art.bytesLength / 1024))} KB`;
    return `已导出 ${art.exportedLines} 句 · ${sizeText}（命中缓存 ${art.cachedCount} 句${
      notes.length > 0 ? `；${notes.join('，')}` : ''
    }）`;
  };

  const invokeNativeShare = async (art: ExportedArtifact): Promise<void> => {
    if (!art.uri) return;
    setStatus('sharing');
    setMessage(`音频文件已生成（${art.fileName}），正在打开系统分享面板…`);
    logDiag('info', 'export.share_opened', {
      fileName: art.fileName,
      path: art.path,
      bytes: art.bytesLength,
    });
    try {
      const res = await shareWrittenNativeFile(art.fileName, art.uri, '导出音频');
      if (res.canceled) {
        logDiag('info', 'export.share_canceled', {
          fileName: art.fileName,
          path: art.path,
          bytes: art.bytesLength,
        });
        setStatus('done');
        setMessage(formatDoneSummary(art, '已取消系统分享，文件已保留，可点「重新分享」'));
      } else {
        logDiag('info', 'export.share_completed', {
          fileName: art.fileName,
          path: art.path,
          activityType: res.activityType ?? '',
        });
        setStatus('done');
        setMessage(formatDoneSummary(art, '已交给系统分享'));
      }
    } catch (shareErr) {
      logDiag('warn', 'export.share_failed', {
        ...describeError(shareErr),
        fileName: art.fileName,
      });
      setStatus('done');
      setMessage(
        formatDoneSummary(
          art,
          `系统分享未能拉起（${shareErr instanceof Error ? shareErr.message : '未知错误'}），可点「重新分享」重试`,
        ),
      );
    }
  };

  const startExportTask = (targetChapter: Chapter, skipOfflineLines: boolean): void => {
    aborterRef.current?.abort();
    const aborter = new AbortController();
    aborterRef.current = aborter;
    setStatus('running');
    started.current = Date.now();
    setDone(0);
    setCached(0);
    setMessage('');
    setCooldownSec(0);
    setArtifact(null);

    logDiag('info', 'export.started', {
      chapter: targetChapter.title,
      totalLines: targetChapter.lines.length,
      skipOfflineLines,
    });

    void runExport(holdCacheForExport, async release => {
        if (aborter.signal.aborted) return;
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
        if (aborter.signal.aborted) return;
        const fileName = buildExportFileName(bookTitle, targetChapter.title, result.extension);
        const exportedLines = targetChapter.lines.length - skippedOfflineCount;

        const nativeWritten = await writeNativeAudioFile(fileName, result.bytes);
        if (aborter.signal.aborted) return;

        if (nativeWritten) {
          const art: ExportedArtifact = {
            fileName: nativeWritten.fileName,
            uri: nativeWritten.uri,
            path: nativeWritten.path,
            bytesLength: nativeWritten.bytesLength,
            sha256: nativeWritten.sha256,
            mimeType: result.mimeType,
            extension: result.extension,
            exportedLines,
            cachedCount,
            skippedOfflineCount,
            unifiedToWav: Boolean(result.unifiedToWav),
          };
          setArtifact(art);
          logDiag('info', 'export.file_written', {
            fileName: art.fileName,
            path: art.path,
            bytes: art.bytesLength,
            mimeType: art.mimeType,
            extension: art.extension,
            unifiedToWav: art.unifiedToWav,
            exportedLines: art.exportedLines,
            cachedLines: art.cachedCount,
            sha256: art.sha256.slice(0, 16),
          });
          await release();
          if (!aborter.signal.aborted) await invokeNativeShare(art);
        } else {
          const digest = await sha256Hex(result.bytes);
          const art: ExportedArtifact = {
            fileName,
            bytesLength: result.bytes.byteLength,
            sha256: digest,
            mimeType: result.mimeType,
            extension: result.extension,
            exportedLines,
            cachedCount,
            skippedOfflineCount,
            unifiedToWav: Boolean(result.unifiedToWav),
          };
          setArtifact(art);
          const blob = new Blob([new Uint8Array(result.bytes)], { type: result.mimeType });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = fileName;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
          logDiag('info', 'export.web_downloaded', {
            fileName: art.fileName,
            bytes: art.bytesLength,
            mimeType: art.mimeType,
            unifiedToWav: art.unifiedToWav,
            exportedLines: art.exportedLines,
            cachedLines: art.cachedCount,
            sha256: art.sha256.slice(0, 16),
          });
          setStatus('done');
          setMessage(formatDoneSummary(art));
        }
    }).catch((error: unknown) => {
        if (aborter.signal.aborted) return;
        const msg = error instanceof Error ? error.message : '导出失败';
        logDiag('error', 'export.failed', { ...describeError(error), chapter: targetChapter.title });
        setStatus('error');
        setMessage(msg);
    }).finally(() => {
      if (aborterRef.current === aborter) aborterRef.current = null;
    });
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
  }, [open, chapter?.id, bookTitle]);

  if (!open || !chapter) return null;

  const percent = total === 0 ? 0 : Math.round((done / total) * 100);

  return (
    <div
      class="scrim"
      role="presentation"
      onClick={status === 'running' || status === 'sharing' ? undefined : onClose}
    >
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-label="导出本章音频"
        data-export-status={status}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title">
          {status === 'confirm'
            ? '导出前音色核对'
            : status === 'running'
              ? '正在导出本章'
              : status === 'sharing'
                ? '正在打开系统分享'
                : status === 'done'
                  ? '导出完成'
                  : status === 'cancelled'
                    ? '已取消导出'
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
              ? `正在合成 ${done} / ${total} 句 · 命中缓存 ${cached} 句${formatTaskRate(done, total, Date.now() - started.current)}${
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
                logDiag('info', 'export.canceled_by_user', { chapter: chapter.title, done, total });
                setStatus('cancelled');
                setMessage('本次导出已停止，已缓存的音频会保留。');
              }}
            >
              取消
            </button>
          ) : status === 'sharing' ? (
            <button type="button" class="btn btn--ghost btn--sm" disabled>
              等待系统分享…
            </button>
          ) : (
            <>
              {status === 'done' && artifact?.uri ? (
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  onClick={() => void invokeNativeShare(artifact)}
                >
                  重新分享
                </button>
              ) : null}
              <button type="button" class="btn btn--primary btn--sm" onClick={onClose}>
                关闭
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
