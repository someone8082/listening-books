/**
 * 本机数据备份与恢复（设置 / 书架 / 章节 / 角色绑定 / 克隆音色库 / AI 历史）
 *
 * 安全原则：
 * - 默认不包含任何 API Key（导出前强制置空，恢复时保留当前设备已填 Key）
 * - 只有用户显式勾选「包含 API Key」才纳入凭据，且强制使用口令 + WebCrypto PBKDF2(SHA-256) + AES-GCM-256 加密，
 *   密文文件中绝不出现明文 Key。
 * - 备份不含 audioCache（体积大且可按需重新合成），保证导出与分享轻量可靠。
 */

import type { AppSettings } from '../types/models';
import {
  exportBackupDbSnapshot,
  importBackupDbSnapshot,
  type BackupDbSnapshot,
} from '../storage/db';
import { loadSettings, saveSettingsStrict } from '../storage/settings';
import { base64ToBytes, bytesToBase64 } from './voiceRecorder';

export const BACKUP_FORMAT = 'qinggu-tts-backup';
export const BACKUP_VERSION = 1;
/** V2.0 手动口令加密备份信封格式版本（兼容导入 v1 备份） */
export const BACKUP_VERSION_V2 = 2;
const SUPPORTED_BACKUP_VERSIONS = new Set<number>([BACKUP_VERSION, BACKUP_VERSION_V2]);
export const MIN_PASSPHRASE_LENGTH = 6;
const PBKDF2_ITERATIONS = 100_000;

export interface BackupPayload {
  exportedAt: number;
  includesApiKeys: boolean;
  settings: AppSettings;
  db: BackupDbSnapshot;
}

export interface PlainBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: number;
  encrypted: false;
  includesApiKeys: false;
  exportedAt: number;
  data: BackupPayload;
}

export interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: number;
  encrypted: true;
  includesApiKeys: boolean;
  exportedAt: number;
  kdf: {
    alg: 'PBKDF2';
    hash: 'SHA-256';
    iterations: number;
    salt: string;
  };
  cipher: {
    alg: 'AES-GCM';
    iv: string;
  };
  ciphertext: string;
}

export type BackupEnvelope = PlainBackupEnvelope | EncryptedBackupEnvelope;

export interface ExportBackupOptions {
  /** 是否包含 API Key；为 true 时必须提供不少于 6 位的加密口令 */
  includeApiKeys: boolean;
  /** 可选加密口令；当 includeApiKeys=true 时必填 */
  passphrase?: string;
}

export interface RestoreBackupSummary {
  books: number;
  chapters: number;
  characters: number;
  clonedVoices: number;
  restoredApiKeys: boolean;
  /** 不含 Key 备份跨端点恢复时被清空（未沿用旧设备 Key）的服务清单 */
  clearedCrossOriginKeys: Array<'mimo' | 'llm' | 'customTts'>;
}

export interface RestoreBackupDeps {
  importDb?: (snapshot: BackupDbSnapshot) => Promise<void>;
  loadCurrentSettings?: () => AppSettings;
  saveNextSettings?: (settings: AppSettings) => void;
}

/**
 * 数据库已恢复成功、但设置写入（如 localStorage 配额不足）失败时抛出。
 * 携带待写入的 `nextSettings` 与已导入统计，方便界面明确告知「书库已导入，设置未恢复」并允许单独重试。
 */
export class BackupSettingsRestoreError extends Error {
  readonly dbRestored = true;
  readonly settingsRestored = false;
  readonly nextSettings: AppSettings;
  readonly summary: RestoreBackupSummary;

  constructor(cause: unknown, nextSettings: AppSettings, summary: RestoreBackupSummary) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`书库与音色已导入，但设置未恢复（${detail}），请清理空间后点击「重试恢复设置」`);
    this.name = 'BackupSettingsRestoreError';
    this.nextSettings = nextSettings;
    this.summary = summary;
  }
}

/** 单独重试写入上次恢复失败的设置对象 */
export async function retryRestoreSettings(
  nextSettings: AppSettings,
  writer: (settings: AppSettings) => void = saveSettingsStrict,
): Promise<void> {
  await writer(nextSettings);
}

/** 提取端点源（协议 + 小写主机 + 端口）；非法或空 URL 返回 null */
function endpointOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function isSameServiceOrigin(currentUrl: string, incomingUrl: string): boolean {
  const a = endpointOrigin(currentUrl);
  const b = endpointOrigin(incomingUrl);
  return a !== null && b !== null && a === b;
}

