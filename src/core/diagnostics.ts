/**
 * 运行诊断日志（本地环形缓冲，导出前强制脱敏）
 *
 * 约束（AGENTS §6.4）：
 * - 任何 Key / Authorization / Token 字段在写入与导出时都掩码
 * - 内联 base64 音频（data:audio/...;base64,...）截断，避免日志膨胀
 * - 只保留本机内存中的最近 N 条，不上传、不落盘
 */

import { formatAppBuildLabel } from './buildInfo';
import { getNativeAnnotationStats } from './nativeAnnotationPlugin';
import { getNativeBackupBridge } from './nativeBackup';
import { getNativeIdleCacheBridge } from './nativeIdleCache';
import { getPerfSummary, startPerfMonitor } from './perfMonitor';

export type { NativeAnnotationHttpStats } from './nativeAnnotationPlugin';
export { getNativeAnnotationStats } from './nativeAnnotationPlugin';

export type DiagLevel = 'info' | 'warn' | 'error';

export interface DiagEntry {
  at: number;
  level: DiagLevel;
  event: string;
  detail?: unknown;
}

const MAX_ENTRIES = 1500;
const MAX_TEXT_LENGTH = 800;

export interface TelemetryCounters {
  httpRequests: number;
  httpSuccess: number;
  httpError: number;
  httpAborted: number;
  httpNetworkErrors: number;
  httpByHost: Record<string, number>;
  idbCacheHits: number;
  nativeCacheHits: number;
  cacheMisses: number;
  audioRequested: number;
  audioStarted: number;
  audioEnded: number;
  audioInterrupted: number;
  audioDecodeFailed: number;
  audioPlaybackFailed: number;
  audioFallback: number;
  systemTtsFallback: number;
}

export type NumericTelemetryKey = Exclude<keyof TelemetryCounters, 'httpByHost'>;

function createBlankTelemetry(): TelemetryCounters {
  return {
    httpRequests: 0,
    httpSuccess: 0,
    httpError: 0,
    httpAborted: 0,
    httpNetworkErrors: 0,
    httpByHost: {},
    idbCacheHits: 0,
    nativeCacheHits: 0,
    cacheMisses: 0,
    audioRequested: 0,
    audioStarted: 0,
    audioEnded: 0,
    audioInterrupted: 0,
    audioDecodeFailed: 0,
    audioPlaybackFailed: 0,
    audioFallback: 0,
    systemTtsFallback: 0,
  };
}

let telemetryCounters: TelemetryCounters = createBlankTelemetry();

export function bumpTelemetry(key: NumericTelemetryKey, delta = 1): void {
  telemetryCounters[key] += delta;
}

export function bumpTelemetryHost(host: string): void {
  const safe = host.trim() || 'unknown';
  telemetryCounters.httpByHost[safe] = (telemetryCounters.httpByHost[safe] ?? 0) + 1;
}

export function getTelemetrySnapshot(): TelemetryCounters {
  return {
    ...telemetryCounters,
    httpByHost: { ...telemetryCounters.httpByHost },
  };
}

export function resetTelemetryForTest(): void {
  telemetryCounters = createBlankTelemetry();
}

const SECRET_KEY = /^(api[-_]?key|authorization|auth|token|access[-_]?token|refresh[-_]?token|secret|password)$/i;
const SECRET_VALUE = /\b(?:sk|tp)-[A-Za-z0-9._-]{4,}\b/g;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi;
const BASIC_VALUE = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;
const BASE64_AUDIO = /(data:audio\/[a-z0-9.+-]+;base64,)[A-Za-z0-9+/=]{16,}/gi;
/**
 * `api-key: demoValue12345`、`"authorization":"xxx"` 这类「字段名 + 值」的凭据。
 * 服务端错误正文常原样回显请求头，值本身可能没有 sk- 前缀，必须按键名掩码。
 */
