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
import { loadSettings, saveSettings } from '../storage/settings';
import { base64ToBytes, bytesToBase64 } from './voiceRecorder';

export const BACKUP_FORMAT = 'qinggu-tts-backup';
export const BACKUP_VERSION = 1;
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
  version: typeof BACKUP_VERSION;
  encrypted: false;
  includesApiKeys: false;
  exportedAt: number;
  data: BackupPayload;
}

export interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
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
      version: BACKUP_VERSION,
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
    version: BACKUP_VERSION,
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
  if (env?.format !== BACKUP_FORMAT || env?.version !== BACKUP_VERSION) {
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

/** 恢复备份到本机；若备份不含 API Key，则保留本机当前已填的 Key 不被覆盖 */
export async function restoreLocalBackup(
  rawText: string,
  passphrase = '',
): Promise<RestoreBackupSummary> {
  const payload = await parseBackupFile(rawText, passphrase);
  const current = loadSettings();
  const nextSettings: AppSettings = payload.includesApiKeys
    ? payload.settings
    : {
        ...payload.settings,
        mimo: {
          ...payload.settings.mimo,
          apiKey: current.mimo.apiKey,
        },
        llm: {
          ...payload.settings.llm,
          apiKey: current.llm.apiKey,
        },
        customTts: {
          ...payload.settings.customTts,
          apiKey: current.customTts.apiKey,
        },
      };

  saveSettings(nextSettings);
  await importBackupDbSnapshot(payload.db);
  return {
    books: payload.db.books.length,
    chapters: payload.db.chapters.length,
    characters: payload.db.characters.length,
    clonedVoices: payload.db.clonedVoices.length,
    restoredApiKeys: payload.includesApiKeys,
  };
}
