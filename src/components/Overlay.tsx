/**
 * 通用确认弹窗与 Toast 宿主
 */

import type { ComponentChildren } from 'preact';
import { useAppStore } from '../state/store';

interface ConfirmDialogProps {
  title: string;
  children: ComponentChildren;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  children,
  confirmText = '确认',
  cancelText = '取消',
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <div class="scrim" role="presentation" onClick={onCancel}>
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title">{title}</h2>
        <div class="modal__body">{children}</div>
        <div class="modal__actions">
          <button type="button" class="btn btn--ghost btn--sm" onClick={onCancel}>
            {cancelText}
          </button>
          <button
            type="button"
            class={`btn btn--sm ${danger ? 'btn--danger' : 'btn--primary'}`}
            onClick={onConfirm}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

export function ToastHost() {
  const toast = useAppStore((state) => state.toast);
  if (!toast) return null;
  return (
    <div class={`toast toast--${toast.kind}`} role="status" aria-live="polite">
      {toast.text}
    </div>
  );
}
