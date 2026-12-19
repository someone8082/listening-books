import { describe, expect, it } from 'vitest';
import {
  capabilitiesForEngine,
  createMimoTtsProvider,
  createTtsProviderRegistry,
  providerIdForEngine,
  registerBuiltinTtsProviders,
} from '../src/core/ttsProvider';

describe('TtsProvider 统一注册表', () => {
  it('注册 / 获取 / 列表；重复注册抛错', () => {
    const registry = createTtsProviderRegistry();
    const provider = createMimoTtsProvider();
    registry.register(provider);
    expect(registry.get('mimo')).toBe(provider);
    expect(registry.list()).toHaveLength(1);
    expect(() => registry.register(createMimoTtsProvider())).toThrow();
  });

  it('registerBuiltinTtsProviders 注册 MiMo / 自定义 / 系统 / 本地占位 4 个 provider', async () => {
    const registry = createTtsProviderRegistry();
    registerBuiltinTtsProviders(registry);
    expect(registry.list().map((p) => p.id).sort()).toEqual(
      ['local-native', 'mimo', 'openai-compatible-tts', 'system-tts'].sort(),
    );
    const cloneCapable = await registry.listByCapability('clone');
    expect(cloneCapable.map((p) => p.id)).toContain('mimo');
    const localCapable = await registry.listByCapability('localOffline');
    expect(localCapable.map((p) => p.id)).toContain('system-tts');
  });

  it('本地模型占位明确不可用（不展示假功能）', async () => {
    const registry = createTtsProviderRegistry();
    registerBuiltinTtsProviders(registry);
    const local = registry.get('local-native')!;
    const caps = await local.getCapabilities();
    expect(caps.localOffline).toBe(false);
    await expect(
      local.synthesize({} as never, new AbortController().signal),
    ).rejects.toThrow('V2.1');
  });

  it('能力矩阵与引擎->provider 映射', () => {
    expect(capabilitiesForEngine('mimo_clone')?.clone).toBe(true);
    expect(capabilitiesForEngine('mimo_design')?.design).toBe(true);
    expect(capabilitiesForEngine('system_tts')?.requiresNetwork).toBe(false);
    expect(providerIdForEngine('mimo_preset')).toBe('mimo');
    expect(providerIdForEngine('system_tts')).toBe('system-tts');
  });

  it('synthesize 委派注入实现（未接线时显式报错）', async () => {
    const provider = createMimoTtsProvider(async () => ({
      mimeType: 'audio/mpeg',
      sizeBytes: 3,
      bytes: new Uint8Array([1, 2, 3]),
    }));
    const result = await provider.synthesize({} as never, new AbortController().signal);
    expect(result.sizeBytes).toBe(3);
    await expect(
      createMimoTtsProvider().synthesize({} as never, new AbortController().signal),
    ).rejects.toThrow('MIMO_TTS_SYNTHESIZE_NOT_WIRED');
  });
});
