import { describe, expect, it } from 'vitest';
import {
  ORIGIN_CHANGE_WARNING,
  buildDefaultBindings,
  buildDefaultProviders,
  beginProviderEdit,
  isOriginChange,
  maskSecret,
  patchProviderDraft,
  providerCredentialRef,
  MIMO_DEFAULT_PROVIDER_ID,
  CUSTOM_TTS_DEFAULT_PROVIDER_ID,
  llmProviderIdLegacy,
} from '../src/core/providerRegistry';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { ModelProviderConfig } from '../src/types/models';

const provider: ModelProviderConfig = {
  id: 'p1',
  displayName: '测试供应商',
  kind: 'openai_compatible',
  baseUrl: 'https://api.example.com/v1',
  authHeader: 'bearer',
  credentialRef: 'cred:p1',
  maskedKeyHint: 'sk-ab••••9f',
  models: [],
  defaultModelByCapability: {},
  enabled: true,
  timeoutMs: 60000,
  maxRetries: 2,
  updatedAt: 1,
};

describe('providerRegistry 默认投影', () => {
  it('由 V1.0 设置确定性生成 MiMo / LLM 供应商与绑定', () => {
    const providers = buildDefaultProviders(DEFAULT_SETTINGS, 1000);
    expect(providers.map((p) => p.id)).toContain(MIMO_DEFAULT_PROVIDER_ID);
    expect(providers.map((p) => p.id)).toContain(llmProviderIdLegacy(DEFAULT_SETTINGS.llm.provider));
    const mimo = providers.find((p) => p.id === MIMO_DEFAULT_PROVIDER_ID)!;
    expect(mimo.models.map((m) => m.capabilities[0])).toEqual(['tts_preset', 'tts_clone', 'tts_design']);
    expect(mimo.credentialRef).toBe(providerCredentialRef(MIMO_DEFAULT_PROVIDER_ID));

    const bindings = buildDefaultBindings(DEFAULT_SETTINGS);
    expect(bindings.aiParse?.providerId).toBe(llmProviderIdLegacy(DEFAULT_SETTINGS.llm.provider));
    expect(bindings.ttsPreset?.providerId).toBe(MIMO_DEFAULT_PROVIDER_ID);
  });

  it('customTts 未配置时不生成 custom provider；启用时生成固定 ID', () => {
    expect(buildDefaultProviders(DEFAULT_SETTINGS).some((p) => p.id === CUSTOM_TTS_DEFAULT_PROVIDER_ID)).toBe(false);
    const enabled = {
      ...DEFAULT_SETTINGS,
      customTts: { ...DEFAULT_SETTINGS.customTts, enabled: true, baseUrl: 'https://tts.example.com/v1', model: 'tts-1', voice: 'alloy' },
    };
    const providers = buildDefaultProviders(enabled);
    expect(providers.some((p) => p.id === CUSTOM_TTS_DEFAULT_PROVIDER_ID)).toBe(true);
  });

  it('同一设置重复投影结果一致（幂等 / 确定性）', () => {
    const a = buildDefaultProviders(DEFAULT_SETTINGS, 42);
    const b = buildDefaultProviders(DEFAULT_SETTINGS, 42);
    expect(a).toEqual(b);
  });
});

describe('API Key / URL 防误触状态机', () => {
  it('maskSecret 脱敏：空为未配置，过短全掩码，长 Key 仅保留前后 2 位', () => {
    expect(maskSecret('')).toBe('未配置');
    expect(maskSecret('abcd')).toBe('••••');
    expect(maskSecret('sk-abcdef')).toBe('sk••••ef');
  });

  it('isOriginChange：同主机改路径不算，端口变化算，非法 URL 保守算变化', () => {
    expect(isOriginChange('https://api.example.com/v1', 'https://api.example.com/v1beta')).toBe(false);
    expect(isOriginChange('https://api.example.com/v1', 'https://api.example.com:8443/v1')).toBe(true);
    expect(isOriginChange('https://api.example.com/v1', 'http://api.example.com/v1')).toBe(true);
    expect(isOriginChange('', 'https://api.example.com/v1')).toBe(true);
  });

  it('开始编辑时是独立草稿，apiKeyDraft 为空（不回显已存 Key）', () => {
    const draft = beginProviderEdit(provider, true);
    expect(draft.mode).toBe('editing');
    expect(draft.apiKeyDraft).toBe('');
    expect(draft.dirty).toBe(false);
    expect(draft.hasSavedKey).toBe(true);
  });

  it('改 Origin：强制清空 apiKeyDraft 并给出警告', () => {
    let draft = beginProviderEdit(provider, true);
    draft = patchProviderDraft(draft, { apiKeyDraft: 'sk-new' });
    expect(draft.apiKeyDraft).toBe('sk-new');
    draft = patchProviderDraft(draft, { baseUrl: 'https://evil.example.com/v1' });
    expect(draft.apiKeyDraft).toBe('');
    expect(draft.originChanged).toBe(true);
    expect(draft.warning).toBe(ORIGIN_CHANGE_WARNING);
    expect(draft.dirty).toBe(true);
  });

  it('改显示名 / 同主机改路径不清 Key；无已存 Key 时换源不弹警告', () => {
    let draft = beginProviderEdit(provider, true);
    draft = patchProviderDraft(draft, { displayName: '新名字' });
    expect(draft.warning).toBeNull();
    draft = patchProviderDraft(draft, { baseUrl: 'https://api.example.com/v2' });
    expect(draft.warning).toBeNull();
    expect(draft.originChanged).toBe(false);

    let noKeyDraft = beginProviderEdit(provider, false);
    noKeyDraft = patchProviderDraft(noKeyDraft, { baseUrl: 'https://other.example.com/v1' });
    expect(noKeyDraft.warning).toBeNull();
  });
});
