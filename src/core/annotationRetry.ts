import { httpRequest, isTimeoutError, parseRetryAfterSec, type HttpRequest, type HttpTransport } from './httpClient';
import { logDiag } from './diagnostics';

const limit = 3;
type Cooldown = { until: number; attempt: number; status: number };
const prefix = 'qinggu_annotation_backoff_v1_';

function read(key: string): Cooldown | undefined {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(key) || 'null');
    if (Number.isSafeInteger(value?.until) && value.until > Date.now() &&
        Number.isInteger(value.attempt) && value.attempt >= 1 && value.attempt <= limit) return value;
  } catch { logDiag('warn', 'ai.cooldown.unreadable'); }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener('abort', done);
      clearTimeout(timer);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}

/** 每次重试单独经 httpRequest 记账。只保存服务指纹和冷却状态，不保存请求体。 */
export async function requestAnnotation(
  req: HttpRequest, transport: HttpTransport, scope: string, notify: (message: string) => void,
) {
  const key = prefix + scope;
  let wait = read(key);
  let attempt = wait?.attempt ?? 0;
  for (;;) {
    req.signal?.throwIfAborted();
    if (wait) {
      const reason = wait.status === 429 ? '服务限流' : wait.status ? '服务暂不可用' : '网络异常';
      while (Date.now() < wait.until) {
        const ms = wait.until - Date.now();
        notify(`${reason}，已完成的章节已保存。约 ${Math.ceil(ms / 1000)} 秒后重试（${attempt}/${limit}）`);
        await sleep(Math.min(ms, 1000), req.signal);
      }
      req.signal?.throwIfAborted();
      notify(`正在重试解析（${attempt}/${limit}）`);
      logDiag('info', 'ai.retry', { attempt, status: wait.status });
    }
    let result;
    try {
      result = await httpRequest(req, transport);
    } catch (err) {
      req.signal?.throwIfAborted();
      if (attempt >= limit || !(isTimeoutError(err) || (err instanceof Error &&
          /network|failed to fetch|网络不可用|load failed|connection reset/i.test(err.message)))) throw err;
    }
    const status = result?.status ?? 0;
    if (result && (status === 402 || (status === 429 &&
        /insufficient_quota|quota_exhausted|insufficient.balance|余额不足|额度用尽/i.test(result.text)))) {
      throw new Error('解析额度不足，请检查账户后手动继续');
    }
    if (result && status !== 408 && status !== 429 && status < 500) return result;
    const header = Object.entries(result?.headers ?? {}).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
    const seconds = parseRetryAfterSec(header);
    const delay = Math.max((seconds ?? 0) * 1000, Math.min(60000, 2000 * 2 ** attempt + Math.floor(Math.random() * 500)));
    if (!Number.isSafeInteger(Date.now() + delay)) throw new Error('服务端冷却时间异常，请稍后手动继续');
    wait = { until: Date.now() + delay, status, attempt: Math.min(++attempt, limit) };
    try { globalThis.localStorage?.setItem(key, JSON.stringify(wait)); }
    catch { logDiag('warn', 'ai.cooldown.unpersisted'); }
    if (attempt > limit && result) return result;
  }
}
