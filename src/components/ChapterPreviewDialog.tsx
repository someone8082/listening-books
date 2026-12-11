/**
 * 章节拆句预览弹窗（书架 / 本书 / 播放页复用）
 */

import type { Chapter } from '../types/models';
import { ConfirmDialog } from './Overlay';

interface ChapterPreviewDialogProps {
  chapter: Chapter | null;
  onClose: () => void;
  /** 展示的最大句数，默认 12 */
  limit?: number;
}

export function ChapterPreviewDialog({ chapter, onClose, limit = 12 }: ChapterPreviewDialogProps) {
  if (!chapter) return null;

  const shown = chapter.lines.slice(0, limit);
  const truncated = chapter.lines.length > shown.length;

  return (
    <ConfirmDialog
      title={chapter.title}
      confirmText="关闭"
      cancelText="返回"
      onConfirm={onClose}
      onCancel={onClose}
    >
      <p class="preview-meta">
        共 {chapter.charCount} 字 · {chapter.lines.length} 句
        {truncated ? ` · 仅展示前 ${shown.length} 句` : ''}
      </p>
      <div class="peek-lines">
        {shown.map((line) => (
          <div key={line.id} class="peek-line">
            <span class={`speaker-chip${line.isDialogue ? ' speaker-chip--dialogue' : ''}`}>
              {line.isDialogue ? '对白' : '旁白'}
            </span>
            <span class="peek-line__text">{line.text}</span>
          </div>
        ))}
        {shown.length === 0 ? <p class="modal__body">本章没有可朗读的正文。</p> : null}
      </div>
    </ConfirmDialog>
  );
}
