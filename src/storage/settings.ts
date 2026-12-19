/**
 * 设置持久化（LocalStorage）+ 主题应用
 * 对齐设计规格书 §4.1 AppSettings
 */

import type { AppSettings, AppearanceSettings, LineHeightScale, ThemeMode } from '../types/models';

const STORAGE_KEY = 'qinggu_tts_settings_v1';

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  readingFont: 'serif',
  fontScale: 'comfortable',
  appearance: {
    themeMode: 'dark',
    readingFont: 'serif',
    fontScale: 'comfortable',
    lineHeightScale: 'standard',
  },
  // 显式声明可选键，否则 mergeDeep 的「只合并已知键」规则会把该设置静默丢弃
  globalDefaultClonedVoiceId: undefined,
  globalDefaultPresetVoice: undefined,
  playback: {
    rate: 1,
    seekStepSec: 5,
    prefetchCount: 2,
    keepAwake: true,
    floatingPill: true,
    forceSingleVoice: false,
    readChapterTitle: false,
  },
  mimo: {
    apiKey: '',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    authHeader: 'api-key',
    cloneModel: 'mimo-v2.5-tts-voiceclone',
    designModel: 'mimo-v2.5-tts-voicedesign',
    presetModel: 'mimo-v2.5-tts',
    defaultPresetVoice: 'mimo_default',
    // 空 = 不做全局风格注入；克隆「纯原声」要求一条 user 都不发
    globalStyle: '',
    outputFormat: 'mp3',
    minIntervalMs: 2000,
    cloneMinIntervalMs: 4000,
    rateLimitCooldownSec: 90,
  },
  customTts: {
    enabled: false,
    apiKey: '',
    baseUrl: '',
    model: '',
    voice: '',
  },
  llm: {
    provider: 'deepseek',
    apiKey: '',
    baseUrl: 'https://api.deepseek.com/v1',
    // deepseek-chat / deepseek-reasoner 已于 2026-07-24 停用，官方现用 deepseek-flash
    model: 'deepseek-flash',
  },
};

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 以 DEFAULT_SETTINGS 为白名单做深合并：
 * - 未知键一律丢弃，避免脏数据污染设置对象
 * - 显式传入 undefined 视为「清除该键」（如取消全局默认克隆音色）
 * - 缺失的嵌套键始终生成新对象，避免调用方改设置时污染 DEFAULT_SETTINGS
 */
function mergeDeep<T extends Record<string, unknown>>(base: T, patch: unknown): T {
  const patchRecord = isRecord(patch) ? patch : {};
  const result: Record<string, unknown> = {};

  for (const [key, baseValue] of Object.entries(base)) {
    if (!Object.prototype.hasOwnProperty.call(patchRecord, key)) {
      result[key] = isRecord(baseValue) ? mergeDeep(baseValue, {}) : baseValue;
      continue;
    }
    const patchValue = patchRecord[key];
    result[key] =
      isRecord(baseValue) && isRecord(patchValue) ? mergeDeep(baseValue, patchValue) : patchValue;
  }

  return result as T;
}

function cloneDefaults(): AppSettings {
  return mergeDeep(
    DEFAULT_SETTINGS as unknown as Record<string, unknown>,
    {},
  ) as unknown as AppSettings;
}

function hasStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined';
  } catch {
    return false;
  }
}

/**
 * 历史版本的默认全局风格。旧 localStorage 里普遍残留这个值，
 * 若不清理，用户即使选「纯原声」也会被它拼出一条 user 指令。
 */
const LEGACY_GLOBAL_STYLE = '自然、清晰地朗读';

/**
 * MiMo 官方端点主机名。
 * 迁移只能命中官方地址：用户把 Base URL 改成第三方代理后，provider 仍可能是 'mimo'，
 * 若按 provider 判断就会把别人的模型名改写掉。
 */
const OFFICIAL_MIMO_HOSTS = new Set(['api.xiaomimimo.com', 'token-plan-cn.xiaomimimo.com']);

