/**
 * V2.0 M2 Android Keystore 凭据库（SecureCredentialStore）前端桥
 *
 * - Android：原生命令 SecureCredential 插件（密钥别名 qinggu_credentials_aes256_v1，
 *   落盘 files/credentials/vault.enc，与自动备份物理隔离）
 * - Web：无硬件 Keystore，降级 localStorage（仍受只读态、脱敏展示、换源清 Key 保护）
 * - 测试：setSecureCredentialBridgeForTest 注入替身
 */

import { registerPlugin } from '@capacitor/core';

export interface SecureCredentialNativePlugin {
  get(options: { ref: string }): Promise<{ value: string | null }>;
  set(options: { ref: string; value: string }): Promise<{ ok: boolean }>;
  remove(options: { ref: string }): Promise<{ ok: boolean }>;
  status(): Promise<{ available: boolean; alias: string; vaultPath: string }>;
  migrate(options: { entries: Array<{ ref: string; value: string }> }): Promise<{ migrated: number }>;
}

export interface SecureCredentialBridge {
  get(ref: string): Promise<string | null>;
  set(ref: string, value: string): Promise<void>;
  remove(ref: string): Promise<void>;
  status(): Promise<{ available: boolean; source: 'keystore' | 'local' }>;
}

let testBridge: SecureCredentialBridge | null = null;

/** 仅测试用：注入凭据桥替身（返回 null 恢复 Web 降级） */
export function setSecureCredentialBridgeForTest(bridge: SecureCredentialBridge | null): void {
  testBridge = bridge;
}

const LOCAL_STORE_KEY = 'qinggu_tts_credentials_v1';

function readLocalStore(): Record<string, string> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LOCAL_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function writeLocalStore(map: Record<string, string>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(LOCAL_STORE_KEY, JSON.stringify(map));
  } catch {
    // 配额已满：由上层提示，不静默清空已有凭据
  }
}

let nativePlugin: SecureCredentialNativePlugin | null | undefined;

function getNativePlugin(): SecureCredentialNativePlugin | null {
  if (nativePlugin !== undefined) return nativePlugin;
  try {
    const cap = (globalThis as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    if (!cap?.isNativePlatform?.()) {
      nativePlugin = null;
      return null;
    }
    nativePlugin = registerPlugin<SecureCredentialNativePlugin>('SecureCredential');
    return nativePlugin;
  } catch {
    nativePlugin = null;
    return null;
  }
}

/** 当前凭据存储后端：Android Keystore 或 Web 本地降级 */
export function credentialBackend(): 'keystore' | 'web_local' {
  if (testBridge) return 'keystore';
  return getNativePlugin() ? 'keystore' : 'web_local';
}

export async function getCredential(ref: string): Promise<string | null> {
  if (testBridge) return testBridge.get(ref);
  const plugin = getNativePlugin();
  if (plugin) {
    try {
      const result = await plugin.get({ ref });
      return result?.value ?? null;
    } catch {
      return null;
    }
  }
  return readLocalStore()[ref] ?? null;
}

export async function setCredential(ref: string, value: string): Promise<void> {
  if (testBridge) return testBridge.set(ref, value);
  const plugin = getNativePlugin();
  if (plugin) {
    await plugin.set({ ref, value });
    return;
  }
  const map = readLocalStore();
  map[ref] = value;
  writeLocalStore(map);
}

export async function removeCredential(ref: string): Promise<void> {
  if (testBridge) return testBridge.remove(ref);
  const plugin = getNativePlugin();
  if (plugin) {
    await plugin.remove({ ref });
    return;
  }
  const map = readLocalStore();
  delete map[ref];
  writeLocalStore(map);
}

export interface CredentialMigrationEntry {
  ref: string;
  value: string;
}

/**
 * 首次从 V1.0 升级：把旧 localStorage 明文 Key 加密迁入 → 回读校验一致 → 清明文。
 * 返回 migrated（已迁入且回读一致的数量）与 failed（未成功、必须保留明文的数量）。
 * 任何失败都绝不静默清空用户已有 Key。
 */
export async function migratePlaintextCredentials(
  entries: CredentialMigrationEntry[],
): Promise<{ migrated: number; failed: number }> {
  let migrated = 0;
  let failed = 0;
  for (const entry of entries) {
    if (!entry.value.trim()) continue;
    try {
      await setCredential(entry.ref, entry.value);
      const readBack = await getCredential(entry.ref);
      if (readBack === entry.value) migrated += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { migrated, failed };
}

/** 供诊断日志使用的全量脱敏 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/(api[-_]?key\s*[:=]\s*)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{4,}/g, '[REDACTED]');
}
