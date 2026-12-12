import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HtmlAudioBackend } from '../src/core/audioBackend';

class FakeAudioElement {
  static instances: FakeAudioElement[] = [];

  src = '';
  currentTime = 0;
  playbackRate = 1;
  readyState = 0;
  duration = 10;
  paused = true;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, () => void>();

  constructor() {
    FakeAudioElement.instances.push(this);
  }

  play(): Promise<void> {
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
  it('stop() 会结束挂起的 play()，不会让调用方 finally 永久卡住', async () => {
    const backend = new HtmlAudioBackend();
    const promise = backend.play(new Blob(['x']), { rate: 1 });

    expect(backend.available).toBe(true);
    backend.stop();

    await expect(promise).resolves.toBeUndefined();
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
    void backend.play(new Blob(['x']), { rate: 1 });
    backend.setRate(5);
    expect(FakeAudioElement.instances[0]?.playbackRate).toBe(3);
    backend.setRate(0.2);
    expect(FakeAudioElement.instances[0]?.playbackRate).toBe(0.5);
    backend.stop();
  });

  it('seek 夹紧到 0..duration', () => {
    const backend = new HtmlAudioBackend();
    void backend.play(new Blob(['x']), { rate: 1 });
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
    await first;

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

    await first;
    const element = FakeAudioElement.instances[0];
    expect(element?.src).toBe('blob:2');
    expect(backend.available).toBe(true);

    element?.onended?.();
    await second;
  });
});
