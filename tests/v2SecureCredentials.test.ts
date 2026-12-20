import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  credentialBackend,
  getCredential,
  migratePlaintextCredentials,
  redactSecrets,
  removeCredential,
  setCredential,
  setSecureCredentialBridgeForTest,
} from '../src/core/secureCredentials';

import { initializeSettings, loadSettings, patchSettings, saveSettingsStrict } from '../src/storage/settings';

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
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true, writable: true });
}

beforeEach(() => {
  installLocalStorageMock();
  setSecureCredentialBridgeForTest(null);
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
  setSecureCredentialBridgeForTest(null);
});

describe('secureCredentials Web 降级', () => {
  it('Web 凭据不进入 localStorage', async () => {
    expect(credentialBackend()).toBe('web_local');
    await setCredential('cred:p1', 'sk-secret');
    expect(await getCredential('cred:p1')).toBe('sk-secret');
    expect(store.size).toBe(0);
    await removeCredential('cred:p1');
    expect(await getCredential('cred:p1')).toBeNull();
  });

  it('migratePlaintextCredentials 写入并回读一致后计数', async () => {
    const result = await migratePlaintextCredentials([
      { ref: 'cred:a', value: 'sk-a' },
      { ref: 'cred:b', value: '' },
    ]);
    expect(result.migrated).toBe(1);
    expect(result.failed).toBe(0);
    expect(await getCredential('cred:a')).toBe('sk-a');
  });

  it('注入 Keystore 桥后走桥，不写 localStorage', async () => {
    const map = new Map<string, string>();
    setSecureCredentialBridgeForTest({
      get: async (ref) => map.get(ref) ?? null,
      set: async (ref, value) => {
        map.set(ref, value);
      },
      remove: async (ref) => {
        map.delete(ref);
      },
      status: async () => ({ available: true, source: 'keystore' as const }),
    });
    expect(credentialBackend()).toBe('keystore');
    await setCredential('cred:x', 'sk-x');
    expect(map.get('cred:x')).toBe('sk-x');
    expect(store.size).toBe(0);
  });
});

describe('redactSecrets 全量脱敏', () => {
  it('掩码 Authorization / api-key / sk- 前缀', () => {
    const out = redactSecrets('Authorization: Bearer sk-abcdef123456 api_key=secret123 sk-xyz999');
    expect(out).not.toContain('sk-abcdef123456');
    expect(out).not.toContain('secret123');
    expect(out).not.toContain('sk-xyz999');
    expect(out).toContain('[REDACTED]');
  });
});

describe('V2 凭据迁移', () => {
  const legacy = 'qinggu_tts_settings_v1';
  const v2 = 'qinggu_tts_settings_v2';
  const fixture = JSON.stringify({
    mimo: { apiKey: 'first-private-value' },
    llm: { apiKey: 'second-private-value' },
    customTts: { apiKey: 'third-private-value', baseUrl: 'https://tts.example.org' },
  });

  it('迁移后偏好更新和冷启动均使用独立引用，清除密钥不复活', async () => {
    store.set(legacy, fixture);
    await initializeSettings();
    patchSettings({ playback: { rate: 1.5 } });
    const settings = await initializeSettings();
    expect(settings.mimo.apiKey).toBe('first-private-value');
    expect(settings.llm.apiKey).toBe('second-private-value');
    expect(settings.customTts.apiKey).toBe('third-private-value');
    expect([...store.values()].join('')).not.toContain('private-value');
    const ref = JSON.parse(store.get(v2)!).credentialRefs.mimo;
    await saveSettingsStrict({ ...settings, mimo: { ...settings.mimo, apiKey: '' } });
    expect(await getCredential(ref)).toBeNull();
    expect((await initializeSettings()).mimo.apiKey).toBe('');
    expect(loadSettings().playback.rate).toBe(1.5);
  });

  it('回读校验失败保留旧配置，不允许写入半套引用', async () => {
    store.set(legacy, fixture);
    setSecureCredentialBridgeForTest({
      get: async () => 'wrong', set: async () => undefined, remove: async () => undefined,
      status: async () => ({ available: true, source: 'keystore' }),
    });
    await expect(initializeSettings()).rejects.toThrow();
    expect(store.has(v2)).toBe(false);
    expect(store.get(legacy)).toBe(fixture);
  });

  it('地址被外部替换时禁止沿用原密钥', async () => {
    store.set(legacy, fixture);
    await initializeSettings();
    const value = JSON.parse(store.get(v2)!);
    value.mimo.baseUrl = 'https://changed.example.org';
    store.set(v2, JSON.stringify(value));
    expect(loadSettings().mimo.apiKey).toBe('');
    await expect(initializeSettings()).rejects.toThrow('地址');
  });
});
