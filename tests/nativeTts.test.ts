import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { speakMock, stopMock } = vi.hoisted(() => ({
  speakMock: vi.fn(),
  stopMock: vi.fn(),
}));

vi.mock('@capacitor-community/text-to-speech', () => ({
  TextToSpeech: { speak: speakMock, stop: stopMock },
}));

import { NativeSpeechBackend, createSystemSpeechBackend } from '../src/core/systemTts';
import { isNativePlatform } from '../src/core/platform';

const globalWithCap = globalThis as unknown as { Capacitor?: { isNativePlatform?: () => boolean } };
const originalCapacitor = globalWithCap.Capacitor;

beforeEach(() => {
  speakMock.mockReset();
  stopMock.mockReset();
  stopMock.mockResolvedValue(undefined);
  globalWithCap.Capacitor = { isNativePlatform: () => true };
});

afterEach(() => {
  globalWithCap.Capacitor = originalCapacitor;
});

describe('NativeSpeechBackend（Android TextToSpeech）', () => {
  it('原生环境下按平台选择后端', () => {
    expect(isNativePlatform()).toBe(true);
    expect(createSystemSpeechBackend()).toBeInstanceOf(NativeSpeechBackend);
  });

  it('调用插件朗读中文并把倍速夹紧到 2.0 以内', async () => {
    speakMock.mockResolvedValue(undefined);
    const backend = new NativeSpeechBackend();
    await backend.speak('天亮了。', { rate: 2.6 });

    expect(speakMock).toHaveBeenCalledTimes(1);
    expect(speakMock.mock.calls[0][0]).toMatchObject({
      text: '天亮了。',
      lang: 'zh-CN',
      rate: 2,
      queue: 0,
    });
  });

  it('自动续读：一句结束后 Promise 正常 resolve', async () => {
    speakMock.mockResolvedValue(undefined);
    await expect(new NativeSpeechBackend().speak('第二句。', { rate: 1 })).resolves.toBeUndefined();
  });

  it('朗读中被取消：调用 stop 并结束当前 Promise，不报错', async () => {
    let finish: () => void = () => {};
    speakMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    const backend = new NativeSpeechBackend();
    const controller = new AbortController();
    const pending = backend.speak('第一句。', { rate: 1 }, controller.signal);

    await Promise.resolve();
    controller.abort();

    await expect(pending).resolves.toBeUndefined();
    expect(stopMock).toHaveBeenCalled();
    // 原生侧随后返回也不影响已结束的调用
    finish();
  });

  it('插件失败时抛出可读错误', async () => {
    speakMock.mockRejectedValue(new Error('TTS engine missing'));
    await expect(new NativeSpeechBackend().speak('测试', { rate: 1 })).rejects.toThrow(
      'TTS engine missing',
    );
  });

  it('cancel 会停止原生语音', async () => {
    speakMock.mockResolvedValue(undefined);
    const backend = new NativeSpeechBackend();
    await backend.speak('测试', { rate: 1 });
    backend.cancel();
    expect(stopMock).toHaveBeenCalled();
  });
});
