import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  patchSettings,
  saveSettings,
} from '../src/storage/settings';

const STORAGE_KEY = 'qinggu_tts_settings_v1';

let store = new Map<string, string>();

function installLocalStorageMock(): void {
  store = new Map<string, string>();
  const mock: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mock,
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  installLocalStorageMock();
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('DEFAULT_SETTINGS', () => {
  it('显式声明可选的 globalDefaultClonedVoiceId，避免被合并规则丢弃', () => {
    expect(Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, 'globalDefaultClonedVoiceId')).toBe(
      true,
    );
  });

  it('默认值符合规格 v1.1（倍速 1.0 / 快进 5s / MiMo 默认 api-key 与 30 RPM 节流）', () => {
    expect(DEFAULT_SETTINGS.theme).toBe('dark');
    expect(DEFAULT_SETTINGS.playback.rate).toBe(1);
    expect(DEFAULT_SETTINGS.playback.seekStepSec).toBe(5);
    expect(DEFAULT_SETTINGS.playback.prefetchCount).toBe(2);
    expect(DEFAULT_SETTINGS.mimo.authHeader).toBe('api-key');
    expect(DEFAULT_SETTINGS.mimo.cloneModel).toBe('mimo-v2.5-tts-voiceclone');
    expect(DEFAULT_SETTINGS.mimo.designModel).toBe('mimo-v2.5-tts-voicedesign');
    expect(DEFAULT_SETTINGS.mimo.presetModel).toBe('mimo-v2.5-tts');
    expect(DEFAULT_SETTINGS.mimo.globalStyle).toBe('');
    expect(DEFAULT_SETTINGS.mimo.minIntervalMs).toBe(2000);
    expect(DEFAULT_SETTINGS.mimo.rateLimitCooldownSec).toBe(90);
  });
});

describe('globalDefaultClonedVoiceId 持久化', () => {
  it('patch 后可读回，并真正写入 localStorage', () => {
    patchSettings({ globalDefaultClonedVoiceId: 'voice-1' });

    expect(loadSettings().globalDefaultClonedVoiceId).toBe('voice-1');
    const raw = store.get(STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw ?? '{}').globalDefaultClonedVoiceId).toBe('voice-1');
  });

  it('显式传 undefined 可清除该设置', () => {
    patchSettings({ globalDefaultClonedVoiceId: 'voice-1' });
    patchSettings({ globalDefaultClonedVoiceId: undefined });

    expect(loadSettings().globalDefaultClonedVoiceId).toBeUndefined();
  });

  it('存储中写入该字段时能被 loadSettings 读回', () => {
    store.set(STORAGE_KEY, JSON.stringify({ globalDefaultClonedVoiceId: 'voice-9' }));
    expect(loadSettings().globalDefaultClonedVoiceId).toBe('voice-9');
  });
});

describe('globalStyle 默认值与迁移', () => {
  it('默认全局风格为空，不再强塞「自然、清晰地朗读」', () => {
    expect(DEFAULT_SETTINGS.mimo.globalStyle).toBe('');
  });

  it('旧 localStorage 里的历史默认值会被迁移为空', () => {
    store.set(STORAGE_KEY, JSON.stringify({ mimo: { globalStyle: '自然、清晰地朗读' } }));
    expect(loadSettings().mimo.globalStyle).toBe('');
  });

  it('用户自定义的全局风格会被保留', () => {
    store.set(STORAGE_KEY, JSON.stringify({ mimo: { globalStyle: '语速偏慢，语气温和' } }));
    expect(loadSettings().mimo.globalStyle).toBe('语速偏慢，语气温和');
  });
});

describe('mergeDeep 行为', () => {
  it('局部 patch 不影响其它嵌套默认值', () => {
    patchSettings({ playback: { rate: 1.5 } });
    const settings = loadSettings();

    expect(settings.playback.rate).toBe(1.5);
    expect(settings.playback.seekStepSec).toBe(5);
    expect(settings.playback.prefetchCount).toBe(2);
    expect(settings.mimo.cloneModel).toBe('mimo-v2.5-tts-voiceclone');
  });

  it('未知键被丢弃，不会污染设置对象', () => {
    store.set(
      STORAGE_KEY,
      JSON.stringify({ theme: 'light', evil: true, playback: { rate: 2, hack: 1 } }),
    );
    const settings = loadSettings();

    expect(settings.theme).toBe('light');
    expect(settings.playback.rate).toBe(2);
    expect((settings as unknown as Record<string, unknown>).evil).toBeUndefined();
    expect((settings.playback as unknown as Record<string, unknown>).hack).toBeUndefined();
  });

  it('损坏的 JSON 回退默认值而不抛错', () => {
    store.set(STORAGE_KEY, '{ this is not json');
    expect(loadSettings().theme).toBe('dark');
  });

  it('修改设置不会污染 DEFAULT_SETTINGS', () => {
    patchSettings({ playback: { rate: 3 } });

    expect(DEFAULT_SETTINGS.playback.rate).toBe(1);
    expect(loadSettings().playback).not.toBe(DEFAULT_SETTINGS.playback);
  });

  it('没有 localStorage 时返回默认值的副本', () => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    const settings = loadSettings();
    expect(settings.theme).toBe('dark');
    expect(settings).not.toBe(DEFAULT_SETTINGS);
  });
});

