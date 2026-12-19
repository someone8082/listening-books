/**
 * 外观与主题（V2.0 M1）
 * 主题模式（跟随系统 / 浅色 / 深色）+ 即时小卡片预览；字体与 4 档字号；
 * 阅读行间距 3 档（紧凑 1.55 / 标准 1.75 / 宽松 2.0）；恢复默认外观。
 */

import { DEFAULT_APPEARANCE } from '../../storage/settings';
import { showToast, updateAppSettings, useAppStore } from '../../state/store';
import type { FontScale, LineHeightScale, ThemeMode } from '../../types/models';
import { SettingsSubPage } from './SettingsSubPage';

const THEME_OPTIONS: ReadonlyArray<{ id: ThemeMode; label: string; hint: string }> = [
  { id: 'system', label: '跟随系统', hint: '跟随手机浅色 / 深色外观自动切换' },
  { id: 'light', label: '浅色模式', hint: '温润纸感浅色' },
  { id: 'dark', label: '深色模式', hint: '夜间护眼深色' },
];

const FONT_SCALE_OPTIONS: ReadonlyArray<{ id: FontScale; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'standard', label: '标准' },
  { id: 'comfortable', label: '舒适' },
  { id: 'large', label: '大号' },
];

const LINE_HEIGHT_OPTIONS: ReadonlyArray<{ id: LineHeightScale; label: string; value: string }> = [
  { id: 'compact', label: '紧凑', value: '1.55' },
  { id: 'standard', label: '标准', value: '1.75' },
  { id: 'relaxed', label: '宽松', value: '2.0' },
];

export function AppearanceSettingsPage() {
  const settings = useAppStore((state) => state.settings);
  const appearance = settings.appearance ?? DEFAULT_APPEARANCE;

  return (
    <SettingsSubPage title="外观与主题" subtitle="主题模式 · 字体与字号 · 阅读行间距">
      <section class="settings-card" data-testid="appearance-theme-section">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">主题模式</h2>
            <p class="settings-card__sub">选择「跟随系统」时监听 prefers-color-scheme 实时切换</p>
          </div>
        </div>
        <div class="theme-preview-grid" aria-hidden="true">
          {THEME_OPTIONS.map((option) => (
            <div
              key={option.id}
              class={`theme-preview-card theme-preview-card--${option.id}`}
              onClick={() => updateAppSettings({ appearance: { themeMode: option.id } })}
            >
              <span class="theme-preview-card__bar" />
              <span class="theme-preview-card__line" />
              <span class="theme-preview-card__line theme-preview-card__line--short" />
              <span class="theme-preview-card__label">{option.label}</span>
            </div>
          ))}
        </div>
        <div class="pill-row">
          {THEME_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              class={`pill${appearance.themeMode === option.id ? ' is-active' : ''}`}
              title={option.hint}
              onClick={() => updateAppSettings({ appearance: { themeMode: option.id } })}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p class="field__hint">当前生效：{appearance.themeMode === 'system' ? '跟随系统' : appearance.themeMode === 'dark' ? '深色' : '浅色'}</p>
      </section>

      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">字体与字号</h2>
            <p class="settings-card__sub">无衬线 / 宋体 · 4 档字号</p>
          </div>
        </div>
        <div class="pill-row">
          <button
            type="button"
            class={`pill${appearance.readingFont === 'sans' ? ' is-active' : ''}`}
            onClick={() => updateAppSettings({ appearance: { readingFont: 'sans' } })}
          >
            无衬线
          </button>
          <button
            type="button"
            class={`pill${appearance.readingFont === 'serif' ? ' is-active' : ''}`}
            onClick={() => updateAppSettings({ appearance: { readingFont: 'serif' } })}
          >
            宋体
          </button>
        </div>
        <div class="segmented" role="group" aria-label="字号档位">
          {FONT_SCALE_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              class={`segmented__item${appearance.fontScale === option.id ? ' is-active' : ''}`}
              onClick={() => updateAppSettings({ appearance: { fontScale: option.id } })}
            >
              {option.label}
            </button>
          ))}
        </div>
      </section>

      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">阅读行间距</h2>
            <p class="settings-card__sub">紧凑 1.55 / 标准 1.75 / 宽松 2.0</p>
          </div>
        </div>
        <div class="segmented" role="group" aria-label="阅读行间距">
          {LINE_HEIGHT_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              class={`segmented__item${appearance.lineHeightScale === option.id ? ' is-active' : ''}`}
              onClick={() => updateAppSettings({ appearance: { lineHeightScale: option.id } })}
            >
              {option.label} {option.value}
            </button>
          ))}
        </div>
      </section>

      <button
        type="button"
        class="btn btn--ghost btn--block"
        onClick={() => {
          updateAppSettings({ appearance: { ...DEFAULT_APPEARANCE } });
          showToast('已恢复默认外观', 'success');
        }}
      >
        恢复默认外观
      </button>
    </SettingsSubPage>
  );
}