function stripApiKeys(settings: AppSettings): AppSettings {
  return {
    ...settings,
    mimo: { ...settings.mimo, apiKey: '' },
    llm: { ...settings.llm, apiKey: '' },
    customTts: { ...settings.customTts, apiKey: '' },
  };
}

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('当前环境不支持 WebCrypto 加密，无法加密备份 API Key');
  }
  return subtle;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: KeyUsage[],
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const baseKey = await subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  );
}

/** 序列化备份（含 Key 时强制加密） */
export async function serializeBackup(
  payload: BackupPayload,
  options: ExportBackupOptions,
): Promise<string> {
  const passphrase = options.passphrase?.trim() ?? '';
  if (options.includeApiKeys && passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`包含 API Key 的备份必须设置至少 ${MIN_PASSPHRASE_LENGTH} 位加密口令`);
  }

  const sanitizedPayload: BackupPayload = options.includeApiKeys
    ? { ...payload, includesApiKeys: true }
    : { ...payload, includesApiKeys: false, settings: stripApiKeys(payload.settings) };

  if (options.includeApiKeys || passphrase.length > 0) {
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(`加密口令长度至少为 ${MIN_PASSPHRASE_LENGTH} 位`);
    }
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS, ['encrypt']);
    const plaintext = new TextEncoder().encode(JSON.stringify(sanitizedPayload));
    const encryptedBuf = await getSubtleCrypto().encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      plaintext,
    );
    const envelope: EncryptedBackupEnvelope = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION_V2,
      encrypted: true,
      includesApiKeys: sanitizedPayload.includesApiKeys,
      exportedAt: sanitizedPayload.exportedAt,
      kdf: {
        alg: 'PBKDF2',
        hash: 'SHA-256',
        iterations: PBKDF2_ITERATIONS,
        salt: bytesToBase64(salt),
      },
      cipher: {
        alg: 'AES-GCM',
        iv: bytesToBase64(iv),
      },
      ciphertext: bytesToBase64(new Uint8Array(encryptedBuf)),
    };
    return JSON.stringify(envelope, null, 2);
  }

  const envelope: PlainBackupEnvelope = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION_V2,
    encrypted: false,
    includesApiKeys: false,
    exportedAt: sanitizedPayload.exportedAt,
    data: sanitizedPayload,
  };
  return JSON.stringify(envelope, null, 2);
}

/** 解析备份头（不解密）：用于界面判断是否需要输入口令 */
export function inspectBackupFile(rawText: string): {
  encrypted: boolean;
  includesApiKeys: boolean;
  exportedAt: number;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('备份文件不是有效的 JSON');
  }
  const env = parsed as Partial<BackupEnvelope>;
  if (env?.format !== BACKUP_FORMAT || typeof env?.version !== 'number' || !SUPPORTED_BACKUP_VERSIONS.has(env.version)) {
    throw new Error('不支持的备份文件格式或版本');
  }
  return {
    encrypted: Boolean(env.encrypted),
    includesApiKeys: Boolean(env.includesApiKeys),
    exportedAt: typeof env.exportedAt === 'number' ? env.exportedAt : 0,
  };
}

function validatePayload(raw: unknown): BackupPayload {
  const payload = raw as Partial<BackupPayload>;
  if (!payload || typeof payload !== 'object' || !payload.settings || !payload.db) {
    throw new Error('备份内容不完整，无法恢复');
  }
  const db = payload.db as Partial<BackupDbSnapshot>;
  return {
    exportedAt: typeof payload.exportedAt === 'number' ? payload.exportedAt : Date.now(),
    includesApiKeys: Boolean(payload.includesApiKeys),
    settings: payload.settings,
    db: {
      books: Array.isArray(db.books) ? db.books : [],
      chapters: Array.isArray(db.chapters) ? db.chapters : [],
      characters: Array.isArray(db.characters) ? db.characters : [],
      clonedVoices: Array.isArray(db.clonedVoices) ? db.clonedVoices : [],
      aiHistory: Array.isArray(db.aiHistory) ? db.aiHistory : [],
    },
  };
}

