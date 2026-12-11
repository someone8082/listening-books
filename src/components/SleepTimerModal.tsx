/**
 * 定时关闭弹窗（关闭 / 播完本章 / 15–90 分钟）
 */

import type { SleepTimerState } from '../core/playerEngine';

interface SleepTimerModalProps {
  open: boolean;
  timer: SleepTimerState;
  remainingSec: number | null;
  onSelect: (mode: 'off' | 'chapter' | 'duration', minutes?: number) => void;
  onClose: () => void;
}

const DURATION_OPTIONS = [15, 20, 30, 45, 60, 90];

function formatRemainingLabel(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`;
}

export function SleepTimerModal({
  open,
  timer,
  remainingSec,
  onSelect,
  onClose,
}: SleepTimerModalProps) {
  if (!open) return null;

  const isActive = timer.mode !== 'off';

  return (
    <div class="scrim" role="presentation" onClick={onClose}>
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-label="定时关闭"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 class="modal__title">定时关闭</h2>
        <p class="modal__body">
          {timer.mode === 'duration' && remainingSec != null
            ? `还剩 ${formatRemainingLabel(remainingSec)}`
            : timer.mode === 'chapter'
              ? '本章读完后自动暂停'
              : '当前未设置定时关闭'}
        </p>

        <div class="timer-options">
          <button
            type="button"
            class={`timer-option${!isActive ? ' is-active' : ''}`}
            onClick={() => {
              onSelect('off');
              onClose();
            }}
          >
            关闭
          </button>
          <button
            type="button"
            class={`timer-option${timer.mode === 'chapter' ? ' is-active' : ''}`}
            onClick={() => {
              onSelect('chapter');
              onClose();
            }}
          >
            播完本章
          </button>
          {DURATION_OPTIONS.map((minutes) => (
            <button
              key={minutes}
              type="button"
              class={`timer-option${
                timer.mode === 'duration' && timer.minutes === minutes ? ' is-active' : ''
              }`}
              onClick={() => {
                onSelect('duration', minutes);
                onClose();
              }}
            >
              {minutes} 分钟
            </button>
          ))}
        </div>

        <div class="modal__actions">
          <button type="button" class="btn btn--ghost btn--sm" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
