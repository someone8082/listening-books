/**
 * 系统离线 TTS 适配器（Web Speech API）
 * 零 Key 兜底：不联网、不需要配置，用于阶段 2A 的最小听书闭环。
 *
 * 已知能力边界：
 * - 不支持句内毫秒级 seek（supportsPreciseSeek = false），快进 / 快退由引擎降级为切句
 * - rate 在部分内核上限为 2.0，调用方需先用 clampSystemRate 夹紧
 */

import { isNativePlatform } from './platform';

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

// ---------------------------------------------------------------------------
// Android 原生后端（WebView 不支持 window.speechSynthesis）
// ---------------------------------------------------------------------------

interface NativeTtsPluginLike {
  speak(options: {
    text: string;
    lang?: string;
    rate?: number;
    pitch?: number;
    volume?: number;
    voice?: number;
    queueStrategy?: number;
  }): Promise<void>;
  stop(): Promise<void>;
  getSupportedVoices?: () => Promise<{ voices: NativeVoiceLike[] }>;
}

interface NativePluginHolder {
  plugin: NativeTtsPluginLike;
}

let nativePlugin: NativeTtsPluginLike | null = null;
let nativePluginLoading: Promise<NativePluginHolder | null> | null = null;

/** 原生端也最多 2.0x，与 clampSystemRate 的上限保持一致 */
const NATIVE_MAX_RATE = 2.0;

/**
 * 必须把 Capacitor 插件包在普通对象里再经 Promise 返回：
 * registerPlugin() 返回的是拦截所有属性访问的 Proxy（不排除 `then`）。
 * 若直接把 Proxy 作为 Promise 返回值，JS 会误判成 Thenable 并调用
 * `TextToSpeech.then()`，触发 Android 未实现异常且 Promise 永久挂起。
 */
function loadNativePlugin(): Promise<NativePluginHolder | null> {
  if (nativePlugin) return Promise.resolve({ plugin: nativePlugin });
  if (!nativePluginLoading) {
    nativePluginLoading = import('@capacitor-community/text-to-speech')
      .then((mod) => {
        const plugin = mod.TextToSpeech as unknown as NativeTtsPluginLike;
        nativePlugin = plugin;
        return { plugin };
      })
      .catch(() => {
        nativePluginLoading = null;
        return null;
      });
  }
  return nativePluginLoading;
}

/** 测试用：清空原生插件缓存，覆盖首次加载与二次命中两条路径 */
export function resetNativeTtsPluginForTest(): void {
  nativePlugin = null;
  nativePluginLoading = null;
}

/** Android TextToSpeech.getMaxSpeechInputLength() 通常为 4000，留出安全余量 */
export const NATIVE_TTS_MAX_CHARS = 3000;

/**
 * 按句末/逗号把超长文本切成多段。
 * 结构化剧本的一行可能远超单次朗读上限，整行提交会被原生引擎截断。
 */
