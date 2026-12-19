/**
 * 统一外部 HTTP 请求层（AGENTS.md §6.4）
 *
 * 路由策略：
 * 1. Android Capacitor 原生环境：走 CapacitorHttp.request() 直连外部 API（零 CORS）
 * 2. Web 本地开发（vite dev）：外部域名走内置 /api/cors-proxy 中间件绕过浏览器 CORS
 * 3. 其他环境 / 单元测试：走标准 fetch（支持依赖注入 transport）
 *
 * 重要约定：非 2xx（含 HTTP 429）不抛出网络异常，而是如实返回 status/headers/text，
 * 交由上层协议模块显式区分 429 限流、401 鉴权与 5xx 瞬时错。
 */

import { bumpTelemetry, bumpTelemetryHost, logDiag } from './diagnostics';

export const LOCAL_CORS_PROXY_PATH = '/api/cors-proxy';

export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** 超时（毫秒），缺省 120s；用于避免原生请求悬挂占住串行队列 */
  timeoutMs?: number;
  /** 响应类型：text（默认 JSON/文本）或 binary（OpenAI 兼容 /audio/speech 二进制音频流） */
  responseType?: 'text' | 'binary';
}

export const DEFAULT_HTTP_TIMEOUT_MS = 120_000;

export class HttpTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, message?: string) {
    super(message ?? `请求超时（${Math.round(timeoutMs / 1000)}s）`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** 识别结构化超时错误及其 cause 链（兼容 Android Capacitor 桥接 error.code / SocketTimeoutException / Read timed out） */
export function isTimeoutError(error: unknown): boolean {
  if (error instanceof HttpTimeoutError) return true;
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const rec = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    const name = typeof rec.name === 'string' ? rec.name : '';
    const code = typeof rec.code === 'string' ? rec.code : '';
    const message = typeof rec.message === 'string' ? rec.message : '';
    if (
      name === 'TimeoutError' ||
      /SocketTimeoutException|TimeoutException/i.test(name) ||
      /SocketTimeoutException|TimeoutException|ETIMEDOUT|TIMEOUT/i.test(code) ||
      /超时|timeout|timed[\s_-]?out|etimedout/i.test(message)
    ) {
      return true;
    }
    current = rec.cause;
  }
  if (typeof error === 'string') {
    return /SocketTimeoutException|TimeoutException|超时|timeout|timed[\s_-]?out|etimedout/i.test(error);
  }
  return false;
}

/** 保留原生桥接拒绝对象的 code/name/message/cause，避免包装成普通 Error 时丢掉结构化超时码 */
function normalizeRejectionError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (error && typeof error === 'object') {
    const rec = error as { name?: unknown; code?: unknown; message?: unknown };
    const message = typeof rec.message === 'string' && rec.message.trim() ? rec.message : '请求失败';
    const wrapped = new Error(message) as Error & { code?: string; cause?: unknown };
    if (typeof rec.name === 'string' && rec.name.trim()) wrapped.name = rec.name;
    if (typeof rec.code === 'string' && rec.code.trim()) wrapped.code = rec.code;
    wrapped.cause = error;
    return wrapped;
  }
  return new Error(typeof error === 'string' && error.trim() ? error : '请求失败');
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  /** responseType === 'binary' 时返回原始字节 */
  bytes?: Uint8Array;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

interface CapacitorHttpPluginLike {
  request(options: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    data?: unknown;
    responseType?: 'text' | 'json' | 'blob';
    connectTimeout?: number;
    readTimeout?: number;
  }): Promise<{
    status: number;
    headers?: Record<string, string>;
    data: unknown;
  }>;
}

const DEFAULT_NATIVE_CONNECT_TIMEOUT_MS = 30_000;

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
  Plugins?: {
    CapacitorHttp?: CapacitorHttpPluginLike;
  };
}

/**
 * 归一化 OpenAI 兼容 Base URL：
 * - 去除首尾空白与结尾斜杠
 * - 剔除用户误粘贴的结尾 `/chat/completions`，杜绝双重拼接 404
 */
export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/+$/, '');
}

