import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BackupSettingsRestoreError,
  createLocalBackup,
  inspectBackupFile,
  parseBackupFile,
  restoreLocalBackup,
  retryRestoreSettings,
} from '../src/core/backup';
import {
  clearAllStores,
  listBooks,
  listClonedVoices,
  putClonedVoice,
  saveBookWithChapters,
} from '../src/storage/db';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/storage/settings';
import {
  clearPendingSettingsRetry,
  pendingSettingsRetryStore,
  setPendingSettingsRetry,
} from '../src/state/store';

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

beforeEach(async () => {
  installLocalStorageMock();
  await clearAllStores();
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('本机备份与加密恢复', () => {
  async function seedData(): Promise<void> {
    saveSettings({
      ...DEFAULT_SETTINGS,
      globalDefaultPresetVoice: '白桦',
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-mimo-secret-value' },
      llm: { ...DEFAULT_SETTINGS.llm, apiKey: 'sk-llm-secret-value' },
    });
    await putClonedVoice({
      id: 'v-1',
      name: '温柔女声',
      gender: 'female',
      ageGroup: 'youth',
      tags: ['温柔'],
      defaultStyle: '',
      mimeType: 'audio/wav',
      base64Data: 'UklGRg==',
      durationSec: 10,
      sizeBytes: 4,
      createdAt: 1,
    });
    await saveBookWithChapters(
      {
        id: 'b-1',
        title: '灯下长街',
        importedAt: 100,
        chapterCount: 1,
        totalChars: 20,
        lastChapterIndex: 0,
        lastLineIndex: 2,
        castMode: 'multi',
        aiParsedChapters: 1,
      },
      [
        {
          id: 'b-1:0',
          bookId: 'b-1',
          index: 0,
          title: '第一章',
          charCount: 20,
          lines: [{ id: 'b-1:0:L0', index: 0, text: '夜色渐深。', isDialogue: false, speakerId: 'narrator' }],
        },
      ],
    );
  }

  it('默认备份剥离全部 API Key，恢复时保留当前设备已填 Key', async () => {
    await seedData();
    const raw = await createLocalBackup({ includeApiKeys: false });

    expect(raw).not.toContain('sk-mimo-secret-value');
    expect(raw).not.toContain('sk-llm-secret-value');
    expect(inspectBackupFile(raw)).toMatchObject({ encrypted: false, includesApiKeys: false });

    await clearAllStores();
    saveSettings({
      ...DEFAULT_SETTINGS,
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-existing-device-key' },
    });

    const summary = await restoreLocalBackup(raw);
    expect(summary).toMatchObject({
      books: 1,
      clonedVoices: 1,
      restoredApiKeys: false,
      clearedCrossOriginKeys: [],
    });
    expect(loadSettings().mimo.apiKey).toBe('sk-existing-device-key');
    expect(loadSettings().globalDefaultPresetVoice).toBe('白桦');
    expect((await listBooks()).map((b) => b.title)).toEqual(['灯下长街']);
    expect((await listClonedVoices()).map((v) => v.name)).toEqual(['温柔女声']);
  });

  it('跨端点恢复不含 Key 的备份时清空对应本机 Key，避免将 Agnes Key 错发给其他厂商', async () => {
    // 备份里记录的是 DeepSeek + 官方 MiMo + 自定义 TTS A
    saveSettings({
      ...DEFAULT_SETTINGS,
      mimo: { ...DEFAULT_SETTINGS.mimo, baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'sk-old-mimo' },
      llm: { ...DEFAULT_SETTINGS.llm, provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-old-ds' },
      customTts: { ...DEFAULT_SETTINGS.customTts, enabled: true, baseUrl: 'https://tts-a.example/v1', apiKey: 'sk-old-tts' },
    });
    const raw = await createLocalBackup({ includeApiKeys: false });

    // 当前手机填的是 Agnes LLM + 同源官方 MiMo + 另一台自定义 TTS B
    saveSettings({
      ...DEFAULT_SETTINGS,
      mimo: { ...DEFAULT_SETTINGS.mimo, baseUrl: 'https://api.xiaomimimo.com/v1/', apiKey: 'sk-phone-mimo' },
      llm: { ...DEFAULT_SETTINGS.llm, provider: 'custom', baseUrl: 'https://api.agnes-ai.cn/v1', apiKey: 'sk-phone-agnes' },
      customTts: { ...DEFAULT_SETTINGS.customTts, enabled: true, baseUrl: 'https://tts-b.example/v1', apiKey: 'sk-phone-tts-b' },
    });

    const summary = await restoreLocalBackup(raw);
    const restored = loadSettings();
    // MiMo 同源 → 保留；LLM（Agnes → DeepSeek）与 customTts（B → A）跨源 → 清空
    expect(restored.mimo.apiKey).toBe('sk-phone-mimo');
    expect(restored.llm.baseUrl).toBe('https://api.deepseek.com/v1');
    expect(restored.llm.apiKey).toBe('');
    expect(restored.customTts.baseUrl).toBe('https://tts-a.example/v1');
    expect(restored.customTts.apiKey).toBe('');
    expect(summary.clearedCrossOriginKeys).toEqual(['llm', 'customTts']);
  });

  it('数据库写入失败时原设置保持完整不变，不留半边脏状态', async () => {
    await seedData();
    const raw = await createLocalBackup({ includeApiKeys: true, passphrase: 'my-strong-passphrase' });

    saveSettings({
      ...DEFAULT_SETTINGS,
      theme: 'light',
      globalDefaultPresetVoice: '冰糖',
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-current-intact' },
    });

    await expect(
      restoreLocalBackup(raw, 'my-strong-passphrase', {
        importDb: async () => {
          throw new Error('IndexedDB QuotaExceededError');
        },
      }),
    ).rejects.toThrow(/QuotaExceededError/);

    expect(loadSettings().theme).toBe('light');
    expect(loadSettings().globalDefaultPresetVoice).toBe('冰糖');
    expect(loadSettings().mimo.apiKey).toBe('sk-current-intact');
  });

  it('localStorage 配额不足导致设置写入失败时明确抛出 BackupSettingsRestoreError 且支持单独重试', async () => {
    await seedData();
    const raw = await createLocalBackup({ includeApiKeys: true, passphrase: 'my-strong-passphrase' });

    await clearAllStores();
    saveSettings({
      ...DEFAULT_SETTINGS,
      theme: 'light',
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-old-before-restore' },
    });

    // 模拟真实 localStorage.setItem 抛 QuotaExceededError（不覆盖 deps.saveNextSettings）
    const originalSetItem = globalThis.localStorage.setItem;
    let failWrites = true;
    globalThis.localStorage.setItem = (key: string, value: string) => {
      if (failWrites) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      originalSetItem(key, value);
    };

    let caught: unknown;
    try {
      await restoreLocalBackup(raw, 'my-strong-passphrase');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BackupSettingsRestoreError);
    const partialErr = caught as BackupSettingsRestoreError;
    expect(partialErr.dbRestored).toBe(true);
    expect(partialErr.settingsRestored).toBe(false);
    // 书库已导入，但设置仍停在旧值（没有静默报成功）
    expect((await listBooks()).map((b) => b.title)).toEqual(['灯下长街']);
    expect(loadSettings().mimo.apiKey).toBe('sk-old-before-restore');

    // 清理空间后单独重试恢复设置
    failWrites = false;
    await retryRestoreSettings(partialErr.nextSettings);
    expect(loadSettings().mimo.apiKey).toBe('sk-mimo-secret-value');
    expect(loadSettings().globalDefaultPresetVoice).toBe('白桦');
  });

  it('设置恢复待重试快照驻留在应用级内存：切换页面后仍可读取，不额外写盘，成功或取消后清空', async () => {
    await seedData();
    const raw = await createLocalBackup({ includeApiKeys: true, passphrase: 'my-strong-passphrase' });
    await clearAllStores();
    saveSettings(DEFAULT_SETTINGS);

    const originalSetItem = globalThis.localStorage.setItem;
    let failWrites = true;
    globalThis.localStorage.setItem = (key: string, value: string) => {
      if (failWrites) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      originalSetItem(key, value);
    };

    try {
      await restoreLocalBackup(raw, 'my-strong-passphrase');
    } catch (error) {
      expect(error).toBeInstanceOf(BackupSettingsRestoreError);
      const err = error as BackupSettingsRestoreError;
      setPendingSettingsRetry({ settings: err.nextSettings, summary: err.summary });
    }

    // 确认未向 localStorage 写入解密后的明文 Key（仅驻留应用级内存）
    for (const value of store.values()) {
      expect(value).not.toContain('sk-mimo-secret-value');
      expect(value).not.toContain('sk-llm-secret-value');
    }

    // 模拟 SettingsPage 卸载（取消订阅）再切回重新订阅：待重试状态仍在
    const unsub1 = pendingSettingsRetryStore.subscribe(() => {});
    unsub1();
    const afterRemount = pendingSettingsRetryStore.get();
    expect(afterRemount).not.toBeNull();
    expect(afterRemount?.settings.mimo.apiKey).toBe('sk-mimo-secret-value');

    // 主动取消后立即清空
    clearPendingSettingsRetry();
    expect(pendingSettingsRetryStore.get()).toBeNull();

    // 重新写入后验证重试成功并清空
    failWrites = false;
    setPendingSettingsRetry({ settings: afterRemount!.settings, summary: afterRemount!.summary });
    await retryRestoreSettings(pendingSettingsRetryStore.get()!.settings);
    clearPendingSettingsRetry();
    expect(pendingSettingsRetryStore.get()).toBeNull();
    expect(loadSettings().mimo.apiKey).toBe('sk-mimo-secret-value');
  });

  it('包含 API Key 时强制要求至少 6 位加密口令，密文不含明文 Key，口令错误拒绝恢复', async () => {
    await seedData();
    await expect(createLocalBackup({ includeApiKeys: true, passphrase: '123' })).rejects.toThrow(/至少 6 位/);

    const encrypted = await createLocalBackup({ includeApiKeys: true, passphrase: 'my-strong-passphrase' });
    expect(encrypted).not.toContain('sk-mimo-secret-value');
    expect(encrypted).not.toContain('sk-llm-secret-value');
    expect(inspectBackupFile(encrypted)).toMatchObject({ encrypted: true, includesApiKeys: true });

    await expect(parseBackupFile(encrypted, 'wrong-passphrase')).rejects.toThrow(/口令错误/);

    await clearAllStores();
    saveSettings(DEFAULT_SETTINGS);
    const summary = await restoreLocalBackup(encrypted, 'my-strong-passphrase');
    expect(summary.restoredApiKeys).toBe(true);
    expect(loadSettings().mimo.apiKey).toBe('sk-mimo-secret-value');
    expect(loadSettings().llm.apiKey).toBe('sk-llm-secret-value');
  });
});
