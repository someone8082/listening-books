/**
 * 阅读与播放（V2.0 M1 二级页）
 */

import { showToast, updateAppSettings, useAppStore } from '../../state/store';
import { SettingsSubPage } from './SettingsSubPage';

const RATE_OPTIONS: readonly number[] = [0.75, 1, 1.25, 1.5, 2];

export function PlaybackSettingsPage() {
  const settings = useAppStore((state) => state.settings);
  const playback = settings.playback;

  return (
    <SettingsSubPage title="阅读与播放" subtitle="播放参数 · 章节切换与配音模式 · 文本拆分与缓存策略">
      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">播放参数</h2>
            <p class="settings-card__sub">倍速 · 快进/快退步长 · 预取句数</p>
          </div>
        </div>
        <div class="field">
          <span class="field__label">播放倍速</span>
          <div class="pill-row">
            {RATE_OPTIONS.map((rate) => (
              <button
                key={rate}
                type="button"
                class={`pill${Math.abs(playback.rate - rate) < 0.001 ? ' is-active' : ''}`}
                onClick={() => updateAppSettings({ playback: { rate } })}
              >
                {rate}×
              </button>
            ))}
          </div>
        </div>
        <div class="field-grid">
          <label class="field">
            <span class="field__label">快进 / 快退步长（秒）</span>
            <input
              type="number"
              class="text-input"
              min={1}
              max={60}
              value={playback.seekStepSec}
              onChange={(event) =>
                updateAppSettings({
                  playback: {
                    seekStepSec: Math.max(1, Math.min(60, Number(event.currentTarget.value) || 5)),
                  },
                })
              }
            />
          </label>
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
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">章节切换与配音模式</h2>
            <p class="settings-card__sub">全局强制单音色 · 自动连播</p>
          </div>
        </div>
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

      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">文本拆分与缓存策略</h2>
            <p class="settings-card__sub">预合成句数 · 请求间隔 · 429 冷却秒数（MiMo 严格串行）</p>
          </div>
        </div>
        <div class="field-grid">
          <label class="field">
            <span class="field__label">请求最小间隔（ms）</span>
            <input
              type="number"
              class="text-input"
              min={0}
              value={settings.mimo.minIntervalMs}
              onChange={(event) =>
                updateAppSettings({
                  mimo: { minIntervalMs: Math.max(0, Number(event.currentTarget.value) || 0) },
                })
              }
            />
          </label>
          <label class="field">
            <span class="field__label">429 冷却秒数</span>
            <input
              type="number"
              class="text-input"
              min={0}
              value={settings.mimo.rateLimitCooldownSec}
              onChange={(event) =>
                updateAppSettings({
                  mimo: { rateLimitCooldownSec: Math.max(0, Number(event.currentTarget.value) || 0) },
                })
              }
            />
          </label>
        </div>
        <button
          type="button"
          class="btn btn--ghost btn--block"
          onClick={() => showToast('缓存策略随 MiMo 配置只读生效，修改立即保存', 'info')}
        >
          当前以 MiMo 配置为准（修改即时保存）
        </button>
      </section>
    </SettingsSubPage>
  );
}
