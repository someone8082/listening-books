/**
 * 小说解析（V2.0 M1 二级页）
 * AI 解析设置 + 外部解析工具入口（M4 完善）。
 */

import { pushSettingsRoute } from '../../state/settingsRouter';
import { useAppStore } from '../../state/store';
import { SettingsSubPage } from './SettingsSubPage';

export function ParsingSettingsPage() {
  const settings = useAppStore((state) => state.settings);

  return (
    <SettingsSubPage title="小说解析" subtitle="AI 解析设置 · 外部解析工具（网页版大模型）">
      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">AI 解析设置</h2>
            <p class="settings-card__sub">
              当前 AI 解析模型：{settings.llm.provider} · {settings.llm.model || '未设置'}
            </p>
          </div>
        </div>
        <p class="field__hint">
          AI 解析通过「本书 → 角色与音色 → AI 解析」发起；解析失败或中途退出后可在本书页继续。
        </p>
        <button
          type="button"
          class="btn btn--ghost btn--block"
          onClick={() => pushSettingsRoute({ id: 'models', title: '模型与服务' })}
        >
          前往「模型与服务」配置 AI 解析模型
        </button>
      </section>

      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">外部解析工具</h2>
            <p class="settings-card__sub">
              不依赖应用内 AI API Key：生成网页版大模型解析任务，导入结构化 JSON 结果
            </p>
          </div>
        </div>
        <button
          type="button"
          class="btn btn--primary btn--block"
          onClick={() => pushSettingsRoute({ id: 'external-annotation', title: '外部解析工具' })}
        >
          打开外部解析工具
        </button>
      </section>
    </SettingsSubPage>
  );
}