const CREDENTIAL_FIELD =
  /((['"]?)(?:api[-_]?key|x-api-key|authorization|auth|access[-_]?token|refresh[-_]?token|token|secret|password)\2\s*[:=]\s*)((?:Bearer|Basic)\s+[^\s,;}]+|"[^"]*"|'[^']*'|[^\s,;}]+)/gi;

/** 保留引号与 Bearer 前缀，只替换值本身 */
function maskCredentialFields(text: string): string {
  return text.replace(CREDENTIAL_FIELD, (_match, prefix: string, _quote: string, value: string) => {
    if (/^Bearer\s/i.test(value)) return `${prefix}Bearer ***`;
    if (/^Basic\s/i.test(value)) return `${prefix}Basic ***`;
    if (value.startsWith('"')) return `${prefix}"***"`;
    if (value.startsWith("'")) return `${prefix}'***'`;
    return `${prefix}***`;
  });
}

const entries: DiagEntry[] = [];

/** 仅做模式替换，不截断（导出整份日志时用） */
function maskPatterns(text: string): string {
  return maskCredentialFields(
    text
      .replace(BASE64_AUDIO, '$1***')
      .replace(BEARER_VALUE, 'Bearer ***')
      .replace(BASIC_VALUE, 'Basic ***'),
  ).replace(SECRET_VALUE, '***');
}

/** 文本脱敏：Key 值、Bearer、字段名+值、内联 base64 音频（单值过长时截断） */
export function maskSecrets(text: string): string {
  const masked = maskPatterns(text);
  return masked.length > MAX_TEXT_LENGTH ? `${masked.slice(0, MAX_TEXT_LENGTH)}…` : masked;
}

/** 结构化脱敏：敏感键整体替换，字符串值做模式掩码 */
export function sanitizeDetail(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[depth-limit]';
  if (typeof value === 'string') return maskSecrets(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeDetail(item, depth + 1));
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(source)) {
      out[key] = SECRET_KEY.test(key) ? '***' : sanitizeDetail(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * 只提取「可安全分享」的错误特征：类型名、HTTP 状态、内部 reason。
 * 服务端返回的原始错误正文可能回显请求头，一律不进入诊断日志（界面提示仍保留全文）。
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const extra = error as Error & { status?: unknown; reason?: unknown };
    const summary: Record<string, unknown> = { name: error.name };
    if (typeof extra.status === 'number') summary.status = extra.status;
    if (typeof extra.reason === 'string') summary.reason = maskSecrets(extra.reason);
    return summary;
  }
  return { type: typeof error };
}

export function logDiag(level: DiagLevel, event: string, detail?: unknown): void {
  entries.push({
    at: Date.now(),
    level,
    event: maskSecrets(event),
    detail: detail === undefined ? undefined : sanitizeDetail(detail),
  });
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
}

export function getDiagnostics(): readonly DiagEntry[] {
  return entries;
}

export function clearDiagnostics(): void {
  entries.length = 0;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function stamp(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}`;
}

/** 生成可分享的诊断文本（已脱敏） */
export function formatDiagnostics(): string {
  const lines = [
    '# 轻咕听书 · 诊断日志（已脱敏，可安全分享）',
    `版本：${formatAppBuildLabel()}`,
    `生成时间：${stamp(Date.now())}`,
    `平台：${typeof navigator === 'undefined' ? 'unknown' : maskPatterns(navigator.userAgent)}`,
    `条目数：${entries.length}`,
    `统计摘要：${JSON.stringify(getTelemetrySnapshot())}`,
    `性能摘要：${JSON.stringify(getPerfSummary())}`,
    '',
  ];
  for (const entry of entries) {
    // 导出前再脱敏一次：即便写入路径未来放宽，导出物也不会漏凭据
    const detail = entry.detail === undefined ? '' : ` ${maskPatterns(JSON.stringify(entry.detail))}`;
    lines.push(`[${stamp(entry.at)}] ${entry.level.toUpperCase()} ${maskPatterns(entry.event)}${detail}`);
  }
  return maskPatterns(`${lines.join('\n')}\n`);
}

/**
 * 异步版：在 Web 诊断文本后附加**原生脱敏诊断段**（事件环 + state 摘要 + 电池优化态 + 通知权限态），
 * 让重启后导出不再为空。原生不可用时退回纯 Web 诊断。
 */
export async function formatDiagnosticsAsync(): Promise<string> {
  const base = formatDiagnostics();
  const extraLines: string[] = [];
  try {
    const bridge = getNativeIdleCacheBridge();
    const native = bridge?.getDiagnostics ? await bridge.getDiagnostics() : null;
    if (native) {
      extraLines.push(
        '',
        '# 原生诊断（已脱敏）',
        `电池优化放行：${native.batteryOptimizationIgnored ? '是' : '否'}`,
        `通知权限：${native.notificationPermission}`,
        ...(native.httpStats ? [`原生请求统计：${JSON.stringify(native.httpStats)}`] : []),
        '原生事件（最近最多 40 条）：',
      );
      for (const ev of native.events ?? []) {
        extraLines.push(`[${stamp(ev.at)}] ${ev.event}${ev.detail ? ` ${ev.detail}` : ''}`);
      }
      if (native.state) {
        extraLines.push(`state 摘要：${maskPatterns(JSON.stringify(native.state))}`);
      }
    }
  } catch {
    // 忽略闲时缓存原生诊断读取失败
  }
  try {
    const annStats = await getNativeAnnotationStats();
    if (annStats) {
      extraLines.push('', '# 后台 AI 解析请求统计（已脱敏）', JSON.stringify(annStats));
    }
  } catch {
    // 忽略后台解析统计读取失败
  }
  try {
    const backupBridge = getNativeBackupBridge();
    if (backupBridge) {
      const [backupStatus, backupDiag, backupPerf] = await Promise.all([
        backupBridge.getStatus(),
        backupBridge.getDiagnostics(),
        backupBridge.getPerfMetrics ? backupBridge.getPerfMetrics().catch(() => null) : Promise.resolve(null),
      ]);
      extraLines.push(
        '',
        '# 原生自动备份诊断（已脱敏）',
        `加密状态：${backupStatus.encrypted ? 'AES-GCM-Keystore' : '否'} | 密钥健康：${backupStatus.keystoreHealthy ? '是' : '否'} | 有效版本数：${backupStatus.generations.length} | 占用：${backupStatus.storageBytes}B`,
      );
      if (backupPerf) {
        extraLines.push(`原生备份性能：${JSON.stringify(backupPerf)}`);
      }
      for (const ev of backupDiag.events ?? []) {
        extraLines.push(`[${stamp(ev.at)}] ${ev.event}${ev.detail ? ` ${ev.detail}` : ''}`);
      }
    }
  } catch {
    // 忽略备份诊断读取失败
  }
  if (extraLines.length === 0) return base;
  return maskPatterns(`${base}${extraLines.join('\n')}\n`);
}

let installed = false;

/** 捕获未处理异常（重复调用安全），避免崩溃现场没有日志可查 */
export function installGlobalDiagnostics(target: Window | undefined = typeof window === 'undefined' ? undefined : window): void {
  if (installed || !target) return;
  installed = true;
  startPerfMonitor('main');
  // 只读脱敏诊断直读入口（供测试工具直接读取内存日志、性能摘要与单调计数器，无需导航设置页）
  (target as unknown as Record<string, unknown>).__qingguReadDiagnostics = () => formatDiagnosticsAsync();
  (target as unknown as Record<string, unknown>).__qingguReadTelemetry = () => getTelemetrySnapshot();
  (target as unknown as Record<string, unknown>).__qingguReadPerfSummary = () => getPerfSummary();
  (target as unknown as Record<string, unknown>).__qingguReadNativeAnnotationStats = () =>
    getNativeAnnotationStats();
  target.addEventListener('error', (event) => {
    const err = (event as ErrorEvent).error;
    logDiag('error', 'window.error', {
      message: (event as ErrorEvent).message,
      stack: err instanceof Error ? err.stack?.split('\n').slice(0, 3).join('\n') : undefined,
    });
  });
  target.addEventListener('unhandledrejection', (event) => {
    const reason = (event as PromiseRejectionEvent).reason;
    logDiag('error', 'unhandledrejection', {
      message: reason instanceof Error ? reason.message : String(reason),
    });
  });
}
