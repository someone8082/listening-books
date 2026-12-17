import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioPlaybackError, HtmlAudioBackend, validateAudioBlobPlayable } from '../src/core/audioBackend';

class FakeAudioElement {
  static instances: FakeAudioElement[] = [];

  src = '';
  currentTime = 0;
  playbackRate = 1;
  readyState = 0;
  duration = 10;
  paused = true;
  playCalls = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  error: { code: number } | null = null;
  private listeners = new Map<string, () => void>();

  constructor() {
    FakeAudioElement.instances.push(this);
  }

  play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
  }

  load(): void {}

  removeAttribute(): void {
    this.src = '';
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }

  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }

  emit(type: string): void {
    this.listeners.get(type)?.();
    this.listeners.delete(type);
  }
}

const OriginalAudio = (globalThis as { Audio?: unknown }).Audio;
const OriginalCreate = URL.createObjectURL;
const OriginalRevoke = URL.revokeObjectURL;

beforeEach(() => {
  FakeAudioElement.instances = [];
  (globalThis as { Audio?: unknown }).Audio = FakeAudioElement;
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
});

afterEach(() => {
  (globalThis as { Audio?: unknown }).Audio = OriginalAudio;
  URL.createObjectURL = OriginalCreate;
  URL.revokeObjectURL = OriginalRevoke;
});

