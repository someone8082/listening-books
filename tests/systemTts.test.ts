import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SystemSpeechBackend,
  isSystemTtsSupported,
  loadVoices,
  pickChineseVoice,
} from '../src/core/systemTts';

interface SynthMock {
  paused: boolean;
  speaking: boolean;
  speakCalls: number;
  listeners: number;
  emit: (() => void) | null;
  getVoices: () => SpeechSynthesisVoice[];
  speak: (utterance: unknown) => void;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

class FakeUtterance {
  text: string;
  lang = 'zh-CN';
  rate = 1;
  pitch = 1;
  volume = 1;
  voice: SpeechSynthesisVoice | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

function makeVoice(overrides: Partial<SpeechSynthesisVoice>): SpeechSynthesisVoice {
  return {
    voiceURI: 'voice',
    name: 'voice',
    lang: 'zh-CN',
    localService: true,
    default: false,
    ...overrides,
  } as SpeechSynthesisVoice;
}

function installSynthesis(voices: SpeechSynthesisVoice[]): SynthMock {
  const synth: SynthMock = {
    paused: false,
    speaking: false,
    speakCalls: 0,
    listeners: 0,
    emit: null,
    getVoices: () => voices,
    speak: () => {
      synth.speakCalls += 1;
    },
    cancel: () => {},
    pause: () => {},
    resume: () => {},
    addEventListener: (_type, listener) => {
      synth.listeners += 1;
      synth.emit = listener;
    },
    removeEventListener: () => {
      synth.listeners = Math.max(0, synth.listeners - 1);
      synth.emit = null;
    },
  };

  Object.defineProperty(globalThis, 'window', {
    value: { speechSynthesis: synth },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
    value: FakeUtterance,
    configurable: true,
    writable: true,
  });

  return synth;
}

beforeEach(() => {
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'SpeechSynthesisUtterance');
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'SpeechSynthesisUtterance');
});

describe('pickChineseVoice', () => {
  it('优先本地简体中文语音', () => {
    const voices = [
      makeVoice({ voiceURI: 'en', lang: 'en-US', localService: true }),
      makeVoice({ voiceURI: 'zh-remote', lang: 'zh', localService: false }),
      makeVoice({ voiceURI: 'zh-cn', lang: 'zh-CN', localService: true }),
    ];
    expect(pickChineseVoice(voices)?.voiceURI).toBe('zh-cn');
  });

  it('中文语音存在时不会选英文', () => {
    const voices = [
      makeVoice({ voiceURI: 'en', lang: 'en-GB', localService: true }),
      makeVoice({ voiceURI: 'zh-tw', lang: 'zh-TW', localService: true }),
    ];
    expect(pickChineseVoice(voices)?.voiceURI).toBe('zh-tw');
  });

  it('没有中文语音时返回 null', () => {
    expect(pickChineseVoice([makeVoice({ voiceURI: 'en', lang: 'en-US' })])).toBeNull();
    expect(pickChineseVoice([])).toBeNull();
  });
});

describe('isSystemTtsSupported', () => {
  it('缺少 window 或构造器时返回 false', () => {
    expect(isSystemTtsSupported()).toBe(false);

    installSynthesis([]);
    expect(isSystemTtsSupported()).toBe(true);
  });
});

describe('loadVoices', () => {
  it('getVoices 立即返回时直接使用，不注册监听', async () => {
    const synth = installSynthesis([makeVoice({ voiceURI: 'zh-cn' })]);
    const voices = await loadVoices();
    expect(voices).toHaveLength(1);
    expect(synth.listeners).toBe(0);
  });

  it('超时后返回空列表，并移除 voiceschanged 监听（不留悬挂监听器）', async () => {
    vi.useFakeTimers();
    const synth = installSynthesis([]);

    const pending = loadVoices(600);
    expect(synth.listeners).toBe(1);

    await vi.advanceTimersByTimeAsync(700);
    const voices = await pending;

    expect(voices).toEqual([]);
    expect(synth.listeners).toBe(0);
    expect(synth.emit).toBeNull();
  });

  it('voiceschanged 触发时提前返回并清理监听', async () => {
    const synth = installSynthesis([]);
    const pending = loadVoices(600);

    synth.getVoices = () => [makeVoice({ voiceURI: 'zh-cn' })];
    synth.emit?.();

    const voices = await pending;
    expect(voices.map((v) => v.voiceURI)).toEqual(['zh-cn']);
    expect(synth.listeners).toBe(0);
  });
});

describe('SystemSpeechBackend.speak', () => {
  it('语音加载期间被取消时不会真正出声', async () => {
    vi.useFakeTimers();
    const synth = installSynthesis([]);
    const backend = new SystemSpeechBackend();
    const controller = new AbortController();

    const pending = backend.speak('你好', { rate: 1 }, controller.signal);
    controller.abort();

    await vi.advanceTimersByTimeAsync(700);
    await pending;

    expect(synth.speakCalls).toBe(0);
  });

  it('正常朗读会调用 speechSynthesis.speak 并绑定中文语音', async () => {
    const synth = installSynthesis([makeVoice({ voiceURI: 'zh-cn', lang: 'zh-CN' })]);
    synth.speak = (utterance) => {
      synth.speakCalls += 1;
      (utterance as FakeUtterance).onend?.();
    };
    const backend = new SystemSpeechBackend();

    await expect(backend.speak('夜色渐深。', { rate: 1.25 })).resolves.toBeUndefined();
    expect(synth.speakCalls).toBe(1);
  });

  it('空文本不会触发合成', async () => {
    const synth = installSynthesis([makeVoice({ voiceURI: 'zh-cn' })]);
    const backend = new SystemSpeechBackend();

    await backend.speak('   ', { rate: 1 });
    expect(synth.speakCalls).toBe(0);
  });
});
