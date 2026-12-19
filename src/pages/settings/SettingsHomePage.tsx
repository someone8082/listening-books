/**
 * 设置一级首页（V2.0 M1）：7 组二级入口卡片（图标 + 标题 + 实时摘要 + 箭头）
 * 行高 ≥ 56px，触控热区合规，适配安全区。
 */

import type { JSX } from 'preact';
import {
  BookOpenIcon,
  ChevronRightIcon,
  EyeIcon,
  PlayIcon,
  SettingsIcon,
  SoundWaveIcon,
  SparklesIcon,
  SunIcon,
  BooksIcon,
} from '../../components/icons';
import { formatAppBuildLabel } from '../../core/buildInfo';
import { pushSettingsRoute } from '../../state/settingsRouter';
import { useAppStore } from '../../state/store';
import { SETTINGS_GROUPS, type SettingsGroupIcon } from './settingsGroups';

const ICONS: Record<SettingsGroupIcon, (props: { size?: number }) => JSX.Element> = {
  voice: SoundWaveIcon,
  model: SparklesIcon,
  playback: PlayIcon,
  parsing: BookOpenIcon,
  appearance: SunIcon,
  storage: BooksIcon,
  about: EyeIcon,
};

const THEME_MODE_LABEL: Record<string, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

const FONT_SCALE_LABEL: Record<string, string> = {
  compact: '紧凑',
  standard: '标准',
  comfortable: '舒适',
  large: '大号',
};

const LINE_HEIGHT_LABEL: Record<string, string> = {
  compact: '紧凑',
  standard: '标准',
  relaxed: '宽松',
};

export function SettingsHomePage() {
  const settings = useAppStore((state) => state.settings);
  const clonedVoices = useAppStore((state) => state.clonedVoices);

  const appearance = settings.appearance ?? {
    themeMode: settings.theme,
    readingFont: settings.readingFont,
    fontScale: settings.fontScale,
    lineHeightScale: 'standard' as const,
  };

  const summaries: Record<string, string> = {
    voices: `${clonedVoices.length} 个克隆音色 · 默认：${
      settings.globalDefaultClonedVoiceId
        ? clonedVoices.find((voice) => voice.id === settings.globalDefaultClonedVoiceId)?.name ??
          '已设置'
        : settings.globalDefaultPresetVoice || '未设置'
    }`,
    models: `AI 解析：${settings.llm.provider} · ${settings.llm.model || '未设置'}`,
    playback: `倍速 ${settings.playback.rate}× · 快退步长 ${settings.playback.seekStepSec}s`,
    parsing: `AI 解析模型：${settings.llm.model || '未设置'} · 支持外部解析`,
    appearance: `主题：${THEME_MODE_LABEL[appearance.themeMode] ?? appearance.themeMode} · 字号 ${
      FONT_SCALE_LABEL[appearance.fontScale] ?? appearance.fontScale
    } · 行距 ${LINE_HEIGHT_LABEL[appearance.lineHeightScale] ?? appearance.lineHeightScale}`,
    storage: '存储空间 · 音频缓存 · 数据保护与恢复',
    about: `版本 ${formatAppBuildLabel()}`,
  };

  return (
    <div class="settings-home" data-testid="settings-home">
      <ul class="settings-home__list">
        {SETTINGS_GROUPS.map((group) => {
          const Icon = ICONS[group.icon] ?? SettingsIcon;
          return (
            <li key={group.id}>
              <button
                type="button"
                class="settings-home__row"
                data-settings-group={group.id}
                onClick={() => pushSettingsRoute({ id: group.id, title: group.title })}
              >
                <span class="settings-home__icon" aria-hidden="true">
                  <Icon size={20} />
                </span>
                <span class="settings-home__text">
                  <span class="settings-home__title">{group.title}</span>
                  <span class="settings-home__summary">{summaries[group.id] ?? group.hint}</span>
                </span>
                <span class="settings-home__arrow" aria-hidden="true">
                  <ChevronRightIcon size={18} />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
