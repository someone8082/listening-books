/**
 * TTS 调度层骨架：按引擎路由，统一串行发声入口。
 *
 * 阶段 2A 只接通「系统离线 TTS」；MiMo 克隆 / 预设 / 自定义 TTS 的
 * 协议实现留在阶段 2B 与 3，未配置时抛出可读错误并由调用方平滑降级。
 */

import type { TtsEngine } from '../types/models';
import { isCustomTtsReady } from './customTts';
import { clampSystemRate } from './playerEngine';
import { loadSettings } from '../storage/settings';
import {
  createSystemSpeechBackend,
  type SpeechBackend,
  type SpeakOptions,
} from './systemTts';
import { isNativePlatform } from './platform';

export type UnavailableReason =
  | 'mimo_not_configured'
  | 'custom_not_configured'
  | 'system_tts_unsupported';

export class TtsUnavailableError extends Error {
  readonly reason: UnavailableReason;

  constructor(reason: UnavailableReason, message: string) {
    super(message);
    this.name = 'TtsUnavailableError';
    this.reason = reason;
  }
}

export interface EngineDescriptor {
  engine: TtsEngine;
  label: string;
  available: boolean;
  reason?: string;
}

export interface SpeakRequest extends SpeakOptions {
  text: string;
  engine: TtsEngine;
  /** 阶段 2B 使用：绑定的克隆音色 */
  clonedVoiceId?: string;
  /** 阶段 2B 使用：MiMo 预设音色名 */
  presetVoice?: string;
}

export interface SpeakOutcome {
  engine: TtsEngine;
  /** 实际生效的倍速（系统 TTS 可能被夹紧） */
  effectiveRate: number;
  /** 是否发生过降级（例如请求 MiMo 但回落到系统 TTS） */
  degraded: boolean;
}

const ENGINE_LABELS: Record<TtsEngine, string> = {
  mimo_clone: '小米 MiMo 克隆音色',
  mimo_design: '小米 MiMo 文字捏声',
  mimo_preset: '小米 MiMo 预设音色',
  custom_tts: '自定义 TTS',
  system_tts: '系统离线音色',
};

const MIMO_NOT_READY = '尚未配置小米 MiMo API Key，当前使用系统离线音色';
const CUSTOM_NOT_READY = '尚未启用自定义 TTS，当前使用系统离线音色';

export class TtsManager {
  private readonly backend: SpeechBackend;

  constructor(backend: SpeechBackend = createSystemSpeechBackend()) {
    this.backend = backend;
  }

  /** 当前后端是否支持秒级定位（决定播放器是否降级快进 / 快退） */
  get supportsPreciseSeek(): boolean {
    return this.backend.supportsPreciseSeek;
  }

  get backendId(): string {
    return this.backend.id;
  }

  isAvailable(engine: TtsEngine): boolean {
    if (engine === 'system_tts') return this.backend.isAvailable();
    if (engine === 'custom_tts') return isCustomTtsReady(loadSettings().customTts);
    return false;
  }

  listEngines(): EngineDescriptor[] {
    const systemAvailable = this.backend.isAvailable();
    const settings = loadSettings();
    const mimoReady = Boolean(settings.mimo.apiKey.trim());
    const customReady = isCustomTtsReady(settings.customTts);
    return [
      { engine: 'system_tts', label: ENGINE_LABELS.system_tts, available: systemAvailable },
      { engine: 'mimo_clone', label: ENGINE_LABELS.mimo_clone, available: mimoReady, ...(mimoReady ? {} : { reason: MIMO_NOT_READY }) },
      { engine: 'mimo_design', label: ENGINE_LABELS.mimo_design, available: mimoReady, ...(mimoReady ? {} : { reason: MIMO_NOT_READY }) },
      { engine: 'mimo_preset', label: ENGINE_LABELS.mimo_preset, available: mimoReady, ...(mimoReady ? {} : { reason: MIMO_NOT_READY }) },
      { engine: 'custom_tts', label: ENGINE_LABELS.custom_tts, available: customReady, ...(customReady ? {} : { reason: CUSTOM_NOT_READY }) },
    ];
  }

  /** 把期望引擎降级到当前可用引擎（阶段 2A 恒为 system_tts） */
  resolveEngine(desired: TtsEngine = 'system_tts'): { engine: TtsEngine; degraded: boolean } {
    if (this.isAvailable(desired)) return { engine: desired, degraded: false };
    return { engine: 'system_tts', degraded: desired !== 'system_tts' };
  }

  async speak(request: SpeakRequest, signal?: AbortSignal): Promise<SpeakOutcome> {
    const { engine, degraded } = this.resolveEngine(request.engine);

    if (engine !== 'system_tts') {
      throw new TtsUnavailableError(
        'mimo_not_configured',
        '该引擎尚未接通，请先使用系统离线音色',
      );
    }

    if (!this.backend.isAvailable()) {
      throw new TtsUnavailableError(
        'system_tts_unsupported',
        isNativePlatform()
          ? '本机没有可用的系统语音引擎，请在系统设置中安装或启用文字转语音（如 Google 文字转语音），或配置 MiMo 音色'
          : '当前浏览器不支持系统语音合成，请使用 Chrome / Edge，或安装 Android 版应用',
      );
    }

    const effectiveRate = clampSystemRate(request.rate);
    await this.backend.speak(
      request.text,
      {
        rate: effectiveRate,
        voiceUri: request.voiceUri ?? null,
        lang: request.lang ?? 'zh-CN',
      },
      signal,
    );

    return { engine, effectiveRate, degraded };
  }

  pause(): void {
    this.backend.pause();
  }

  resume(): void {
    this.backend.resume();
  }

  cancel(): void {
    this.backend.cancel();
  }
}

export const ttsManager = new TtsManager();