function isOfficialHost(baseUrl: string, hosts: ReadonlySet<string>): boolean {
  const raw = baseUrl.trim();
  if (!raw) return false;
  try {
    const url = new URL(raw);
    const protocolOk = url.protocol === 'https:' || url.protocol === 'http:';
    return protocolOk && hosts.has(url.hostname.toLowerCase());
  } catch {
    // 非法 URL / 相对路径一律视为自定义端点
    return false;
  }
}

function isOfficialMimoEndpoint(baseUrl: string): boolean {
  return isOfficialHost(baseUrl, OFFICIAL_MIMO_HOSTS);
}

const OFFICIAL_DEEPSEEK_HOSTS = new Set(['api.deepseek.com']);
const OFFICIAL_GOOGLE_HOSTS = new Set(['generativelanguage.googleapis.com']);

/** 已停用的 DeepSeek 旧模型名（2026-07-24 之后调用会失败） */
const LEGACY_DEEPSEEK_MODELS = new Set(['deepseek-chat', 'deepseek-reasoner']);

function migrateSettings(settings: AppSettings): AppSettings {
  if (settings.mimo.globalStyle.trim() === LEGACY_GLOBAL_STYLE) {
    settings.mimo.globalStyle = '';
  }
  // 仅官方端点下把旧预设 mimo-v2 精确迁移到 mimo-v2.6-flash（自定义模型名与第三方地址保持原样）
  if (isOfficialMimoEndpoint(settings.llm.baseUrl) && settings.llm.model.trim() === 'mimo-v2') {
    settings.llm.model = 'mimo-v2.6-flash';
  }
  // DeepSeek 旧模型名已停用：仅官方端点下改为 deepseek-flash
  if (
    isOfficialHost(settings.llm.baseUrl, OFFICIAL_DEEPSEEK_HOSTS) &&
    LEGACY_DEEPSEEK_MODELS.has(settings.llm.model.trim())
  ) {
    settings.llm.model = 'deepseek-flash';
  }
  // Gemini 2.5 Flash 自 2026-12-01 起转发到 3.5 Flash Lite：仅官方端点下对齐
  if (
    isOfficialHost(settings.llm.baseUrl, OFFICIAL_GOOGLE_HOSTS) &&
    settings.llm.model.trim() === 'gemini-2.5-flash'
  ) {
    settings.llm.model = 'gemini-3.5-flash-lite';
  }
  return settings;
}

export function loadSettings(): AppSettings {
  if (!hasStorage()) return cloneDefaults();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return cloneDefaults();
    const parsed = JSON.parse(raw) as unknown;
    const merged = mergeDeep(DEFAULT_SETTINGS as unknown as Record<string, unknown>, parsed);
    return migrateSettings(syncAppearanceFromLegacy(merged as unknown as AppSettings, parsed));
  } catch {
    return cloneDefaults();
  }
}

/**
 * V1.0 → V2.0 外观迁移：旧版只有 theme / readingFont / fontScale 三个顶层字段。
 * 若存储里没有 appearance 对象，则以旧字段生成；若有，则以 appearance 为准。
 */
function syncAppearanceFromLegacy(settings: AppSettings, raw: unknown): AppSettings {
  if (isRecord(raw) && isRecord(raw.appearance)) return settings;
  return {
    ...settings,
    appearance: {
      ...settings.appearance,
      themeMode: settings.theme === 'light' ? 'light' : 'dark',
      readingFont: settings.readingFont,
      fontScale: settings.fontScale,
    },
  };
}

export function saveSettings(settings: AppSettings): void {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 存储配额已满：静默失败，不影响主流程
  }
}

/** 严格写入设置（供备份恢复使用）：不可用或配额不足时抛出可读异常，绝不静默吞错 */
export function saveSettingsStrict(settings: AppSettings): void {
  if (!hasStorage()) {
    throw new Error('当前环境无法写入本地设置（localStorage 不可用）');
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`写入本地设置失败（可能是存储空间不足）：${detail}`);
  }
}

