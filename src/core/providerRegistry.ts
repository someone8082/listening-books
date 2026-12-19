/**
 * V2.0 M2 统一模型供应商注册表与防误触状态机（纯 TypeScript，无 DOM 依赖）
 *
 * - 供应商与模型解耦：一个供应商可挂多套模型（ModelEndpointSpec[]）
 * - API Key 与 URL 防误触：只读态 → 编辑草稿态 → 保存/取消；换 Origin 强制清空旧 Key
 * - 默认供应商由 V1.0 AppSettings 确定性投影（迁移可重入）
 */

import type {
  ActiveModelBindings,
  AppSettings,
  ModelCapability,
  ModelEndpointSpec,
  ModelProviderConfig,
  ProviderKind,
} from '../types/models';

export const PROVIDER_KIND_LABEL: Record<ProviderKind, string> = {
  mimo: '小米 MiMo',
  agnes: 'Agnes AI',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  openai_compatible: 'OpenAI 兼容服务',
  custom_tts: '自定义 TTS',
  lan_service: '局域网本地服务',
  local_device: '本机离线模型（V2.1 预留）',
};

export const MODEL_CAPABILITY_LABEL: Record<ModelCapability, string> = {
  ai_parse: 'AI 解析',
  ai_reader: 'AI 阅读',
  tts_preset: '语音合成（预置音色）',
  tts_clone: '声音克隆',
  tts_design: '声音设计',
  tts_local: '本机离线语音',
};

export const PROVIDER_CREDENTIAL_PREFIX = 'cred:';