describe('HtmlAudioBackend', () => {
  it('用 detached media 元素完成 canplay 预检且不启动播放', async () => {
    const promise = validateAudioBlobPlayable(new Blob(['valid-audio']), { timeoutMs: 100 });
    const element = FakeAudioElement.instances[FakeAudioElement.instances.length - 1];
    expect(element).toBeDefined();
    expect(element?.paused).toBe(true);
    element?.emit('canplay');
    await expect(promise).resolves.toBeUndefined();
    expect(element?.paused).toBe(true);
    expect(element?.playCalls).toBe(0);
  });

  it('detached media 元素报告解码错误时拒绝预检', async () => {
    const promise = validateAudioBlobPlayable(new Blob(['bad-audio']), { timeoutMs: 100 });
    const element = FakeAudioElement.instances[FakeAudioElement.instances.length - 1];
    if (element) {
      element.error = { code: 3 };
      element.emit('error');
    }
    await expect(promise).rejects.toMatchObject({ kind: 'decode' });
  });

  it('canplay 未到达时在限定时间内失败并清理 detached 元素与 Blob URL', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const promise = validateAudioBlobPlayable(new Blob(['slow-audio']), { timeoutMs: 5 });
    const element = FakeAudioElement.instances[FakeAudioElement.instances.length - 1];

    await expect(promise).rejects.toMatchObject({ kind: 'unknown' });
    expect(element?.paused).toBe(true);
    expect(element?.src).toBe('');
    expect(revoke).toHaveBeenCalledWith('blob:mock');
  });

  it('stop() 会结束挂起的 play()，不会让调用方 finally 永久卡住', async () => {
    const backend = new HtmlAudioBackend();
    const promise = backend.play(new Blob(['x']), { rate: 1 });

    expect(backend.available).toBe(true);
    backend.stop();

    await expect(promise).rejects.toMatchObject({ kind: 'interrupted' });
    expect(backend.available).toBe(false);
  });

  it('startAtSec 在元数据加载前不赋值，loadedmetadata 后才定位', async () => {
    const backend = new HtmlAudioBackend();
    const promise = backend.play(new Blob(['x']), { rate: 1, startAtSec: 4 });

    const element = FakeAudioElement.instances[0];
    expect(element?.currentTime).toBe(0);

    if (element) {
      element.readyState = 1;
      element.emit('loadedmetadata');
    }
    expect(element?.currentTime).toBe(4);

    element?.onended?.();
    await promise;
  });

  it('readyState 已就绪时立即定位', async () => {
    const backend = new HtmlAudioBackend();
    const element = new FakeAudioElement();
    element.readyState = 2;

    // 复用同一个元素实例，验证 readyState >= 1 分支
    (globalThis as { Audio?: unknown }).Audio = function AudioMock() {
      FakeAudioElement.instances.push(element);
      return element;
    };

    const promise = backend.play(new Blob(['x']), { rate: 1, startAtSec: 3 });
    expect(element.currentTime).toBe(3);
    element.onended?.();
    await promise;
  });

  it('setRate 受 0.5–3.0 夹紧', () => {
    const backend = new HtmlAudioBackend();
    void backend.play(new Blob(['x']), { rate: 1 }).catch(() => {});
    backend.setRate(5);
    expect(FakeAudioElement.instances[0]?.playbackRate).toBe(3);
    backend.setRate(0.2);
    expect(FakeAudioElement.instances[0]?.playbackRate).toBe(0.5);
    backend.stop();
  });

  it('seek 夹紧到 0..duration', () => {
    const backend = new HtmlAudioBackend();
    void backend.play(new Blob(['x']), { rate: 1 }).catch(() => {});
    const element = FakeAudioElement.instances[0];

    backend.seek(-5);
    expect(element?.currentTime).toBe(0);

    backend.seek(999);
    expect(element?.currentTime).toBe(10);

    backend.stop();
  });

  it('旧 play 的 loadedmetadata 定位不会串味到下一句', async () => {
    const backend = new HtmlAudioBackend();
    const first = backend.play(new Blob(['a']), { rate: 1, startAtSec: 4 });
    // 元数据还没加载就切句：监听必须被摘掉
    backend.stop();
    await first.catch(() => {});

    const second = backend.play(new Blob(['b']), { rate: 1 });
    const element = FakeAudioElement.instances[0];
    element.readyState = 1;
    element.emit('loadedmetadata');

    expect(element.currentTime).toBe(0);

    element.onended?.();
    await second;
  });

  it('并发 play 时旧调用的 finally 不会清掉新句的 src', async () => {
    let seq = 0;
    URL.createObjectURL = () => `blob:${(seq += 1)}`;

    const backend = new HtmlAudioBackend();
    const first = backend.play(new Blob(['a']), { rate: 1 });
    const second = backend.play(new Blob(['b']), { rate: 1 });

    await first.catch(() => {});
    const element = FakeAudioElement.instances[0];
    expect(element?.src).toBe('blob:2');
    expect(backend.available).toBe(true);

    element?.onended?.();
    await second;
  });

  it('play() 被 NotAllowedError 拒绝时归类为 permission', async () => {
    const backend = new HtmlAudioBackend();
    const err = new Error('denied');
    err.name = 'NotAllowedError';
    vi.spyOn(FakeAudioElement.prototype, 'play').mockRejectedValueOnce(err);
    await expect(backend.play(new Blob(['x']), { rate: 1 })).rejects.toMatchObject({ kind: 'permission' });
  });

  it('play() 被 AbortError 拒绝时归类为 interrupted', async () => {
    const backend = new HtmlAudioBackend();
    const err = new Error('aborted');
    err.name = 'AbortError';
    vi.spyOn(FakeAudioElement.prototype, 'play').mockRejectedValueOnce(err);
    await expect(backend.play(new Blob(['x']), { rate: 1 })).rejects.toMatchObject({ kind: 'interrupted' });
  });

  it('onerror 的 MediaError code=3 归类为 decode，code=4 归类为 unsupported', async () => {
    const backend = new HtmlAudioBackend();
    const p1 = backend.play(new Blob(['x']), { rate: 1 });
    const el = FakeAudioElement.instances[0];
    el.error = { code: 3 };
    el.onerror?.();
    await expect(p1).rejects.toMatchObject({ kind: 'decode' });

    const p2 = backend.play(new Blob(['x']), { rate: 1 });
    const el2 = FakeAudioElement.instances[0];
    el2.error = { code: 4 };
    el2.onerror?.();
    await expect(p2).rejects.toMatchObject({ kind: 'unsupported' });
  });

  it('自然结束 resolve，并且 onPlaying 只在收到 playing 事件时回调', async () => {
    const backend = new HtmlAudioBackend();
    let playing = 0;
    const p = backend.play(new Blob(['x']), { rate: 1, onPlaying: () => { playing += 1; } });
    const el = FakeAudioElement.instances[0];
    expect(playing).toBe(0);
    el.emit('playing');
    expect(playing).toBe(1);
    el.onended?.();
    await expect(p).resolves.toBeUndefined();
  });

  it('AudioPlaybackError 保留明确 kind', () => {
    expect(new AudioPlaybackError('decode', 'x').kind).toBe('decode');
  });
});
