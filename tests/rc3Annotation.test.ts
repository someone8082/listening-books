import { describe, expect, it, vi, afterEach } from 'vitest';
import { requestAnnotation } from '../src/core/annotationRetry';
import { switchAnnotation } from '../src/state/aiAnnotation';
import type { HttpResponse } from '../src/core/httpClient';

const req = { url: 'https://example.test/v1' };
const response = (status: number, text = ''): HttpResponse => ({ status, text, headers: {} });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('RC3 解析执行权', () => {
  it('暂停确认前不启动，重复点击不二次暂停', async () => {
    let release!: () => void;
    const pause = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const start = vi.fn();
    const run = () => switchAnnotation(pause, () => true, start);
    const first = run();
    await run();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    release();
    await first;
    expect(start).toHaveBeenCalledOnce();
  });
  it('切走或暂停异常不启动', async () => {
    const start = vi.fn();
    await switchAnnotation(async () => {}, () => false, start);
    await expect(switchAnnotation(async () => { throw Error('暂停失败'); }, () => true, start)).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
  });
});
describe('RC3 解析限流', () => {
  it.each([401, 403, 400, 404, 429])('永久错误 %i 不重试', async code => {
    const send = vi.fn(async () => response(code, 'insufficient_quota'));
    const result = requestAnnotation(req, send, 'test', vi.fn());
    if (code === 429) await expect(result).rejects.toThrow('额度不足');
    else expect((await result).status).toBe(code);
    expect(send).toHaveBeenCalledOnce();
  });
  it.each([408,429,500,503])('瞬时错误 %i 最多重试三次', async code => {
    vi.useFakeTimers();
    const send = vi.fn(async () => response(code));
    const job = requestAnnotation(req, send, 'test', vi.fn());
    await vi.runAllTimersAsync();
    expect((await job).status).toBe(code);
    expect(send).toHaveBeenCalledTimes(4);
  });
  it.each(['12', 'Thu, 01 Jan 1970 00:00:12 GMT'])('暂停后重入遵守冷却 %s', async value => {
    vi.useFakeTimers({ now: 0 });
    const map = new Map<string,string>();
    vi.stubGlobal('localStorage', {getItem: (k:string) => map.get(k),setItem: (k:string,v:string)=>map.set(k,v),removeItem:(k:string)=>map.delete(k)});
    const controller = new AbortController();
    const send = vi.fn().mockResolvedValueOnce({...response(429),headers:{'Retry-After':value}}).mockResolvedValue(response(200));
    const job = requestAnnotation({...req,signal:controller.signal}, send, 'test', vi.fn());
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await expect(job).rejects.toBeDefined();
    const resumed = requestAnnotation(req, send, 'test', vi.fn());
    await vi.advanceTimersByTimeAsync(11499);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect((await resumed).status).toBe(200);
  });
});
