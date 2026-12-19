/**
 * V2.0 M3 统一语音合成调度接口（TtsProvider）
 *
 * 把现有 MiMo 三模型 / Custom TTS / System TTS 收口到统一注册表；
 * 为 V2.1/V2.2 本地模型（local_tts / local_clone / local_design）留出标准插槽。
 *
 * 本文件为纯 TypeScript，不依赖 Preact / DOM；实际合成函数可由引擎适配器注入。
 */

import type {
  AudioMimeType,
  CloneSceneMode,
  ModelEndpointSpec,
  ModelProviderConfig,
  VoiceAsset,
} from '../types/models';
import { MIMO_PRESET_VOICES } from './mimoTts';

export interface TtsCapabilities {
  preset: boolean;
  clone: boolean;
  design: boolean;
  localOffline: boolean;
  streaming: boolean;
  supportsSpeedParam: boolean;
  supportsStylePrompt: boolean;
  supportsNativeBackgroundCache: boolean;
  requiresNetwork: boolean;
}

export interface SynthesisRequest {
  bookId: string;
  cacheKey: string;
  legacyCacheKey?: string;
  text: string;
  cleanedText: string;
  voice: VoiceAsset;
  provider: ModelProviderConfig;
  model: ModelEndpointSpec;
  styleTag?: string;
  inlineTag?: string;
  directingHint?: string;
  sceneMode?: CloneSceneMode;
  roleStyle?: string;
  outputFormat: 'mp3' | 'wav';
  rate?: number;
  forceRefresh?: boolean;
}

export interface SynthesisResult {
  mimeType: AudioMimeType;
  /** Web/云端返回字节；Android 本地模型优先返回原生文件 URI，避免 Bridge Base64 大复制 */
  bytes?: Uint8Array;
  nativeFileUri?: string;
  sizeBytes: number;
  durationSec?: number;
  rtf?: number;
  fromCache?: boolean;
}

export interface TtsProvider {
  readonly id: string;
  readonly kind: string;
  readonly name: string;

  getCapabilities(): Promise<TtsCapabilities>;
  listVoices(provider: ModelProviderConfig): Promise<VoiceAsset[]>;
  synthesize(request: SynthesisRequest, signal: AbortSignal): Promise<SynthesisResult>;
  cancel(taskId?: string): Promise<void>;
  dispose(): Promise<void>;
}

export class TtsProviderRegistry {
  private readonly providers = new Map<string, TtsProvider>();

  register(provider: TtsProvider): void {
    if (this.providers.has(provider.id)) {
      throw new Error(`TtsProvider 已注册：${provider.id}`);
    }
    this.providers.set(provider.id, provider);
  }

  get(id: string): TtsProvider | undefined {
    return this.providers.get(id);
  }

  list(): TtsProvider[] {
    return [...this.providers.values()];
  }

  async listByCapability(capability: keyof TtsCapabilities): Promise<TtsProvider[]> {
    const matched: TtsProvider[] = [];
    for (const provider of this.providers.values()) {
      const caps = await provider.getCapabilities();
      if (caps[capability]) matched.push(provider);
    }
    return matched;
  }

  async synthesize(providerId: string, request: SynthesisRequest, signal: AbortSignal): Promise<SynthesisResult> {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`未找到 TtsProvider：${providerId}`);
    return provider.synthesize(request, signal);
  }

  async cancel(providerId: string, taskId?: string): Promise<void> {
    await this.providers.get(providerId)?.cancel(taskId);
  }

  async disposeAll(): Promise<void> {
    for (const provider of this.providers.values()) await provider.dispose();
    this.providers.clear();
  }
}

export function createTtsProviderRegistry(): TtsProviderRegistry {
  return new TtsProviderRegistry();
}

export const ttsProviderRegistry = createTtsProviderRegistry();

// ---------------------------------------------------------------------------
// 引擎能力矩阵（V2.0 既有引擎）
// ---------------------------------------------------------------------------

export const ENGINE_TTS_CAPABILITIES: Record<string, TtsCapabilities> = {
  mimo_preset: {
    preset: true,
    clone: false,
    design: false,
    localOffline: false,
    streaming: false,
    supportsSpeedParam: false,
    supportsStylePrompt: true,
    supportsNativeBackgroundCache: true,
    requiresNetwork: true,
  },
  mimo_clone: {
    preset: false,
    clone: true,
    design: false,
    localOffline: false,
    streaming: false,
    supportsSpeedParam: false,
    supportsStylePrompt: true,
    supportsNativeBackgroundCache: true,
    requiresNetwork: true,
  },
  mimo_design: {
    preset: false,
    clone: false,
    design: true,
    localOffline: false,
    streaming: false,
    supportsSpeedParam: false,
    supportsStylePrompt: true,
    supportsNativeBackgroundCache: true,
    requiresNetwork: true,
  },
  custom_tts: {
    preset: true,
    clone: false,
    design: false,
    localOffline: false,
    streaming: false,
    supportsSpeedParam: false,
    supportsStylePrompt: false,
    supportsNativeBackgroundCache: true,
    requiresNetwork: true,
  },
  system_tts: {
    preset: true,
    clone: false,
    design: false,
    localOffline: true,
    streaming: false,
    supportsSpeedParam: true,
    supportsStylePrompt: false,
    supportsNativeBackgroundCache: false,
    requiresNetwork: false,
  },
};

