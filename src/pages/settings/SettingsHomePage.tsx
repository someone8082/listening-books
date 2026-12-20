import { useSettingsScroll } from './SettingsSubPage';
import {
  BookOpenIcon, BooksIcon, ChevronRightIcon, MicIcon, PlayIcon,
  SettingsIcon, SoundWaveIcon, SparklesIcon, SunIcon,
} from '../../components/icons';
import { formatAppBuildLabel } from '../../core/buildInfo';
import { MIMO_PRESET_VOICES } from '../../core/mimoTts';
import { pushSettingsRoute } from '../../state/settingsRouter';
import { useAppStore } from '../../state/store';
import { usePlayerSnapshot } from '../../state/player';
import { SETTINGS_SECTIONS, type SettingsItemId } from './settingsGroups';

const ICONS = {
  voices: SoundWaveIcon, playback: PlayIcon, appearance: SunIcon,
  mimo: MicIcon, customTts: SparklesIcon, llm: BookOpenIcon,
  storage: BooksIcon, about: SettingsIcon,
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
  useSettingsScroll('settings-root');
  const settings = useAppStore((state) => state.settings);
  const clonedVoices = useAppStore((state) => state.clonedVoices);

  const appearance = settings.appearance;
  const { rate, seekStepSec } = usePlayerSnapshot();
  const defaultName = settings.globalDefaultClonedVoiceId
    ? clonedVoices.find((voice) => voice.id === settings.globalDefaultClonedVoiceId)?.name
    : MIMO_PRESET_VOICES.find((voice) => voice.id === settings.globalDefaultPresetVoice)?.label;
  const summaries: Record<SettingsItemId, string> = {
    voices: `${defaultName ? '默认 · ' + defaultName : MIMO_PRESET_VOICES.length + ' 个预置'} · ${clonedVoices.length} 个克隆`,
    playback: `${rate}× · 每次跳转 ${seekStepSec} 秒 · 预取 ${settings.playback.prefetchCount} 句`,
    mimo: `${settings.mimo.apiKey.trim() ? '已填写密钥' : '未填写密钥'} · 预置、克隆与声音设计`,
    customTts: settings.customTts.enabled ? settings.customTts.model || '已启用，待填写模型' : '未启用 · 兼容 OpenAI 语音接口',
    llm: `${settings.llm.apiKey.trim() ? '已填写密钥' : '未填写密钥'} · ${settings.llm.model || '待选择模型'}`,
    appearance: `主题：${THEME_MODE_LABEL[appearance.themeMode] ?? appearance.themeMode} · 字号 ${
      FONT_SCALE_LABEL[appearance.fontScale] ?? appearance.fontScale
    } · 行距 ${LINE_HEIGHT_LABEL[appearance.lineHeightScale] ?? appearance.lineHeightScale}`,
    storage: '清理音频缓存 · 备份与恢复',
    about: `${formatAppBuildLabel()} · 导出日志`,
  };

  return (
    <div class="settings-home" data-testid="settings-home">
      {SETTINGS_SECTIONS.map((section) => (
        <section key={section.title}>
          <h2>{section.title}</h2>
          <ul class="settings-home__list">
            {section.items.map((group) => {
              const Icon = ICONS[group.id];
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
                      <span class="settings-home__summary">{summaries[group.id]}</span>
                    </span>
                    <span class="settings-home__arrow" aria-hidden="true">
                      <ChevronRightIcon size={18} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