export function providerCredentialRef(providerId: string): string {
  return `${PROVIDER_CREDENTIAL_PREFIX}${providerId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** URL 的 Origin 身份：protocol + host + port；非法 URL 返回 null */
export function normalizeOrigin(baseUrl: string): string | null {
  const raw = baseUrl.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

/**
 * 是否换了 Origin。任何一侧无法解析（空串 / 非法 URL）时按“变了”处理（保守安全）。
 * 同主机改路径（/v1 -> /v1beta）不算换 Origin。
 */
export function isOriginChange(prevUrl: string, nextUrl: string): boolean {
  if (prevUrl.trim() === nextUrl.trim()) return false;
  const before = normalizeOrigin(prevUrl);
  const after = normalizeOrigin(nextUrl);
  if (before === null || after === null) return true;
  return before !== after;
}

/** 脱敏展示：前 2 后 2，中间掩码；过短一律全掩码 */
export function maskSecret(secret: string): string {
  const raw = secret.trim();
  if (!raw) return '未配置';
  if (raw.length <= 4) return '••••';
  return `${raw.slice(0, 2)}••••${raw.slice(-2)}`;
}

export const ORIGIN_CHANGE_WARNING =
  '检测到服务器地址变更，已自动清空原密钥，防止将原密钥发送至新地址，请为新地址重新填写密钥。';

export type ProviderEditMode = 'readonly' | 'editing';

export interface ProviderEditDraft {
  providerId: string;
  mode: ProviderEditMode;
  displayName: string;
  baseUrl: string;
  authHeader: 'bearer' | 'api-key' | 'none';
  apiKeyDraft: string;
  originalBaseUrl: string;
  hasSavedKey: boolean;
  dirty: boolean;
  originChanged: boolean;
  warning: string | null;
}

/** 只读态 → 编辑态：生成独立草稿对象（不触碰原 provider） */
export function beginProviderEdit(provider: ModelProviderConfig, hasSavedKey: boolean): ProviderEditDraft {
  return {
    providerId: provider.id,
    mode: 'editing',
    displayName: provider.displayName,
    baseUrl: provider.baseUrl,
    authHeader: provider.authHeader,
    apiKeyDraft: '',
    originalBaseUrl: provider.baseUrl,
    hasSavedKey,
    dirty: false,
    originChanged: false,
    warning: null,
  };
}

export interface ProviderDraftPatch {
  displayName?: string;
  baseUrl?: string;
  authHeader?: 'bearer' | 'api-key' | 'none';
  apiKeyDraft?: string;
}

/**
 * 编辑草稿状态机核心：
 * - 修改 displayName / authHeader / apiKeyDraft 不清 Key
 * - 修改 baseUrl 导致 Origin 变化且原配置有 Key → 强制清空 apiKeyDraft 并弹警告
 * - Origin 变回原值：warning 清除但 apiKey 已被清空（需用户重填）
 */
export function patchProviderDraft(
  draft: ProviderEditDraft,
  patch: ProviderDraftPatch,
  hasSavedKey: boolean = draft.hasSavedKey,
): ProviderEditDraft {
  const next: ProviderEditDraft = { ...draft, ...patch, dirty: true, hasSavedKey };
  if (patch.baseUrl !== undefined && hasSavedKey) {
    const changed = isOriginChange(draft.originalBaseUrl, patch.baseUrl);
    if (changed) {
      next.apiKeyDraft = '';
      next.originChanged = true;
      next.warning = ORIGIN_CHANGE_WARNING;
    } else {
      next.originChanged = false;
      next.warning = null;
    }
  }
  if (patch.apiKeyDraft !== undefined) {
    // 用户主动输入新 Key 后警告可保留（提醒已清过旧 Key）
    next.apiKeyDraft = patch.apiKeyDraft;
  }
  return next;
}

/** 取消编辑：丢弃草稿，回到只读态（返回 null 表示不再处于草稿编辑态） */
export function cancelProviderEdit(_draft: ProviderEditDraft): null {
  return null;
}

export function isDraftDirty(draft: ProviderEditDraft | null): boolean {
  return Boolean(draft && draft.dirty);
}

// ---------------------------------------------------------------------------
// V1.0 AppSettings -> V2 ModelProviderConfig 确定性投影
// ---------------------------------------------------------------------------

export const MIMO_DEFAULT_PROVIDER_ID = 'provider-mimo-default';
export const CUSTOM_TTS_DEFAULT_PROVIDER_ID = 'provider-custom-tts-default';
export const LAN_DEFAULT_PROVIDER_ID = 'provider-lan-default';

export const MIMO_PRESET_MODEL_ID = 'mimo-preset';
export const MIMO_CLONE_MODEL_ID = 'mimo-clone';
export const MIMO_DESIGN_MODEL_ID = 'mimo-design';

export function llmProviderIdLegacy(provider: string): string {
  return `provider-llm-${provider}`;
}

function llmProviderKind(provider: string): ProviderKind {
  switch (provider) {
    case 'mimo':
      return 'mimo';
    case 'deepseek':
      return 'deepseek';
    case 'gemini':
      return 'gemini';
    case 'agnes':
      return 'agnes';
    default:
      return 'openai_compatible';
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;

/** 由 V1.0 设置生成 V2.0 供应商配置（确定性 ID，重复迁移幂等） */
export function buildDefaultProviders(settings: AppSettings, now = Date.now()): ModelProviderConfig[] {
  const providers: ModelProviderConfig[] = [];

  providers.push({
    id: MIMO_DEFAULT_PROVIDER_ID,
    displayName: '小米 MiMo 语音合成',
    kind: 'mimo',
    baseUrl: settings.mimo.baseUrl,
    authHeader: settings.mimo.authHeader,
    credentialRef: providerCredentialRef(MIMO_DEFAULT_PROVIDER_ID),
    models: [
      {
        id: MIMO_PRESET_MODEL_ID,
        modelName: settings.mimo.presetModel,
        displayName: 'MiMo 预置音色',
        capabilities: ['tts_preset'],
        deployment: 'cloud',
        pricingTier: 'verified_free',
        outputFormats: ['mp3', 'wav'],
        enabled: true,
      },
      {
        id: MIMO_CLONE_MODEL_ID,
        modelName: settings.mimo.cloneModel,
        displayName: 'MiMo 声音克隆',
        capabilities: ['tts_clone'],
        deployment: 'cloud',
        pricingTier: 'verified_free',
        outputFormats: ['mp3', 'wav'],
        enabled: true,
      },
      {
        id: MIMO_DESIGN_MODEL_ID,
        modelName: settings.mimo.designModel,
        displayName: 'MiMo 声音设计',
        capabilities: ['tts_design'],
        deployment: 'cloud',
        pricingTier: 'verified_free',
        outputFormats: ['mp3', 'wav'],
        enabled: true,
      },
    ],
    defaultModelByCapability: {
      tts_preset: MIMO_PRESET_MODEL_ID,
      tts_clone: MIMO_CLONE_MODEL_ID,
      tts_design: MIMO_DESIGN_MODEL_ID,
    },
    enabled: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    minIntervalMs: settings.mimo.minIntervalMs,
    cloneMinIntervalMs: settings.mimo.cloneMinIntervalMs,
    rateLimitCooldownSec: settings.mimo.rateLimitCooldownSec,
    updatedAt: now,
  });

  const llmId = llmProviderIdLegacy(settings.llm.provider);
  providers.push({
    id: llmId,
    displayName: `${PROVIDER_KIND_LABEL[llmProviderKind(settings.llm.provider)]}（AI 解析）`,
    kind: llmProviderKind(settings.llm.provider),
    baseUrl: settings.llm.baseUrl,
    authHeader: 'bearer',
    credentialRef: providerCredentialRef(llmId),
    models: [
      {
        id: `llm-${settings.llm.provider}-default`,
        modelName: settings.llm.model,
        displayName: settings.llm.model || 'AI 解析模型',
        capabilities: ['ai_parse', 'ai_reader'],
        deployment: 'cloud',
        pricingTier: 'unknown',
        supportsTemperature: true,
        enabled: true,
      },
    ],
    defaultModelByCapability: {
      ai_parse: `llm-${settings.llm.provider}-default`,
      ai_reader: `llm-${settings.llm.provider}-default`,
    },
    enabled: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    updatedAt: now,
  });

  if (settings.customTts.enabled || settings.customTts.baseUrl.trim() || settings.customTts.apiKey.trim()) {
    providers.push({
      id: CUSTOM_TTS_DEFAULT_PROVIDER_ID,
      displayName: '自定义 OpenAI 兼容 TTS',
      kind: 'custom_tts',
      baseUrl: settings.customTts.baseUrl,
      authHeader: 'bearer',
      credentialRef: providerCredentialRef(CUSTOM_TTS_DEFAULT_PROVIDER_ID),
      models: [
        {
          id: `custom-tts-${settings.customTts.model || 'default'}`,
          modelName: settings.customTts.model,
          displayName: settings.customTts.model || '自定义 TTS',
          capabilities: ['tts_preset'],
          deployment: 'cloud',
          pricingTier: 'unknown',
          outputFormats: ['mp3'],
          enabled: true,
        },
      ],
      defaultModelByCapability: {
        tts_preset: `custom-tts-${settings.customTts.model || 'default'}`,
      },
      enabled: settings.customTts.enabled,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxRetries: DEFAULT_MAX_RETRIES,
      updatedAt: now,
    });
  }

  return providers;
}

/** V1.0 设置下 AI 解析 / 语音合成 / 声音克隆 / 声音设计的默认活跃模型绑定 */
export function buildDefaultBindings(settings: AppSettings): ActiveModelBindings {
  const llmId = llmProviderIdLegacy(settings.llm.provider);
  const llmModelId = `llm-${settings.llm.provider}-default`;
  return {
    aiParse: { providerId: llmId, modelId: llmModelId },
    aiReader: { providerId: llmId, modelId: llmModelId },
    ttsPreset: { providerId: MIMO_DEFAULT_PROVIDER_ID, modelId: MIMO_PRESET_MODEL_ID },
    ttsClone: { providerId: MIMO_DEFAULT_PROVIDER_ID, modelId: MIMO_CLONE_MODEL_ID },
    ttsDesign: { providerId: MIMO_DEFAULT_PROVIDER_ID, modelId: MIMO_DESIGN_MODEL_ID },
  };
}

/** 仅允许外部导入/解析模块接触的字段白名单（反例：越界字段一律拒绝） */
export const EXTERNAL_PAYLOAD_FORBIDDEN_KEYS: readonly string[] = [
  'apiKey',
  'api_key',
  'baseUrl',
  'base_url',
  'provider',
  'providers',
  'settings',
  'credentialRef',
  'credential',
  'script',
  'javascript',
];

export function findForbiddenProviderField(value: unknown): string | null {
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) {
    if (EXTERNAL_PAYLOAD_FORBIDDEN_KEYS.includes(key)) return key;
  }
  return null;
}

export function findProviderModel(
  provider: ModelProviderConfig,
  modelId: string | undefined,
): ModelEndpointSpec | undefined {
  if (!modelId) return undefined;
  return provider.models.find((model) => model.id === modelId);
}
