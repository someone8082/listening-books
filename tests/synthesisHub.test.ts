import { describe, expect, it } from 'vitest';
import { SynthesisHub } from '../src/core/synthesisHub';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SynthesisHub', () => {
  it('同一 key 的并发请求只发起一次，等待者共享结果', async () => {
    const hub = new SynthesisHub<string>();
    const d = deferred<string>();
    let started = 0;
    const start = (): Promise<string> => {
      started += 1;
      return d.promise;
    };

    const first = hub.request('k', start);
    const second = hub.request('k', start);
    expect(started).toBe(1);
    expect(hub.inFlightCount).toBe(1);

    d.resolve('audio');
    await expect(first).resolves.toBe('audio');
    await expect(second).resolves.toBe('audio');
    expect(hub.inFlightCount).toBe(0);
  });

  it('单个等待者取消不会中止底层请求，另一个仍拿到结果', async () => {
    const hub = new SynthesisHub<string>();
    const d = deferred<string>();
    let inner: AbortSignal | null = null;
    let started = 0;
    const start = (signal: AbortSignal): Promise<string> => {
      started += 1;
      inner = signal;
      return d.promise;
    };

    const prefetch = new AbortController();
    const playback = new AbortController();
    const prefetchPromise = hub.request('k', start, prefetch.signal);
    const playbackPromise = hub.request('k', start, playback.signal);

    // 预取被新的预取批次取消 —— 这正是之前会误杀播放的路径
    prefetch.abort();
    await expect(prefetchPromise).rejects.toThrow('请求已取消');
    expect(inner).not.toBeNull();
    expect((inner as unknown as AbortSignal).aborted).toBe(false);

    d.resolve('audio');
    await expect(playbackPromise).resolves.toBe('audio');
    expect(started).toBe(1);
  });

  it('所有等待者都取消时才中止底层请求', async () => {
    const hub = new SynthesisHub<string>();
    const d = deferred<string>();
    let inner: AbortSignal | null = null;
    const start = (signal: AbortSignal): Promise<string> => {
      inner = signal;
      return d.promise;
    };

    const a = new AbortController();
    const b = new AbortController();
    const pa = hub.request('k', start, a.signal);
    const pb = hub.request('k', start, b.signal);

    a.abort();
    expect((inner as unknown as AbortSignal).aborted).toBe(false);
    b.abort();

    await expect(pa).rejects.toThrow('请求已取消');
    await expect(pb).rejects.toThrow('请求已取消');
    expect((inner as unknown as AbortSignal).aborted).toBe(true);
    expect(hub.inFlightCount).toBe(0);
  });

  it('底层失败会通知所有等待者，且任务被清理', async () => {
    const hub = new SynthesisHub<string>();
    const d = deferred<string>();
    const start = (): Promise<string> => d.promise;

    const first = hub.request('k', start);
    const second = hub.request('k', start);
    d.reject(new Error('429 too many requests'));

    await expect(first).rejects.toThrow('429');
    await expect(second).rejects.toThrow('429');
    expect(hub.inFlightCount).toBe(0);
  });

  it('结果结算后再次请求会重新发起（hub 不做结果缓存）', async () => {
    const hub = new SynthesisHub<string>();
    let started = 0;
    const start = (): Promise<string> => {
      started += 1;
      return Promise.resolve(`audio-${started}`);
    };

    await expect(hub.request('k', start)).resolves.toBe('audio-1');
    await expect(hub.request('k', start)).resolves.toBe('audio-2');
    expect(started).toBe(2);
  });

  it('已 abort 的 signal 会立即拒绝且不启动请求', async () => {
    const hub = new SynthesisHub<string>();
    let started = 0;
    const start = (): Promise<string> => {
      started += 1;
      return Promise.resolve('audio');
    };
    const controller = new AbortController();
    controller.abort();

    await expect(hub.request('k', start, controller.signal)).rejects.toThrow('请求已取消');
    // 预取消的 signal 不进链：既不创建任务，也不启动底层请求
    expect(hub.inFlightCount).toBe(0);
    expect(started).toBe(0);
  });

  it('cancelAll 中止全部在途任务', async () => {
    const hub = new SynthesisHub<string>();
    const signals: AbortSignal[] = [];
    const start = (signal: AbortSignal): Promise<string> => {
      signals.push(signal);
      return new Promise<string>(() => {});
    };

    void hub.request('a', start).catch(() => {});
    void hub.request('b', start).catch(() => {});
    expect(hub.inFlightCount).toBe(2);

    hub.cancelAll();
    expect(hub.inFlightCount).toBe(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });
});
