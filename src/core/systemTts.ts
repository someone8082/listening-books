/**
 * 系统离线 TTS 适配器（Web Speech API）
 * 零 Key 兜底：不联网、不需要配置，用于阶段 2A 的最小听书闭环。
 *
 * 已知能力边界：
 * - 不支持句内毫秒级 seek（supportsPreciseSeek = false），快进 / 快退由引擎降级为切句
 * - rate 在部分内核上限为 2.0，调用方需先用 clampSystemRate 夹紧
 */

export interface SpeakOptions {
  rate: number;
  /** 指定 voice 的 voiceURI，缺省用中文默认语音 */
  voiceUri?: string | null;
  lang?: string;
}

export interface SpeechBackend {
  readonly id: string;
  readonly supportsPreciseSeek: boolean;
  isAvailable(): boolean;
  speak(text: string, options: SpeakOptions, signal?: AbortSignal): Promise<void>;
  pause(): void;
  resume(): void;
  cancel(): void;
}

interface SynthesisLike {
  speak(utterance: SpeechSynthesisUtterance): void;
  cancel(): void;
  pause(): void;
  resume(): void;
  getVoices(): SpeechSynthesisVoice[];
  paused: boolean;
  speaking: boolean;
}

function getSynthesis(): SynthesisLike | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as Window & { speechSynthesis?: SynthesisLike }).speechSynthesis;
  return candidate ?? null;
}

export function isSystemTtsSupported(): boolean {
  return (
    getSynthesis() !== null &&
    typeof SpeechSynthesisUtterance !== 'undefined' &&
    typeof window !== 'undefined'
  );
}

const CHINESE_LANG_PREFIXES = ['zh-cn', 'zh-hans', 'zh-sg', 'zh'];

function scoreVoice(voice: SpeechSynthesisVoice): number {
  const lang = voice.lang.toLowerCase().replace('_', '-');
  const index = CHINESE_LANG_PREFIXES.findIndex((prefix) => lang.startsWith(prefix));
  if (index < 0) return -1;
  // 越靠前的语言标签优先级越高；本地语音优先于云端语音（更稳定）
  return (CHINESE_LANG_PREFIXES.length - index) * 2 + (voice.localService ? 1 : 0);
}

export function pickChineseVoice(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  let best: SpeechSynthesisVoice | null = null;
  let bestScore = -1;
  for (const voice of voices) {
    const score = scoreVoice(voice);
    if (score > bestScore) {
      best = voice;
      bestScore = score;
    }
  }
  return best;
}

/** 读取可用语音；部分浏览器首次 getVoices() 返回空，需等 voiceschanged */
export async function loadVoices(timeoutMs = 600): Promise<SpeechSynthesisVoice[]> {
  const synthesis = getSynthesis();
  if (!synthesis) return [];

  const immediate = synthesis.getVoices();
  if (immediate.length > 0) return immediate;

  return new Promise<SpeechSynthesisVoice[]>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function cleanup(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      window.speechSynthesis.removeEventListener('voiceschanged', handler);
    }

    function finish(voices: SpeechSynthesisVoice[]): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(voices);
    }

    function handler(): void {
      const voices = synthesis?.getVoices() ?? [];
      if (voices.length === 0) return;
      finish(voices);
    }

    timer = setTimeout(() => finish(synthesis?.getVoices() ?? []), timeoutMs);
    window.speechSynthesis.addEventListener('voiceschanged', handler);
  });
}

export class SystemSpeechBackend implements SpeechBackend {
  readonly id = 'system_tts';
  readonly supportsPreciseSeek = false;

  private cachedVoice: SpeechSynthesisVoice | null = null;
  private voiceLoaded = false;

  isAvailable(): boolean {
    return isSystemTtsSupported();
  }

  private async resolveVoice(voiceUri?: string | null): Promise<SpeechSynthesisVoice | null> {
    if (voiceUri) {
      const voices = await loadVoices();
      return voices.find((voice) => voice.voiceURI === voiceUri) ?? null;
    }
    if (this.voiceLoaded) return this.cachedVoice;
    const voices = await loadVoices();
    this.cachedVoice = pickChineseVoice(voices);
    this.voiceLoaded = true;
    return this.cachedVoice;
  }

  async speak(text: string, options: SpeakOptions, signal?: AbortSignal): Promise<void> {
    const synthesis = getSynthesis();
    if (!synthesis) throw new Error('当前环境不支持系统语音合成');
    if (!text.trim()) return;
    if (signal?.aborted) return;

    const voice = await this.resolveVoice(options.voiceUri ?? null);
    // 语音列表加载可能耗时，加载完成后再确认一次是否已被取消，避免「暂停后突然出声」
    if (signal?.aborted) return;

    return new Promise<void>((resolve, reject) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = options.lang ?? voice?.lang ?? 'zh-CN';
      utterance.rate = options.rate;
      utterance.pitch = 1;
      utterance.volume = 1;
      if (voice) utterance.voice = voice;

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = (): void => {
        cleanup();
        synthesis.cancel();
        resolve();
      };

      utterance.onend = () => {
        cleanup();
        resolve();
      };

      utterance.onerror = (event) => {
        const errorCode = (event as SpeechSynthesisErrorEvent).error;
        cleanup();
        if (errorCode === 'canceled' || errorCode === 'interrupted') {
          resolve();
          return;
        }
        reject(new Error(`系统语音合成失败：${errorCode || 'unknown'}`));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      // Chrome 在队列残留时会出现不发声，先清空队列
      synthesis.cancel();
      synthesis.speak(utterance);
    });
  }

  pause(): void {
    getSynthesis()?.pause();
  }

  resume(): void {
    getSynthesis()?.resume();
  }

  cancel(): void {
    getSynthesis()?.cancel();
  }
}

/** 当前是否处于系统语音的暂停态 */
export function isSystemSpeechPaused(): boolean {
  return getSynthesis()?.paused ?? false;
}