/** 端点身份：协议 + 主机 + 端口；非法 URL 返回 null */
function endpointOrigin(baseUrl: string): string | null {
  const raw = baseUrl.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

/**
 * 换端点必须清空 Key。
 *
 * 预设切换与手动改 Base URL 都经过 patchSettings；若用户把旧厂商的 Key 继续发给
 * 新主机，等于把凭据泄露给另一家服务，所以协议/主机/端口任一变化就丢弃 Key，
 * 等用户为新端点重新填写。同主机改路径（如 /v1 → /v1beta）视为同一端点，保留。
 */
function clearKeyWhenEndpointChanged(prev: AppSettings, next: AppSettings): AppSettings {
  let result = next;
  if (result.llm.apiKey) {
    const before = endpointOrigin(prev.llm.baseUrl);
    const after = endpointOrigin(result.llm.baseUrl);
    const sameLlm = before !== null && after !== null ? before === after : prev.llm.baseUrl.trim() === result.llm.baseUrl.trim();
    if (!sameLlm) result = { ...result, llm: { ...result.llm, apiKey: '' } };
  }
  if (prev.customTts.baseUrl.trim() && result.customTts.apiKey) {
    const before = endpointOrigin(prev.customTts.baseUrl);
    const after = endpointOrigin(result.customTts.baseUrl);
    const sameCustom =
      before !== null && after !== null
        ? before === after
        : prev.customTts.baseUrl.trim() === result.customTts.baseUrl.trim();
    if (!sameCustom) result = { ...result, customTts: { ...result.customTts, apiKey: '' } };
  }
  return result;
}

export function patchSettings(patch: DeepPartial<AppSettings>): AppSettings {
  const current = loadSettings();
  const merged = mergeDeep(
    current as unknown as Record<string, unknown>,
    patch,
  ) as unknown as AppSettings;
  const next = clearKeyWhenEndpointChanged(current, merged);
  saveSettings(next);
  return next;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  themeMode: 'dark',
  readingFont: 'serif',
  fontScale: 'comfortable',
  lineHeightScale: 'standard',
};

/** 当前系统是否偏好深色（无 matchMedia 的环境返回 false） */
export function systemPrefersDark(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
    );
  } catch {
    return false;
  }
}

/** 把 themeMode 解析为实际明暗：'system' 跟随 prefers-color-scheme */
export function resolveThemeMode(
  mode: ThemeMode,
  prefersDark: boolean = systemPrefersDark(),
): 'dark' | 'light' {
  if (mode === 'system') return prefersDark ? 'dark' : 'light';
  return mode;
}

/** 把主题写入 <html data-theme="...">，同时同步 address bar 主题色 */
export function applyTheme(theme: ThemeMode | 'dark' | 'light'): void {
  if (typeof document === 'undefined') return;
  const resolved = theme === 'system' ? resolveThemeMode('system') : theme;
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#1C1B19' : '#FAF9F5');
}

/** 把阅读字体偏好写入 <html data-font="..."> */
export function applyReadingFont(font: 'sans' | 'serif'): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.font = font;
}

/** 把字号档位写入 <html data-font-scale="...">（驱动 tokens.css 的 --fs-* 变量） */
export function applyFontScale(scale: 'compact' | 'standard' | 'comfortable' | 'large'): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.fontScale = scale;
}

/** 把阅读行间距档位写入 <html data-line-height="...">（驱动 tokens.css 的 --lh-body） */
export function applyLineHeightScale(scale: LineHeightScale): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.lineHeight = scale;
}

/** 一次性应用整套外观设置（主题模式 / 字体 / 字号 / 行间距） */
export function applyAppearance(appearance: AppearanceSettings): void {
  if (!appearance) return;
  applyTheme(appearance.themeMode);
  applyReadingFont(appearance.readingFont);
  applyFontScale(appearance.fontScale);
  applyLineHeightScale(appearance.lineHeightScale);
}

/**
 * 监听系统 prefers-color-scheme 变化：仅当当前 themeMode === 'system' 时实时更新 data-theme。
 * 返回清理函数。无 matchMedia 环境为空操作。
 */
export function installSystemThemeWatcher(getMode: () => ThemeMode): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = (): void => {
    if (getMode() === 'system') applyTheme('system');
  };
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }
  // 旧 WebView 回退
  query.addListener(onChange);
  return () => query.removeListener(onChange);
}
