import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { speakMock, stopMock, voicesMock, thenAccessMock } = vi.hoisted(() => ({
  speakMock: vi.fn(),
  stopMock: vi.fn(),
  voicesMock: vi.fn(),
  thenAccessMock: vi.fn(),
}));

/**
 * 模拟 Capacitor registerPlugin() 的真实 Proxy 行为：
 * 未显式排除 `then`，访问任何未知属性都返回可调用的原生方法包装器。
 * 若上层把插件 Proxy 直接作为 Promise 返回值，JS 会调用 `proxy.then(resolve, reject)`，
 * 既不会回调 resolve/reject（永久挂起），又会产生未捕获拒绝。
 */
vi.mock('@capacitor-community/text-to-speech', () => {
  const impl: Record<string, unknown> = {
    speak: speakMock,
    stop: stopMock,
    getSupportedVoices: voicesMock,
  };
  const TextToSpeech = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === '$$typeof') return undefined;
        if (prop === 'toJSON') return () => ({});
        if (typeof prop === 'string' && prop in impl) return impl[prop];
        if (prop === 'then') {
          thenAccessMock();
          return () => Promise.reject(new Error('"TextToSpeech.then()" is not implemented on android'));
        }
        return () =>
          Promise.reject(new Error(`"TextToSpeech.${String(prop)}()" is not implemented on android`));
      },
    },
  );
  return { TextToSpeech };
});

import {
  NativeSpeechBackend,
  createSystemSpeechBackend,
  resetNativeTtsPluginForTest,
  splitForNativeTts,
} from '../src/core/systemTts';
import { isNativePlatform } from '../src/core/platform';

const globalWithCap = globalThis as unknown as { Capacitor?: { isNativePlatform?: () => boolean } };
const originalCapacitor = globalWithCap.Capacitor;

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const CHINESE_VOICES = {
  voices: [
    { lang: 'en-US', localService: true, name: 'English' },
    { lang: 'zh-CN', localService: true, name: 'Chinese' },
    { lang: 'zh-TW', localService: false, name: 'Chinese Remote' },
  ],
};

beforeEach(() => {
  resetNativeTtsPluginForTest();
  speakMock.mockReset();
  stopMock.mockReset();
  voicesMock.mockReset();
  thenAccessMock.mockReset();
  stopMock.mockResolvedValue(undefined);
  voicesMock.mockResolvedValue(CHINESE_VOICES);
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

  it('优先本地中文声线，倍速夹紧到 2.0', async () => {
    speakMock.mockResolvedValue(undefined);
    await new NativeSpeechBackend().speak('天亮了。', { rate: 2.6 });

    expect(speakMock).toHaveBeenCalledTimes(1);
    expect(speakMock.mock.calls[0][0]).toMatchObject({
      text: '天亮了。',
      rate: 2,
      voice: 1,
      queueStrategy: 0,
    });
  });

  it('没有本地中文声线时退回任意中文声线', async () => {
    voicesMock.mockResolvedValue({
      voices: [
        { lang: 'en-US', localService: true, name: 'English' },
        { lang: 'zh-CN', localService: false, name: 'Remote Chinese' },
      ],
    });
    speakMock.mockResolvedValue(undefined);
    await new NativeSpeechBackend().speak('测试', { rate: 1 });
    expect(speakMock.mock.calls[0][0]).toMatchObject({ voice: 1 });
  });

  it('声线列表里没有中文时给出中文语音包提示', async () => {
    voicesMock.mockResolvedValue({
      voices: [{ lang: 'en-US', localService: true, name: 'English' }],
    });
    await expect(new NativeSpeechBackend().speak('测试', { rate: 1 })).rejects.toThrow(
      /中文语音包/,
    );
    expect(speakMock).not.toHaveBeenCalled();
  });

  it('引擎未就绪时给出可读提示', async () => {
    speakMock.mockRejectedValue(new Error('TTS engine not initialized'));
    await expect(new NativeSpeechBackend().speak('测试', { rate: 1 })).rejects.toThrow(
      /文字转语音引擎不可用/,
    );
  });

  it('首次播放、二次命中缓存与连续两句续读均不会触发 Capacitor Proxy 的 then()', async () => {
    speakMock.mockResolvedValue(undefined);
    const backend = new NativeSpeechBackend();

    await backend.speak('第一句旁白。', { rate: 1 });
    await backend.speak('第二句旁白。', { rate: 1 });

    expect(thenAccessMock).not.toHaveBeenCalled();
    expect(speakMock).toHaveBeenCalledTimes(2);
    expect(speakMock.mock.calls[0][0].text).toBe('第一句旁白。');
    expect(speakMock.mock.calls[1][0].text).toBe('第二句旁白。');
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

    await flush();
    controller.abort();

    await expect(pending).resolves.toBeUndefined();
    expect(stopMock).toHaveBeenCalled();
    finish();
  });

  it('超长台词按句切分后逐段朗读，全部读完才 resolve', async () => {
    const longText = `${'第一段内容。'.repeat(400)}${'第二段内容。'.repeat(400)}`;
    speakMock.mockResolvedValue(undefined);

    await new NativeSpeechBackend().speak(longText, { rate: 1 });

    expect(speakMock.mock.calls.length).toBeGreaterThan(1);
    const spoken = speakMock.mock.calls.map((call) => call[0].text as string);
    expect(spoken.join('')).toBe(longText);
    spoken.forEach((chunk) => expect(chunk.length).toBeLessThanOrEqual(3000));
  });

  it('切段朗读中途取消后不再提交剩余分段', async () => {
    let finish: () => void = () => {};
    speakMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(undefined);

    const controller = new AbortController();
    const longText = `${'甲。'.repeat(2000)}${'乙。'.repeat(2000)}`;
    const pending = new NativeSpeechBackend().speak(longText, { rate: 1 }, controller.signal);

    await flush();
    expect(speakMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await pending;

    expect(speakMock).toHaveBeenCalledTimes(1);
    expect(stopMock).toHaveBeenCalled();
    finish();
  });

  it('cancel 会停止原生语音', async () => {
    speakMock.mockResolvedValue(undefined);
    const backend = new NativeSpeechBackend();
    await backend.speak('测试', { rate: 1 });
    backend.cancel();
    expect(stopMock).toHaveBeenCalled();
  });
});

describe('splitForNativeTts', () => {
  it('短文不切分', () => {
    expect(splitForNativeTts('天亮了。')).toEqual(['天亮了。']);
    expect(splitForNativeTts('   ')).toEqual([]);
  });

  it('在句末切分且不丢字符', () => {
    const text = `${'甲'.repeat(2500)}。${'乙'.repeat(1000)}。`;
    const chunks = splitForNativeTts(text, 3000);
    expect(chunks.length).toBe(2);
    expect(chunks[0].endsWith('。')).toBe(true);
    expect(chunks.join('')).toBe(text);
  });

  it('没有可用标点时硬切，仍不丢字符', () => {
    const text = '甲'.repeat(7000);
    const chunks = splitForNativeTts(text, 3000);
    expect(chunks.map((c) => c.length)).toEqual([3000, 3000, 1000]);
    expect(chunks.join('')).toBe(text);
  });
});
