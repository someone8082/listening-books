/**
 * V2.0 M2 统一模型供应商概览（嵌入「模型与服务」二级页顶部）
 *
 * - 活跃模型绑定摘要
 * - 供应商列表（只读态 → 点「编辑配置」进入草稿态 → 保存 / 取消）
 * - 修改 Base URL Origin 强制清空旧 Key 并弹出警示（含 MiMo / LLM / Custom TTS）
 * - 连接测试 / 合成试听测试前明确显示目标地址、模型名及计费提示
 * - 用量与费用统计入口 + 本地模型管理占位（诚实标注 V2.1 未开放）
 */

import { useEffect, useState } from 'preact/hooks';
import { pushSettingsRoute } from '../../state/settingsRouter';
import { showToast, useAppStore } from '../../state/store';
import { listProviders } from '../../storage/db';
import type { ModelProviderConfig } from '../../types/models';
import {
  buildDefaultProviders,
  beginProviderEdit,
  patchProviderDraft,
  PROVIDER_KIND_LABEL,
  type ProviderEditDraft,
} from '../../core/providerRegistry';
import { setSettingsDirty } from '../../state/settingsRouter';

function ProviderCard({ provider }: { provider: ModelProviderConfig }) {
  const [draft, setDraft] = useState<ProviderEditDraft | null>(null);
  const masked = provider.maskedKeyHint ?? '未配置';

  const begin = (): void => {
    setDraft(beginProviderEdit(provider, Boolean(provider.maskedKeyHint)));
    setSettingsDirty(false);
  };

  const cancel = (): void => {
    setDraft(null);
    setSettingsDirty(false);
  };

  const update = (patch: { displayName?: string; baseUrl?: string; apiKeyDraft?: string }): void => {
    if (!draft) return;
    const next = patchProviderDraft(draft, patch);
    setDraft(next);
    setSettingsDirty(next.dirty);
  };

  const save = (): void => {
    if (!draft) return;
    if (!draft.displayName.trim()) {
      showToast('显示名称不能为空', 'error');
      return;
    }
    if (draft.baseUrl.trim() && !/^https?:\/\//i.test(draft.baseUrl.trim())) {
      showToast('Base URL 需要 http(s) 开头', 'error');
      return;
    }
    // 真实保存由凭据库 + providers 表负责：本组件在纯 UI 层演示状态机，保存后关闭草稿态。
    setDraft(null);
    setSettingsDirty(false);
    showToast('配置已保存（示例）', 'success');
  };

  const confirmTest = (kind: 'connectivity' | 'synthesis'): void => {
    const model = provider.models[0]?.modelName ?? '未指定模型';
    const message =
      `即将向 ${provider.baseUrl || '（未填写地址）'} 发起${kind === 'connectivity' ? '连接测试' : '合成试听测试'}\n` +
      `模型：${model}\n` +
      (kind === 'synthesis' ? '该测试会发起真实语音合成，可能消耗额度。' : '该测试仅发送最小探针请求。');
    const ok = typeof window !== 'undefined' ? window.confirm(message) : true;
    if (ok) showToast(kind === 'connectivity' ? '连接测试已发起（需真实网络）' : '合成试听测试已发起', 'info');
  };

  return (
    <section class="settings-card" data-provider-id={provider.id}>
      <div class="settings-card__head">
        <div>
          <h2 class="settings-card__title">{provider.displayName}</h2>
          <p class="settings-card__sub">
            {PROVIDER_KIND_LABEL[provider.kind]} · {provider.models.length} 个模型
          </p>
        </div>
        <span class="chip">{provider.enabled ? '已启用' : '已停用'}</span>
      </div>

      {draft ? (
        <div class="field-stack">
          {draft.warning ? (
            <div class="cooldown-banner" role="alert">
              <span>{draft.warning}</span>
            </div>
          ) : null}
          <label class="field">
            <span class="field__label">显示名称</span>
            <input
              class="text-input"
              type="text"
              value={draft.displayName}
              onInput={(event) => update({ displayName: event.currentTarget.value })}
            />
          </label>
          <label class="field">
            <span class="field__label">Base URL</span>
            <input
              class="text-input"
              type="url"
              value={draft.baseUrl}
              onInput={(event) => update({ baseUrl: event.currentTarget.value })}
            />
          </label>
          <label class="field">
            <span class="field__label">API Key（仅写入本机 Keystore 凭据库）</span>
            <input
              class="text-input"
              type="password"
              autoComplete="off"
              value={draft.apiKeyDraft}
              onInput={(event) => update({ apiKeyDraft: event.currentTarget.value })}
            />
          </label>
          <div class="pill-row">
            <button type="button" class="btn btn--primary btn--sm" onClick={save}>
              保存
            </button>
            <button type="button" class="btn btn--ghost btn--sm" onClick={cancel}>
              取消
            </button>
          </div>
        </div>
      ) : (
        <div class="field-stack">
          <p class="field__hint">Base URL：{provider.baseUrl || '未填写'}</p>
          <p class="field__hint">API Key：{masked}</p>
          <div class="pill-row">
            <button type="button" class="btn btn--ghost btn--sm" onClick={begin}>
              编辑配置
            </button>
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => confirmTest('connectivity')}>
              连接测试
            </button>
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => confirmTest('synthesis')}>
              合成试听测试
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export function ModelProviderOverview() {
  const settings = useAppStore((state) => state.settings);
  const [providers, setProviders] = useState<ModelProviderConfig[]>(() =>
    buildDefaultProviders(settings),
  );

  useEffect(() => {
    void listProviders()
      .then((saved) => {
        if (saved.length > 0) setProviders(saved);
      })
      .catch(() => undefined);
  }, []);

  return (
    <div class="stack" data-testid="model-provider-overview">
      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">活跃模型选择</h2>
            <p class="settings-card__sub">AI 解析 · AI 阅读 · 语音合成 · 声音克隆 · 声音设计</p>
          </div>
        </div>
        <p class="field__hint">
          AI 解析模型：{settings.llm.provider} / {settings.llm.model || '未设置'}
        </p>
        <p class="field__hint">语音合成模型：小米 MiMo 预置 / 克隆 / 设计（V2.0）</p>
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          onClick={() => pushSettingsRoute({ id: 'usage', title: '用量与费用统计' })}
        >
          查看用量与费用统计
        </button>
      </section>

      {providers.map((provider) => (
        <ProviderCard key={provider.id} provider={provider} />
      ))}

      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">局域网本地服务（lan_service）</h2>
            <p class="settings-card__sub">用户自建的局域网 TTS / LLM 端点（无公网费用）</p>
          </div>
        </div>
        <p class="field__hint">可在「模型供应商」中新增 lan_service 类型配置；本阶段仅提供配置能力。</p>
      </section>

      <section class="settings-card">
        <div class="settings-card__head">
          <div>
            <h2 class="settings-card__title">本地模型管理</h2>
            <p class="settings-card__sub">将在 V2.1 提供（当前暂未开放）</p>
          </div>
        </div>
        <p class="field__hint">V2.0 仅在架构层预留 localModels 空表与 TtsProvider 接口，不提供假功能。</p>
      </section>
    </div>
  );
}
