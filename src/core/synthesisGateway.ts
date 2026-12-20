/**
 * V2.0 统一合成入口。
 * 播放、试听、预取和导出都通过这里解析在线引擎，避免各页面直接调用具体协议客户端。
 * 原生后台缓存仍使用 buildSegmentMimoRequest 构造同源协议载荷。
 */

import type { AppSettings, ClonedVoice, MimoSettings, TtsEngine } from '../types/models';
import { synthesizeCustomTts, type CustomTtsResult, type CustomTtsRequest } from './customTts';
import {
  mimoTtsClient,
  type MimoAudioResult,
  type MimoMode,
  type MimoRequestDiagnostics,
  type MimoSynthesisRequest,
} from './mimoTts';
import { loadSettings } from '../storage/settings';

export interface SynthesisVoicePlan {
  engine: TtsEngine;
  clonedVoice?: ClonedVoice;
  presetVoice?: string;
  designPrompt?: string;
  roleStyle?: string;
  directingHint?: string;
  sceneMode?: 'pure' | 'narration' | 'dialogue' | 'tension' | 'custom';
}

export interface GatewaySynthesisOptions {
  priority?: 'realtime' | 'batch' | 'preview' | 'prefetch';
  settings?: AppSettings | MimoSettings;
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void;
  signal?: AbortSignal;
  styleTag?: string;
  inlineTag?: string;
  deps?: GatewaySynthesisDependencies;
}

export interface GatewaySynthesisDependencies {
  synthesizeMimo?: (request: MimoSynthesisRequest, settings: MimoSettings) => Promise<MimoAudioResult>;
  synthesizeCustom?: (
    request: CustomTtsRequest,
    settings: AppSettings['customTts'],
  ) => Promise<CustomTtsResult>;
}

export interface GatewaySynthesisResult {
  bytes: Uint8Array;
  mimeType: 'audio/mpeg' | 'audio/wav';
  model?: string;
  diagnostics?: MimoRequestDiagnostics;
}

function modeForEngine(engine: TtsEngine): MimoMode | null {
  if (engine === 'mimo_clone') return 'mimo_clone';
  if (engine === 'mimo_design') return 'mimo_design';
  if (engine === 'mimo_preset') return 'mimo_preset';
  return null;
}

export function gatewayMimoRequest(plan: SynthesisVoicePlan, text: string, options: GatewaySynthesisOptions): MimoSynthesisRequest {
  const mode = modeForEngine(plan.engine);
  if (!mode) throw new Error('当前音色不支持在线合成');
  return {
    mode,
    text,
    styleTag: options.styleTag,
    inlineTag: options.inlineTag,
    roleStyle: plan.roleStyle,
    directingHint: plan.directingHint,
    clonedVoice: plan.clonedVoice,
    presetVoice: plan.presetVoice,
    designPrompt: plan.designPrompt,
    sceneMode: plan.sceneMode,
    priority: options.priority ?? 'realtime',
    onRateLimitCooldown: options.onRateLimitCooldown,
    signal: options.signal,
  };
}

/** 统一执行一段文本的实际合成。缓存、去重和写入由调用方按场景处理。 */
export async function synthesizeThroughGateway(
  plan: SynthesisVoicePlan,
  text: string,
  options: GatewaySynthesisOptions = {},
): Promise<GatewaySynthesisResult> {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const appSettings = options.settings && 'mimo' in options.settings ? options.settings : undefined;
  const mimoSettings = appSettings?.mimo ?? (options.settings && 'apiKey' in options.settings ? options.settings : undefined);
  if (plan.engine === 'custom_tts') {
    if (!appSettings) throw new Error('自定义 TTS 缺少应用设置');
    const customSynthesizer = options.deps?.synthesizeCustom ?? synthesizeCustomTts;
    const result = await customSynthesizer(
      { text, voice: appSettings.customTts.voice.trim(), signal },
      appSettings.customTts,
    );
    return { bytes: result.bytes, mimeType: result.mimeType };
  }

  const request = gatewayMimoRequest(plan, text, { ...options, signal });
  const mimoSynthesizer = options.deps?.synthesizeMimo ?? mimoTtsClient.synthesize.bind(mimoTtsClient);
  const result = await mimoSynthesizer(
    request,
    mimoSettings ?? loadSettings().mimo,
  );
  return {
    bytes: result.bytes,
    mimeType: result.mimeType,
    model: result.model,
    diagnostics: result.diagnostics,
  };
}

export function engineModeForGateway(engine: TtsEngine): MimoMode | null {
  return modeForEngine(engine);
}