/** 拼接归一化后的 Base URL 与接口路径 */
export function joinEndpoint(baseUrl: string, path: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalized}${cleanPath}`;
}

/** 大小写无关读取响应头 */
export function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/** 解析 Retry-After（支持秒数或 HTTP-date），非法则返回 null */
export function parseRetryAfterSec(value: string | undefined, nowMs = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, Math.ceil((parsedDate - nowMs) / 1000));
  }
  return null;
}

function getCapacitorHttp(): CapacitorHttpPluginLike | null {
  const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return cap.Plugins?.CapacitorHttp ?? null;
}

function isDevBrowserProxyEligible(url: string): boolean {
  if (typeof window === 'undefined') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const isDev = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
    if (!isDev) return false;
    return new URL(url).origin !== window.location.origin;
  } catch {
    return false;
  }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

/**
 * 让 Promise 响应 AbortSignal 与超时。
 *
 * CapacitorHttp 的原生请求本身不可取消，但调用方（MiMo 串行队列）必须能立刻退出：
 * 否则「停止闲时缓存 → 点播放」会被上一个在途请求堵住整个队列。
 */
function withAbortAndTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T> {
  if (!signal && timeoutMs <= 0) return promise;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    function onAbort(): void {
      finish(() => reject(new DOMException('请求已取消', 'AbortError')));
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(
        () => finish(() => reject(new HttpTimeoutError(timeoutMs))),
        timeoutMs,
      );
    }

    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => {
        finish(() => reject(normalizeRejectionError(error)));
      },
    );
  });
}

/**
 * 每个 origin 的原生请求串行槽。
 *
 * CapacitorHttp 的原生请求无法取消，所以「调用方已取消」不等于「请求真的结束」。
 * 若立刻放行下一个请求，旧请求仍在跑 → 同一时刻两个在途请求，重复占用配额。
 * 因此：取消只结束调用方的等待，槽位等原生真正 settle 后才释放。
 */
const nativeSlots = new Map<string, Promise<void>>();
const abandonedNativeRequests = new Set<Promise<void>>();

/** 原生 Worker 不经过 JS 串行槽。移交前只等已取消或超时、底层尚未结束的请求。 */
export async function drainAbandonedNativeRequests(): Promise<void> {
  await Promise.all([...abandonedNativeRequests]);
}

/** 原生请求彻底失联时的兜底放行时间，避免槽位永久占住 */
const NATIVE_SLOT_MAX_MS = 300_000;

/** 测试用：清空槽位状态，避免用例之间互相阻塞 */
export function resetNativeSlotsForTest(): void {
  nativeSlots.clear();
  abandonedNativeRequests.clear();
}

function originKey(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** 等待前置槽位释放，同时允许当前调用方提前取消（绝不提前放行前置原生请求占用的槽位） */
function waitForSlotOrAbort(previous: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return previous;
  if (signal.aborted) return Promise.reject(new DOMException('请求已取消', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(new DOMException('请求已取消', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    previous.then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

async function capacitorTransport(req: HttpRequest, plugin: CapacitorHttpPluginLike): Promise<HttpResponse> {
  if (req.signal?.aborted) {
    throw new DOMException('请求已取消', 'AbortError');
  }
  let data: unknown = req.body;
  if (typeof req.body === 'string' && (req.headers?.['Content-Type'] ?? '').includes('application/json')) {
    try {
      data = JSON.parse(req.body);
    } catch {
      data = req.body;
    }
  }

  const origin = originKey(req.url);
  const previous = nativeSlots.get(origin) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  nativeSlots.set(origin, tail);

  const cleanupSlot = (): void => {
    if (nativeSlots.get(origin) === tail) {
      void tail.then(() => {
        if (nativeSlots.get(origin) === tail) nativeSlots.delete(origin);
      });
    }
  };

  // 等上一个原生请求真正结束；等待期间被取消则立即退出并释放自己的空门闸，
  // 但 tail 仍挂在 previous 之后，确保上一个仍在途的原生请求不被并发打穿。
  try {
    await waitForSlotOrAbort(previous, req.signal);
  } catch (error) {
    release();
    cleanupSlot();
    throw error;
  }
  if (req.signal?.aborted) {
    release();
    cleanupSlot();
    throw new DOMException('请求已取消', 'AbortError');
  }

  let slotTimer: ReturnType<typeof setTimeout> | null = null;
  const releaseSlot = (): void => {
    if (slotTimer !== null) {
      clearTimeout(slotTimer);
      slotTimer = null;
    }
    release();
    cleanupSlot();
  };
  // 原生请求失联时兜底放行，避免整条链路被永久堵住（保持 300s 不误伤仍在途请求）
  slotTimer = setTimeout(releaseSlot, NATIVE_SLOT_MAX_MS);

  const timeoutMs = req.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const connectTimeout = Math.min(DEFAULT_NATIVE_CONNECT_TIMEOUT_MS, Math.max(1000, timeoutMs));

  let nativePromise: Promise<{ status: number; headers?: Record<string, string>; data: unknown }>;
  try {
    nativePromise = plugin.request({
      url: req.url,
      method: req.method ?? 'POST',
      headers: req.headers,
      data,
      responseType: req.responseType === 'binary' ? 'blob' : 'text',
      connectTimeout,
      readTimeout: timeoutMs,
    });
  } catch (error) {
    releaseSlot();
    throw normalizeRejectionError(error);
  }
  // 槽位只看原生是否真的结束，与调用方是否已取消无关
  void nativePromise.then(releaseSlot, releaseSlot);

  const response = await withAbortAndTimeout(nativePromise, req.signal, timeoutMs).catch(error => {
    // 复用已有槽位的失联超时，既不延迟前台取消，也不让后台抢跑。
    abandonedNativeRequests.add(gate);
    void gate.then(() => abandonedNativeRequests.delete(gate));
    throw error;
  });
  // 超时/取消后原生请求仍可能返回，这里只是不再有调用方在等它
  if (req.signal?.aborted) {
    throw new DOMException('请求已取消', 'AbortError');
  }
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(response.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = String(v);
  }
  if (req.responseType === 'binary' && typeof response.data === 'string' && response.status === 200) {
    try {
      const b64 = response.data.replace(/^data:[^;]+;base64,/, '');
      const raw = atob(b64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      return { status: response.status, headers: normalizedHeaders, text: '', bytes };
    } catch {
      // 回退文本
    }
  }
  const text =
    typeof response.data === 'string'
      ? response.data
      : response.data == null
        ? ''
        : JSON.stringify(response.data);
  return { status: response.status, headers: normalizedHeaders, text };
}

export const defaultHttpTransport: HttpTransport = async (req: HttpRequest): Promise<HttpResponse> => {
  const capHttp = getCapacitorHttp();
  if (capHttp) {
    return capacitorTransport(req, capHttp);
  }

  const method = req.method ?? 'POST';
  const headers: Record<string, string> = { ...(req.headers ?? {}) };
  let targetUrl = req.url;

  if (isDevBrowserProxyEligible(req.url)) {
    targetUrl = LOCAL_CORS_PROXY_PATH;
    headers['X-Proxy-Target'] = req.url;
  }

  const response = await fetch(targetUrl, {
    method,
    headers,
    body: method === 'GET' ? undefined : req.body,
    signal: req.signal,
  });

  if (req.responseType === 'binary') {
    const buf = await response.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const text = response.status === 200 ? '' : new TextDecoder('utf-8').decode(bytes);
    return {
      status: response.status,
      headers: headersToRecord(response.headers),
      text,
      bytes,
    };
  }

  const text = await response.text();
  return {
    status: response.status,
    headers: headersToRecord(response.headers),
    text,
  };
};

let httpSeq = 0;

function parseSafeUrlMeta(rawUrl: string): { host: string; path: string } {
  try {
    const parsed = new URL(rawUrl);
    return { host: parsed.host || parsed.origin, path: parsed.pathname || '/' };
  } catch {
    return { host: 'invalid', path: '/' };
  }
}

export async function httpRequest(
  request: HttpRequest,
  transport: HttpTransport = defaultHttpTransport,
): Promise<HttpResponse> {
  const seq = (httpSeq += 1);
  const method = request.method ?? 'POST';
  const { host, path } = parseSafeUrlMeta(request.url);
  const transportKind =
    transport === defaultHttpTransport
      ? getCapacitorHttp()
        ? 'capacitor'
        : isDevBrowserProxyEligible(request.url)
          ? 'dev-proxy'
          : 'fetch'
      : 'custom';
  const startedAt = Date.now();
  bumpTelemetry('httpRequests');
  bumpTelemetryHost(host);
  logDiag('info', 'http.request', { seq, method, host, path, transport: transportKind });

  try {
    const response = await transport(request);
    const ms = Date.now() - startedAt;
    const responseBytes = response.bytes?.byteLength ?? response.text.length;
    if (response.status >= 200 && response.status < 300) {
      bumpTelemetry('httpSuccess');
      logDiag('info', 'http.response', { seq, host, path, status: response.status, ms, bytes: responseBytes });
    } else {
      bumpTelemetry('httpError');
      logDiag('warn', 'http.response', { seq, host, path, status: response.status, ms, bytes: responseBytes });
    }
    return response;
  } catch (error) {
    const ms = Date.now() - startedAt;
    const isAbort =
      (error instanceof Error && error.name === 'AbortError') || Boolean(request.signal?.aborted);
    if (isAbort) {
      bumpTelemetry('httpAborted');
    } else {
      bumpTelemetry('httpNetworkErrors');
    }
    const kind = isAbort
      ? 'abort'
      : isTimeoutError(error)
        ? 'timeout'
        : error instanceof Error
          ? error.name
          : 'network_error';
    logDiag('warn', 'http.error', { seq, host, path, kind, ms });
    throw error;
  }
}

/** 脱敏请求头（用于诊断日志，严禁输出真实 API Key） */
export function maskSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'api-key' || lower === 'x-api-key') {
      masked[key] = value.length <= 8 ? '***' : `${value.slice(0, 4)}***${value.slice(-4)}`;
    } else {
      masked[key] = value;
    }
  }
  return masked;
}