/** 解密并校验备份文件 */
export async function parseBackupFile(rawText: string, passphrase = ''): Promise<BackupPayload> {
  inspectBackupFile(rawText);
  const env = JSON.parse(rawText) as BackupEnvelope;

  if (!env.encrypted) {
    return validatePayload(env.data);
  }

  const trimmed = passphrase.trim();
  if (!trimmed) {
    throw new Error('该备份已加密，请输入备份时设置的加密口令');
  }

  try {
    const salt = base64ToBytes(env.kdf.salt);
    const iv = base64ToBytes(env.cipher.iv);
    const ciphertext = base64ToBytes(env.ciphertext);
    const iterations = Math.max(10_000, Number(env.kdf.iterations) || PBKDF2_ITERATIONS);
    const key = await deriveAesKey(trimmed, salt, iterations, ['decrypt']);
    const plainBuf = await getSubtleCrypto().decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    const decoded = new TextDecoder().decode(plainBuf);
    return validatePayload(JSON.parse(decoded));
  } catch {
    throw new Error('口令错误或备份文件已损坏，解密失败');
  }
}

/** 从本机当前设置与 IndexedDB 创建完整备份 JSON */
export async function createLocalBackup(options: ExportBackupOptions): Promise<string> {
  const settings = loadSettings();
  const db = await exportBackupDbSnapshot();
  return serializeBackup(
    {
      exportedAt: Date.now(),
      includesApiKeys: options.includeApiKeys,
      settings,
      db,
    },
    options,
  );
}

/**
 * 恢复备份到本机：
 * 1. 先写 IndexedDB，数据库写入成功后再落盘 settings，避免 DB 失败导致设置半边被污染。
 * 2. 若备份不含 API Key，逐项比对服务端点：仅同源（协议+主机+端口一致）保留本机 Key；
 *    跨端点一律清空，严禁把 A 厂商的 Key 配给 B 厂商端点。
 */
export async function restoreLocalBackup(
  rawText: string,
  passphrase = '',
  deps: RestoreBackupDeps = {},
): Promise<RestoreBackupSummary> {
  const payload = await parseBackupFile(rawText, passphrase);
  const readSettings = deps.loadCurrentSettings ?? loadSettings;
  const writeSettings = deps.saveNextSettings ?? saveSettingsStrict;
  const writeDb = deps.importDb ?? importBackupDbSnapshot;

  const current = readSettings();
  const clearedCrossOriginKeys: RestoreBackupSummary['clearedCrossOriginKeys'] = [];

  let nextSettings: AppSettings;
  if (payload.includesApiKeys) {
    nextSettings = payload.settings;
  } else {
    const keepMimoKey =
      Boolean(current.mimo.apiKey.trim()) &&
      isSameServiceOrigin(current.mimo.baseUrl, payload.settings.mimo.baseUrl);
    if (current.mimo.apiKey.trim() && !keepMimoKey) clearedCrossOriginKeys.push('mimo');

    const keepLlmKey =
      Boolean(current.llm.apiKey.trim()) &&
      isSameServiceOrigin(current.llm.baseUrl, payload.settings.llm.baseUrl);
    if (current.llm.apiKey.trim() && !keepLlmKey) clearedCrossOriginKeys.push('llm');

    const keepCustomKey =
      Boolean(current.customTts.apiKey.trim()) &&
      isSameServiceOrigin(current.customTts.baseUrl, payload.settings.customTts.baseUrl);
    if (current.customTts.apiKey.trim() && !keepCustomKey) clearedCrossOriginKeys.push('customTts');

    nextSettings = {
      ...payload.settings,
      mimo: {
        ...payload.settings.mimo,
        apiKey: keepMimoKey ? current.mimo.apiKey : '',
      },
      llm: {
        ...payload.settings.llm,
        apiKey: keepLlmKey ? current.llm.apiKey : '',
      },
      customTts: {
        ...payload.settings.customTts,
        apiKey: keepCustomKey ? current.customTts.apiKey : '',
      },
    };
  }

  const summary: RestoreBackupSummary = {
    books: payload.db.books.length,
    chapters: payload.db.chapters.length,
    characters: payload.db.characters.length,
    clonedVoices: payload.db.clonedVoices.length,
    restoredApiKeys: payload.includesApiKeys,
    clearedCrossOriginKeys,
  };

  // 先写数据库，成功后再严格覆盖本地设置；若设置写入失败必须显式抛出，绝不报成功
  await writeDb(payload.db);
  try {
    await writeSettings(nextSettings);
  } catch (error) {
    throw new BackupSettingsRestoreError(error, nextSettings, summary);
  }

  return summary;
}