describe('saveSettings', () => {
  it('可完整往返', () => {
    const custom = { ...loadSettings(), theme: 'light' as const };
    saveSettings(custom);
    expect(loadSettings().theme).toBe('light');
  });
});

describe('MiMo LLM 旧预设迁移', () => {
  it('官方端点下旧模型 mimo-v2 迁移为 mimo-v2.6-flash', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: { provider: 'mimo', apiKey: 'x', baseUrl: 'https://api.xiaomimimo.com/v1', model: 'mimo-v2' },
      }),
    );
    expect(loadSettings().llm.model).toBe('mimo-v2.6-flash');
  });

  it('非官方自定义模型名保持不变', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: { provider: 'custom', apiKey: 'x', baseUrl: 'https://my-llm.example/v1', model: 'my-model' },
      }),
    );
    expect(loadSettings().llm.model).toBe('my-model');
  });

  it('provider 仍是 mimo 但地址改成第三方时，不改写模型名', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: { provider: 'mimo', apiKey: 'x', baseUrl: 'https://my-proxy.example/v1', model: 'mimo-v2' },
      }),
    );
    expect(loadSettings().llm.model).toBe('mimo-v2');
  });

  it('Token Plan 官方端点同样迁移', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: {
          provider: 'mimo',
          apiKey: 'x',
          baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
          model: 'mimo-v2',
        },
      }),
    );
    expect(loadSettings().llm.model).toBe('mimo-v2.6-flash');
  });

  it('伪造的相似域名（xiaomimimo.com.evil.com）不迁移', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: { provider: 'mimo', apiKey: 'x', baseUrl: 'https://xiaomimimo.com.evil.com/v1', model: 'mimo-v2' },
      }),
    );
    expect(loadSettings().llm.model).toBe('mimo-v2');
  });

  it('DeepSeek 旧模型名在官方端点迁移为 deepseek-flash', () => {
    for (const model of ['deepseek-chat', 'deepseek-reasoner']) {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          llm: { provider: 'deepseek', apiKey: 'x', baseUrl: 'https://api.deepseek.com/v1', model },
        }),
      );
      expect(loadSettings().llm.model).toBe('deepseek-flash');
    }
  });

  it('第三方端点上的 deepseek-chat 保持原样', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: {
          provider: 'deepseek',
          apiKey: 'x',
          baseUrl: 'https://my-proxy.example/v1',
          model: 'deepseek-chat',
        },
      }),
    );
    expect(loadSettings().llm.model).toBe('deepseek-chat');
  });

  it('默认 LLM 使用未停用的 deepseek-flash', () => {
    expect(DEFAULT_SETTINGS.llm.model).toBe('deepseek-flash');
  });

  it('Gemini 官方端点上的 gemini-2.5-flash 迁移为 gemini-3.5-flash-lite', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: {
          provider: 'gemini',
          apiKey: 'x',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          model: 'gemini-2.5-flash',
        },
      }),
    );
    expect(loadSettings().llm.model).toBe('gemini-3.5-flash-lite');
  });

  it('第三方端点上的 gemini-2.5-flash 不迁移', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        llm: { provider: 'custom', apiKey: 'x', baseUrl: 'https://proxy.example/v1', model: 'gemini-2.5-flash' },
      }),
    );
    expect(loadSettings().llm.model).toBe('gemini-2.5-flash');
  });
});

describe('切换 LLM 端点时的 Key 保护', () => {
  function seed(llm: Record<string, unknown>): void {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ llm }));
  }

  it('切换到另一家预设会清空旧 Key', () => {
    seed({
      provider: 'deepseek',
      apiKey: 'sk-old',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
    });

    const next = patchSettings({
      llm: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.1-terra' },
    });

    expect(next.llm.apiKey).toBe('');
    expect(loadSettings().llm.apiKey).toBe('');
  });

  it('手动修改 Base URL 主机也会清空', () => {
    seed({
      provider: 'deepseek',
      apiKey: 'sk-old',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
    });
    expect(patchSettings({ llm: { baseUrl: 'https://my-proxy.example/v1' } }).llm.apiKey).toBe('');
  });

  it('同主机改路径或只改模型时保留 Key', () => {
    seed({
      provider: 'deepseek',
      apiKey: 'sk-old',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
    });
    expect(patchSettings({ llm: { baseUrl: 'https://api.deepseek.com/v1beta' } }).llm.apiKey).toBe(
      'sk-old',
    );
    expect(patchSettings({ llm: { model: 'deepseek-v4-pro' } }).llm.apiKey).toBe('sk-old');
  });

  it('端口变化同样视为换端点', () => {
    seed({
      provider: 'custom',
      apiKey: 'sk-old',
      baseUrl: 'https://proxy.example:8443/v1',
      model: 'mystery',
    });
    expect(patchSettings({ llm: { baseUrl: 'https://proxy.example:9443/v1' } }).llm.apiKey).toBe('');
  });
});