export function splitForNativeTts(text: string, maxChars = NATIVE_TTS_MAX_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const candidates = ['。', '！', '？', '；', '…', '\n', '，'].map((mark) => window.lastIndexOf(mark));
    const cut = Math.max(...candidates);
    // 断点太靠前会切出过碎的小段，退化为硬切
    const at = cut > maxChars * 0.5 ? cut + 1 : maxChars;
    chunks.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

interface NativeVoiceLike {
  lang: string;
  localService: boolean;
  name: string;
}

/**
 * 系统 TTS 的原生实现（Android TextToSpeech）。
 * 能力与 Web 版一致：无句内定位、无真正 pause（暂停由上层停播 + 重新朗读实现）。
 */
export class NativeSpeechBackend implements SpeechBackend {
  readonly id = 'native_tts';
  readonly supportsPreciseSeek = false;

  private voiceIndex: number | null = null;
  private voiceProbed = false;
  private chineseVoiceKnown = false;

  isAvailable(): boolean {
    // 平台可用不代表引擎/中文语音包就绪，那一层在 speak 时探测并给出可读提示
    return isNativePlatform();
  }

  /** 选择本地中文声线；返回 null 表示列表里没有中文语音 */
  private async resolveVoice(plugin: NativeTtsPluginLike): Promise<number | null> {
    if (this.voiceProbed) return this.voiceIndex;
    this.voiceProbed = true;
    try {
      const result = await plugin.getSupportedVoices?.();
      const voices = result?.voices ?? [];
      if (voices.length === 0) return null;
      const localChinese = voices.findIndex(
        (voice) => /^zh([-_]|$)/i.test(voice.lang) && voice.localService,
      );
      const anyChinese = voices.findIndex((voice) => /^zh([-_]|$)/i.test(voice.lang));
      const index = localChinese >= 0 ? localChinese : anyChinese;
      this.voiceIndex = index >= 0 ? index : null;
      this.chineseVoiceKnown = voices.length > 0;
    } catch {
      // 旧版插件没有该方法：跳过探测，交给 speak 的 lang 参数
      this.voiceIndex = null;
    }
    return this.voiceIndex;
  }

  private assertChineseAvailable(): void {
    if (this.chineseVoiceKnown && this.voiceIndex === null) {
      throw new Error(
        '系统缺少中文语音包：请到「设置 → 文字转语音」安装中文语音数据，或改用 MiMo 音色',
      );
    }
  }

  private toReadableError(error: unknown): Error {
    const raw = error instanceof Error ? error.message : String(error);
    if (/not (installed|initialized)|no engine|missing engine|init failed/i.test(raw)) {
      return new Error(
        '系统文字转语音引擎不可用：请安装或启用系统 TTS（如 Google 文字转语音），或改用 MiMo 音色',
      );
    }
    if (/language|voice/i.test(raw) && !this.chineseVoiceKnown) {
      return new Error('系统缺少中文语音数据，请在系统设置中为文字转语音安装中文语音包');
    }
    return new Error(`系统语音合成失败：${raw}`);
  }

  private speakChunk(
    plugin: NativeTtsPluginLike,
    text: string,
    rate: number,
    options: SpeakOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      function onAbort(): void {
        if (settled) return;
        settled = true;
        cleanup();
        void plugin.stop().catch(() => {});
        resolve();
      }

      signal?.addEventListener('abort', onAbort, { once: true });

      plugin
        .speak({
          text,
          lang: options.lang ?? (this.voiceIndex === null ? 'zh-CN' : undefined),
          rate,
          pitch: 1,
          volume: 1,
          voice: this.voiceIndex ?? undefined,
          // 0 = Flush：清空上一句，避免切句时旧语音还在队列里
          queueStrategy: 0,
        })
        .then(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        })
        .catch((error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error instanceof Error ? error : new Error('系统语音合成失败'));
        });
    });
  }

  async speak(text: string, options: SpeakOptions, signal?: AbortSignal): Promise<void> {
    if (!text.trim()) return;
    if (signal?.aborted) return;

    const loaded = await loadNativePlugin();
    if (!loaded) throw new Error('系统语音引擎不可用，请确认已正确安装应用');
    const { plugin } = loaded;
    if (signal?.aborted) return;

    await this.resolveVoice(plugin);
    this.assertChineseAvailable();

    const rate = Math.min(NATIVE_MAX_RATE, Math.max(0.1, options.rate));
    const chunks = splitForNativeTts(text);

    for (const chunk of chunks) {
      if (signal?.aborted) return;
      try {
        await this.speakChunk(plugin, chunk, rate, options, signal);
      } catch (error) {
        throw this.toReadableError(error);
      }
    }
  }

  /** 原生 TTS 不支持暂停/恢复：保持接口一致，暂停由播放层取消 + 重读实现 */
  pause(): void {}

  resume(): void {}

  cancel(): void {
    if (!nativePlugin) return;
    void nativePlugin.stop().catch(() => {});
  }
}

/** 按运行环境选择系统语音后端：Android 走原生 TextToSpeech，Web 走 Web Speech API */
export function createSystemSpeechBackend(): SpeechBackend {
  return isNativePlatform() ? new NativeSpeechBackend() : new SystemSpeechBackend();
}
