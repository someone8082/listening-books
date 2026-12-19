import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_APPEARANCE,
  DEFAULT_SETTINGS,
  loadSettings,
  patchSettings,
  resolveThemeMode,
  systemPrefersDark,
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

beforeEach(() => installLocalStorageMock());
afterEach(() => Reflect.deleteProperty(globalThis, 'localStorage'));

describe('V2.0 外观设置（themeMode / lineHeightScale）', () => {
  it('默认 appearance 与旧字段一致（兼容 V1.0 默认外观）', () => {
    expect(DEFAULT_SETTINGS.appearance).toEqual(DEFAULT_APPEARANCE);
    expect(DEFAULT_SETTINGS.appearance.themeMode).toBe('dark');
    expect(DEFAULT_SETTINGS.appearance.lineHeightScale).toBe('standard');
    expect(DEFAULT_SETTINGS.appearance.readingFont).toBe(DEFAULT_SETTINGS.readingFont);
    expect(DEFAULT_SETTINGS.appearance.fontScale).toBe(DEFAULT_SETTINGS.fontScale);
  });

  it('V1.0 旧存储（无 appearance）在 loadSettings 时自动生成 appearance', () => {
    store.set(STORAGE_KEY, JSON.stringify({ theme: 'light', readingFont: 'sans', fontScale: 'large' }));
    const settings = loadSettings();
    expect(settings.appearance.themeMode).toBe('light');
    expect(settings.appearance.readingFont).toBe('sans');
    expect(settings.appearance.fontScale).toBe('large');
    expect(settings.appearance.lineHeightScale).toBe('standard');
  });

  it('显式 appearance 优先于旧顶层字段', () => {
    store.set(
      STORAGE_KEY,
      JSON.stringify({ theme: 'dark', appearance: { themeMode: 'system', lineHeightScale: 'relaxed' } }),
    );
    const settings = loadSettings();
    expect(settings.appearance.themeMode).toBe('system');
    expect(settings.appearance.lineHeightScale).toBe('relaxed');
    // 缺省字段仍按默认补齐
    expect(settings.appearance.readingFont).toBe('serif');
  });

  it('patchSettings 可持久化 appearance 各字段', () => {
    patchSettings({ appearance: { themeMode: 'system' } });
    expect(loadSettings().appearance.themeMode).toBe('system');
    patchSettings({ appearance: { lineHeightScale: 'compact' } });
    expect(loadSettings().appearance.lineHeightScale).toBe('compact');
    expect(loadSettings().appearance.themeMode).toBe('system');
  });

  it('resolveThemeMode: system 跟随 prefersDark', () => {
    expect(resolveThemeMode('system', true)).toBe('dark');
    expect(resolveThemeMode('system', false)).toBe('light');
    expect(resolveThemeMode('light', true)).toBe('light');
    expect(resolveThemeMode('dark', false)).toBe('dark');
  });

  it('无 matchMedia 环境 systemPrefersDark 返回 false 不抛错', () => {
    expect(systemPrefersDark()).toBe(false);
  });
});
