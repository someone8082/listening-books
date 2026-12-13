import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLocalBackup,
  inspectBackupFile,
  parseBackupFile,
  restoreLocalBackup,
} from '../src/core/backup';
import {
  clearAllStores,
  listBooks,
  listClonedVoices,
  putClonedVoice,
  saveBookWithChapters,
} from '../src/storage/db';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/storage/settings';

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
    expect(summary).toMatchObject({ books: 1, clonedVoices: 1, restoredApiKeys: false });
    expect(loadSettings().mimo.apiKey).toBe('sk-existing-device-key');
    expect(loadSettings().globalDefaultPresetVoice).toBe('白桦');
    expect((await listBooks()).map((b) => b.title)).toEqual(['灯下长街']);
    expect((await listClonedVoices()).map((v) => v.name)).toEqual(['温柔女声']);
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