export function capabilitiesForEngine(engine: string): TtsCapabilities | undefined {
  return ENGINE_TTS_CAPABILITIES[engine];
}

export type TtsEngineKey = 'mimo_clone' | 'mimo_design' | 'mimo_preset' | 'custom_tts' | 'system_tts';

/** 引擎 -> TtsProvider 注册 id（V2.0 内置映射） */
export const ENGINE_TO_PROVIDER_ID: Record<TtsEngineKey, string> = {
  mimo_preset: 'mimo',
  mimo_clone: 'mimo',
  mimo_design: 'mimo',
  custom_tts: 'openai-compatible-tts',
  system_tts: 'system-tts',
};

export function providerIdForEngine(engine: TtsEngineKey): string {
  return ENGINE_TO_PROVIDER_ID[engine];
}

// ---------------------------------------------------------------------------
// 既有引擎的 Provider 适配器（能力元数据与 listVoices；synthesize 委托可注入实现）
// ---------------------------------------------------------------------------

type SynthesizeImpl = (request: SynthesisRequest, signal: AbortSignal) => Promise<SynthesisResult>;

function emptyCapabilities(): TtsCapabilities {
  return {
    preset: false,
    clone: false,
    design: false,
    localOffline: false,
    streaming: false,
    supportsSpeedParam: false,
    supportsStylePrompt: false,
    supportsNativeBackgroundCache: false,
    requiresNetwork: true,
  };
}

function makeVoiceAssetFromPreset(id: string, name: string): VoiceAsset {
  return {
    id: `voice:mimo:preset:${id}`,
    name,
    notes: '',
    tags: [],
    favorite: false,
    gender: 'neutral',
    ageGroup: 'youth',
    category: 'cloud_preset',
    providerId: 'provider-mimo-default',
    externalVoiceId: id,
    version: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}

export function createMimoTtsProvider(impl?: SynthesizeImpl): TtsProvider {
  const capabilities: TtsCapabilities = {
    preset: true,
    clone: true,
    design: true,
    localOffline: false,
    streaming: false,
    supportsSpeedParam: false,
    supportsStylePrompt: true,
    supportsNativeBackgroundCache: true,
    requiresNetwork: true,
  };
  return {
    id: 'mimo',
    kind: 'mimo',
    name: '小米 MiMo 语音合成',
    getCapabilities: async () => capabilities,
    listVoices: async () => MIMO_PRESET_VOICES.map((v) => makeVoiceAssetFromPreset(v.id, v.label)),
    synthesize: async (request, signal) => {
      if (!impl) throw new Error('MIMO_TTS_SYNTHESIZE_NOT_WIRED');
      return impl(request, signal);
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
  };
}

export function createOpenAiCompatibleTtsProvider(impl?: SynthesizeImpl): TtsProvider {
  const capabilities = { ...emptyCapabilities(), preset: true, supportsNativeBackgroundCache: true };
  return {
    id: 'openai-compatible-tts',
    kind: 'custom_tts',
    name: '自定义 / 局域网 OpenAI 兼容 TTS',
    getCapabilities: async () => capabilities,
    listVoices: async () => [],
    synthesize: async (request, signal) => {
      if (!impl) throw new Error('CUSTOM_TTS_SYNTHESIZE_NOT_WIRED');
      return impl(request, signal);
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
  };
}

export function createSystemTtsProvider(impl?: SynthesizeImpl): TtsProvider {
  const capabilities = { ...emptyCapabilities(), preset: true, localOffline: true, supportsSpeedParam: true, requiresNetwork: false };
  return {
    id: 'system-tts',
    kind: 'system_tts',
    name: '系统离线语音',
    getCapabilities: async () => capabilities,
    listVoices: async () => [],
    synthesize: async (request, signal) => {
      if (!impl) throw new Error('SYSTEM_TTS_SYNTHESIZE_NOT_WIRED');
      return impl(request, signal);
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
  };
}

/** V2.1/V2.2 本地模型的预留插槽（V2.0 明确不可用，绝不展示假功能） */
export function createLocalNativeTtsPlaceholder(): TtsProvider {
  return {
    id: 'local-native',
    kind: 'local_device',
    name: '本机离线模型（V2.1 预留）',
    getCapabilities: async () => emptyCapabilities(),
    listVoices: async () => [],
    synthesize: async () => {
      throw new Error('本地模型将在 V2.1 提供（当前暂未开放）');
    },
    cancel: async () => undefined,
    dispose: async () => undefined,
  };
}

/** 把所有 V2.0 既有引擎注册进默认注册表 */
export function registerBuiltinTtsProviders(registry: TtsProviderRegistry): void {
  registry.register(createMimoTtsProvider());
  registry.register(createOpenAiCompatibleTtsProvider());
  registry.register(createSystemTtsProvider());
  registry.register(createLocalNativeTtsPlaceholder());
}
