import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultHttpTransport, resetNativeSlotsForTest, drainAbandonedNativeRequests } from '../src/core/httpClient';

interface NativeResponse {
  status: number;
  headers?: Record<string, string>;
  data: unknown;
}

interface FakeCapacitorHttp {
  request: (options: Record<string, unknown>) => Promise<NativeResponse>;
}

interface FakeCapacitor {
  isNativePlatform?: () => boolean;
  Plugins?: { CapacitorHttp?: FakeCapacitorHttp };
}

const globalWithCap = globalThis as unknown as { Capacitor?: FakeCapacitor };
const originalCapacitor = globalWithCap.Capacitor;

function installNative(request: FakeCapacitorHttp): void {
  globalWithCap.Capacitor = {
    isNativePlatform: () => true,
    Plugins: { CapacitorHttp: request },
  };
}

beforeEach(() => {
  vi.useRealTimers();
  resetNativeSlotsForTest();
});

afterEach(() => {
  globalWithCap.Capacitor = originalCapacitor;
  vi.useRealTimers();
});

describe('CapacitorHttp 原生传输', () => {
  it('正常返回时解析为统一响应结构', async () => {
    installNative({
      request: async () => ({
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        data: '{"ok":true}',
      }),
    });

    const res = await defaultHttpTransport({ url: 'https://api.example.com/v1', method: 'POST' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('{"ok":true}');
    expect(res.headers['content-type']).toBe('application/json');
  });

  it('原生请求透传 connectTimeout 与 readTimeout，防止移动端底层连接无限悬挂', async () => {
    const request = vi.fn(async () => ({ status: 200, headers: {}, data: 'ok' }));
    installNative({ request });

    await defaultHttpTransport({
      url: 'https://api.example.com/v1',
      method: 'POST',
      timeoutMs: 45_000,
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        connectTimeout: 30_000,
        readTimeout: 45_000,
      }),
    );
  });

  it('在等待前置原生槽位期间被取消：立即退出且不破坏前置请求的独占槽位', async () => {
    const resolvers: Array<(value: NativeResponse) => void> = [];
    const request = vi.fn(
      () =>
        new Promise<NativeResponse>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    installNative({ request });
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    const first = defaultHttpTransport({ url: 'https://api.example.com/v1' });
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    const secondCtrl = new AbortController();
    const second = defaultHttpTransport({
      url: 'https://api.example.com/v1',
      signal: secondCtrl.signal,
    });
    const third = defaultHttpTransport({ url: 'https://api.example.com/v1' });
    await flush();

    // 取消排在队里的第二个请求：应立即抛出 AbortError，且第一个仍在途、第三个不得抢跑
    secondCtrl.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).toHaveBeenCalledTimes(1);

    // 第一个完成后，第三个正常发出
    resolvers[0]?.({ status: 200, data: '1' });
    await expect(first).resolves.toMatchObject({ text: '1' });
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ status: 200, data: '3' });
    await expect(third).resolves.toMatchObject({ text: '3' });
  });

  it('请求发出后取消：调用方立即收到 AbortError，不再等待原生返回', async () => {
    let resolveNative: (value: NativeResponse) => void = () => {};
    installNative({
      request: () =>
        new Promise<NativeResponse>((resolve) => {
          resolveNative = resolve;
        }),
    });

    const controller = new AbortController();
    const pending = defaultHttpTransport({
      url: 'https://api.example.com/v1',
      signal: controller.signal,
    });

    // 原生请求已发出、尚未返回时取消
    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    // 原生侧随后返回也不应影响已结束的调用
    resolveNative({ status: 200, data: 'late' });
  });

  it('超时会主动失败，避免悬挂请求堵住串行队列', async () => {
    vi.useFakeTimers();
    installNative({ request: () => new Promise(() => {}) });

    const pending = defaultHttpTransport({
      url: 'https://api.example.com/v1',
      timeoutMs: 5000,
    });
    const assertion = expect(pending).rejects.toThrow(/请求超时/);
    await vi.advanceTimersByTimeAsync(5001);
    await assertion;
  });

  it('取消后不立刻释放原生槽位：下一个请求必须等旧请求真正结束', async () => {
    const resolvers: Array<(value: NativeResponse) => void> = [];
    const request = vi.fn(
      () =>
        new Promise<NativeResponse>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    installNative({ request });
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    const first = new AbortController();
    const pending = defaultHttpTransport({
      url: 'https://api.example.com/v1',
      signal: first.signal,
    });
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    first.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    // 旧的原生请求仍在途：新请求不得并发发出（否则峰值 2、重复耗额）
    const next = defaultHttpTransport({ url: 'https://api.example.com/v1' });
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    // 旧请求真正结束后才放行
    resolvers[0]?.({ status: 200, data: 'old' });
    await flush();
    expect(request).toHaveBeenCalledTimes(2);

    resolvers[1]?.({ status: 200, data: 'new' });
    await expect(next).resolves.toMatchObject({ status: 200, text: 'new' });
  });

  it('不同 origin 之间互不阻塞', async () => {
    const resolvers: Array<(value: NativeResponse) => void> = [];
    const request = vi.fn(
      () =>
        new Promise<NativeResponse>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    installNative({ request });
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    void defaultHttpTransport({ url: 'https://api.a.example/v1' });
    await flush();
    void defaultHttpTransport({ url: 'https://api.b.example/v1' });
    await flush();

    expect(request).toHaveBeenCalledTimes(2);
  });

  it('调用前已取消则不发起请求', async () => {
    const request = vi.fn(async () => ({ status: 200, data: 'x' }));
    installNative({ request });

    const controller = new AbortController();
    controller.abort();
    await expect(
      defaultHttpTransport({ url: 'https://api.example.com/v1', signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).not.toHaveBeenCalled();
  });
});

it('取消立即返回，移交原生缓存前等待真实 HTTP 请求结束', async () => {
  let finish!: (response: NativeResponse) => void;
  const started = new Promise<void>(resolve => {
    installNative({ request: () => new Promise<NativeResponse>(done => { finish = done; resolve(); }) });
  });
  const abort = new AbortController();
  const request = defaultHttpTransport({ url: 'https://api.example.com/tts', signal: abort.signal });
  await started;
  abort.abort();
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  const resume = vi.fn();
  const pending = drainAbandonedNativeRequests().then(resume);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(resume).not.toHaveBeenCalled();
  finish({ status: 200, data: 'late' });
  await pending;
  expect(resume).toHaveBeenCalledTimes(1);
});
