/**
 * 倍速与自定义快进步长面板（底部抽屉）
 * 规格依据 §3.3.1：0.5x–3.0x（步进 0.05）、快进步长 1–60s（默认 5s）
 */

import { useEffect, useState } from 'preact/hooks';
import {
  MAX_RATE,
  MAX_SEEK_STEP_SEC,
  MIN_RATE,
  MIN_SEEK_STEP_SEC,
  RATE_PRESETS,
  SEEK_STEP_PRESETS,
  clampRate,
  formatRate,
  parseSeekStepDraft,
} from '../core/playerEngine';

interface SpeedSeekSheetProps {
  open: boolean;
  rate: number;
  seekStepSec: number;
  onRateChange: (rate: number) => void;
  onSeekStepChange: (seconds: number) => void;
  onClose: () => void;
}

export function SpeedSeekSheet({
  open,
  rate,
  seekStepSec,
  onRateChange,
  onSeekStepChange,
  onClose,
}: SpeedSeekSheetProps) {
  // 输入过程用本地字符串承接，避免「清空即被夹紧回 1」导致无法输入 10 / 15
  const [stepDraft, setStepDraft] = useState(String(seekStepSec));

  useEffect(() => {
    setStepDraft(String(seekStepSec));
  }, [seekStepSec]);

  const commitStepDraft = (): void => {
    const applied = parseSeekStepDraft(stepDraft, seekStepSec);
    setStepDraft(String(applied));
    if (applied !== seekStepSec) onSeekStepChange(applied);
  };

  const handleClose = (): void => {
    commitStepDraft();
    onClose();
  };

  if (!open) return null;

  return (
    <div class="scrim scrim--bottom" role="presentation" onClick={handleClose}>
      <div
        class="sheet"
        role="dialog"
        aria-modal="true"
        aria-label="播放设置"
        onClick={(event) => event.stopPropagation()}
      >
        <span class="sheet__handle" />
        <h2 class="sheet__title">播放设置</h2>

        <section class="sheet__group">
          <div class="sheet__label">
            播放倍速 <strong>{formatRate(rate)}</strong>
          </div>
          <div class="pill-row">
            {RATE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                class={`pill${clampRate(preset) === rate ? ' is-active' : ''}`}
                onClick={() => onRateChange(preset)}
              >
                {formatRate(preset)}
              </button>
            ))}
          </div>
          <input
            class="slider"
            type="range"
            min={MIN_RATE}
            max={MAX_RATE}
            step={0.05}
            value={rate}
            aria-label="倍速精细调节"
            onInput={(event) => onRateChange(Number(event.currentTarget.value))}
          />
          <div class="slider-scale">
            <span>0.50x</span>
            <span>3.00x</span>
          </div>
        </section>

        <section class="sheet__group">
          <div class="sheet__label">
            快进 / 快退步长 <strong>{seekStepSec}s</strong>
          </div>
          <div class="pill-row">
            {SEEK_STEP_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                class={`pill${preset === seekStepSec ? ' is-active' : ''}`}
                onClick={() => onSeekStepChange(preset)}
              >
                {preset}s
              </button>
            ))}
            <input
              class="num-input"
              type="number"
              inputMode="numeric"
              min={MIN_SEEK_STEP_SEC}
              max={MAX_SEEK_STEP_SEC}
              value={stepDraft}
              aria-label="自定义快进秒数"
              onInput={(event) => setStepDraft(event.currentTarget.value)}
              onBlur={commitStepDraft}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
          </div>
          <p class="sheet__hint">可输入 1–60 秒，回车或失焦后生效；非法输入会自动夹紧到有效区间。</p>
        </section>

        <p class="sheet__hint sheet__hint--accent">
          系统离线音色不支持句内定位，快进 / 快退会切换整句；倍速上限为 2.0x。
        </p>

        <button
          type="button"
          class="btn btn--primary btn--block"
          onClick={() => {
            commitStepDraft();
            onClose();
          }}
        >
          完成
        </button>
      </div>
    </div>
  );
}
