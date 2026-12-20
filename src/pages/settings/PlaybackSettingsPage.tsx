import { useState } from 'preact/hooks';
import { updateAppSettings, useAppStore } from '../../state/store';
import { SpeedSeekSheet } from '../../components/SpeedSeekSheet';
import { setRate, setSeekStep, usePlayerSnapshot } from '../../state/player';
import { SettingsSubPage } from './SettingsSubPage';

export function PlaybackSettingsPage() {
  const playback = useAppStore((state) => state.settings.playback);
  const { rate, seekStepSec } = usePlayerSnapshot();
  const [open, setOpen] = useState(false);
  return (
    <SettingsSubPage title="播放设置">
      <SpeedSeekSheet open={open} rate={rate} seekStepSec={seekStepSec}
        onRateChange={setRate} onSeekStepChange={setSeekStep} onClose={() => setOpen(false)} />
      <section class="settings-card">
        <button type="button" class="btn btn--ghost btn--block" onClick={() => setOpen(true)}>
          倍速与跳转 · {rate}× / {seekStepSec} 秒
        </button>
        <div class="field-grid">
          <label class="field">
            <span class="field__label">预取句数</span>
            <input
              type="number"
              class="text-input"
              min={0}
              max={3}
              value={playback.prefetchCount}
              onChange={(event) =>
                updateAppSettings({
                  playback: {
                    prefetchCount: Math.max(0, Math.min(3, Number(event.currentTarget.value) || 0)),
                  },
                })
              }
            />
          </label>
        </div>
        <label class="switch-row">
          <span>屏幕常亮</span>
          <input
            type="checkbox"
            checked={playback.keepAwake}
            onChange={(event) => updateAppSettings({ playback: { keepAwake: event.currentTarget.checked } })}
          />
        </label>
        <label class="switch-row">
          <span>显示悬浮播放球</span>
          <input
            type="checkbox"
            checked={playback.floatingPill}
            onChange={(event) => updateAppSettings({ playback: { floatingPill: event.currentTarget.checked } })}
          />
        </label>
        <label class="switch-row">
          <span>每章开播前朗读章节标题</span>
          <input
            type="checkbox"
            checked={Boolean(playback.readChapterTitle)}
            onChange={(event) =>
              updateAppSettings({ playback: { readChapterTitle: event.currentTarget.checked } })
            }
          />
        </label>
      </section>

      <section class="settings-card">
        <label class="switch-row">
          <span>全局强制单音色通读（忽略多人配音）</span>
          <input
            type="checkbox"
            checked={playback.forceSingleVoice}
            onChange={(event) =>
              updateAppSettings({ playback: { forceSingleVoice: event.currentTarget.checked } })
            }
          />
        </label>
      </section>

    </SettingsSubPage>
  );
}
