/**
 * 小米 MiMo TTS v2.5 三模型协议实现（纯 TypeScript，可独立单测）
 *
 * 规格依据：设计规格书 v1.1 §3.1 / §3.3.2 / §5.1
 * - 三模型：mimo-v2.5-tts-voiceclone / mimo-v2.5-tts-voicedesign / mimo-v2.5-tts
 * - 鉴权：默认 api-key 请求头（兼容标准与 Token Plan），支持切换 Bearer
 * - Base URL 归一化：防止用户粘贴含 /chat/completions 地址导致双重拼接 404
 * - user 指令绝不留空，全空时兜底「自然、清晰地朗读」
 * - 30 RPM 串行节流（默认 2000ms）+ HTTP 429 显式捕获与冷却重试
 * - Base64 音频按魔数识别转 Blob（播放走 Blob URL，严禁 data: URI）
 */

import type { AudioMimeType, ClonedVoice, MimoSettings } from '../types/models';
import {
  defaultHttpTransport,
  getHeader,
  httpRequest,
  joinEndpoint,
  parseRetryAfterSec,
  type HttpTransport,
} from './httpClient';
import { base64ToBytes, createAudioBlob, detectSupportedAudioMime } from './voiceRecorder';

export const DEFAULT_GLOBAL_STYLE = '自然、清晰地朗读';

export const MIMO_BASE_URL_PRESETS = [
  { label: '官方平台', url: 'https://api.xiaomimimo.com/v1' },
  { label: 'Token Plan (国内)', url: 'https://token-plan-cn.xiaomimimo.com/v1' },
] as const;

export interface MimoPresetVoiceOption {
  id: string;
  label: string;
  desc: string;
  lang: 'zh' | 'en';
}

/** 实测对齐的小米 MiMo 预置音色（中文 4 音色 + 默认 + 英文 4 音色） */
export const MIMO_PRESET_VOICES: readonly MimoPresetVoiceOption[] = [
  { id: 'mimo_default', label: '默认音色 (mimo_default)', desc: '通用默认', lang: 'zh' },
  { id: '冰糖', label: '冰糖', desc: '少女女声', lang: 'zh' },
  { id: '茉莉', label: '茉莉', desc: '成熟女声', lang: 'zh' },
  { id: '苏打', label: '苏打', desc: '青年男声', lang: 'zh' },
  { id: '白桦', label: '白桦', desc: '沉稳老年男声', lang: 'zh' },
  { id: 'Mia', label: 'Mia', desc: 'English Female', lang: 'en' },
  { id: 'Chloe', label: 'Chloe', desc: 'English Female', lang: 'en' },
  { id: 'Milo', label: 'Milo', desc: 'English Male', lang: 'en' },
  { id: 'Dean', label: 'Dean', desc: 'English Male', lang: 'en' },
];

export type MimoMode = 'mimo_clone' | 'mimo_design' | 'mimo_preset';

export interface MimoSynthesisRequest {
  mode: MimoMode;
  text: string;
  /** 可选段首情绪/动作标签，如 '(温柔)' 或 '[轻叹]' */
  styleTag?: string;
  /** 角色专属声音/风格设定 */
  roleStyle?: string;
  /** 单句配音指导语 */
  directingHint?: string;
  /** mimo_design 专用：1-4 句白描声音本身 */
  designPrompt?: string;
  /** mimo_clone 专用：克隆参考音色 */
  clonedVoice?: Pick<ClonedVoice, 'mimeType' | 'base64Data' | 'defaultStyle'>;
  /** mimo_preset 专用：预置音色名 */
  presetVoice?: string;
  /** 实时试听 vs 批量导出（决定 429 冷却策略） */
  priority?: 'realtime' | 'batch';
  signal?: AbortSignal;
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void;
}

export interface MimoAudioResult {
  bytes: Uint8Array;
  mimeType: AudioMimeType;
  blob: Blob;
  model: string;
}

export interface MimoPayload {
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  audio: {
    format: 'mp3' | 'wav';
    voice?: string;
  };
}

export class MimoApiError extends Error {
  readonly status: number;
  readonly retryAfterSec: number | null;

  constructor(message: string, status: number, retryAfterSec: number | null = null) {
    super(message);
    this.name = 'MimoApiError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export class MimoRateLimitError extends MimoApiError {
  constructor(waitSec: number, message?: string) {
    super(
      message ?? `触发小米 MiMo 限流（429），建议等待约 ${waitSec} 秒后重试`,
      429,
      waitSec,
    );
    this.name = 'MimoRateLimitError';
  }
}

// ---------------------------------------------------------------------------
// TTS 朗读前文本清洗（不改原文显示，仅清洗送去合成的文本）
// ---------------------------------------------------------------------------

/** 清洗网文噪音符号，避免 TTS 念出颜文字、伪图片后缀与残尾破折号；【】仅剥去括号保留正文 */
export function cleanTextForTts(raw: string): string {
  return raw
    .replace(/[【】]/g, '')
    .replace(/(?:T\^T|ToT|QAQ|QwQ|=_=|>_<|Orz)/gi, '')
    .replace(/\b[\w-]+\.(?:jpg|jpeg|png|gif|webp)\b/gi, '')
    .replace(/\.(?:jpg|jpeg|png|gif|webp)\b/gi, '')
    .replace(/——+\s*$/g, '')
    .replace(/\s*·\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 拼装 MiMo user role 指令，严格保证非空（空 user 会导致克隆退化为平淡念稿） */
export function composeUserContent(parts: {
  designPrompt?: string;
  roleStyle?: string;
  directingHint?: string;
  globalStyle?: string;
}): string {
  const ordered = [
    parts.designPrompt?.trim(),
    parts.roleStyle?.trim(),
    parts.directingHint?.trim(),
    parts.globalStyle?.trim(),
  ].filter((item): item is string => Boolean(item));

  if (ordered.length === 0) return DEFAULT_GLOBAL_STYLE;
  // 去重相邻相同描述
  const deduped: string[] = [];
  for (const item of ordered) {
    if (!deduped.includes(item)) deduped.push(item);
  }
  return deduped.join('。').replace(/。{2,}/g, '。');
}

/** 拼装 assistant role 待朗读正文，支持保留段首情绪/动作标签 */
export function composeAssistantContent(rawText: string, styleTag?: string): string {
  const cleaned = cleanTextForTts(rawText);
  const tag = styleTag?.trim();
  if (!cleaned) return '';
  if (!tag) return cleaned;
  if (cleaned.startsWith(tag)) return cleaned;
  return `${tag}${cleaned}`;
}

/** 构造认证请求头 */
export function buildMimoHeaders(settings: Pick<MimoSettings, 'apiKey' | 'authHeader'>): Record<string, string> {
  const apiKey = settings.apiKey.trim();
  if (!apiKey) {
    throw new Error('请先在设置中填写小米 MiMo API Key');
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (settings.authHeader === 'bearer') {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    headers['api-key'] = apiKey;
  }
  return headers;
}

/** 构造 MiMo 三模型请求体 */
export function buildMimoPayload(
  request: MimoSynthesisRequest,
  settings: MimoSettings,
): MimoPayload {
  const assistantContent = composeAssistantContent(request.text, request.styleTag);
  if (!assistantContent) {
    throw new Error('待合成文本清洗后为空，跳过合成');
  }

  const format = settings.outputFormat === 'wav' ? 'wav' : 'mp3';

  if (request.mode === 'mimo_clone') {
    const voice = request.clonedVoice;
    if (!voice || !voice.base64Data) {
      throw new Error('音色克隆模式需要选择一个有效的克隆音色');
    }
    if (voice.mimeType !== 'audio/wav' && voice.mimeType !== 'audio/mpeg') {
      throw new Error('小米 MiMo 音色克隆仅支持 MP3 或 WAV 参考音频');
    }
    const userContent = composeUserContent({
      roleStyle: request.roleStyle || voice.defaultStyle,
      directingHint: request.directingHint,
      globalStyle: settings.globalStyle,
    });
    return {
      model: settings.cloneModel.trim() || 'mimo-v2.5-tts-voiceclone',
      messages: [
        { role: 'user', content: userContent },
        { role: 'assistant', content: assistantContent },
      ],
      audio: {
        format,
        voice: `data:${voice.mimeType};base64,${voice.base64Data}`,
      },
    };
  }

  if (request.mode === 'mimo_design') {
    const designPrompt = request.designPrompt?.trim();
    if (!designPrompt) {
      throw new Error('文字捏声（voicedesign）需要填写 1–4 句声音描述');
    }
    const userContent = composeUserContent({
      designPrompt,
      roleStyle: request.roleStyle,
      directingHint: request.directingHint,
      globalStyle: settings.globalStyle,
    });
    // 关键规范：voicedesign 模式 audio 对象内严禁传 voice 字段
    return {
      model: settings.designModel.trim() || 'mimo-v2.5-tts-voicedesign',
      messages: [
        { role: 'user', content: userContent },
        { role: 'assistant', content: assistantContent },
      ],
      audio: { format },
    };
  }

  // mimo_preset
  const userContent = composeUserContent({
    roleStyle: request.roleStyle,
    directingHint: request.directingHint,
    globalStyle: settings.globalStyle,
  });
  return {
    model: settings.presetModel.trim() || 'mimo-v2.5-tts',
    messages: [
      { role: 'user', content: userContent },
      { role: 'assistant', content: assistantContent },
    ],
    audio: {
      format,
      voice: request.presetVoice?.trim() || settings.defaultPresetVoice.trim() || 'mimo_default',
    },
  };
}

/** 解析 MiMo 响应中的 Base64 音频，按魔数识别真实格式并生成 Blob */
export function decodeMimoAudioResponse(
  responseJson: unknown,
  fallbackFormat: 'mp3' | 'wav' = 'mp3',
  model = '',
): MimoAudioResult {
  const root = responseJson as {
    choices?: Array<{
      message?: {
        audio?: { data?: string };
      };
    }>;
  };
  const b64 = root?.choices?.[0]?.message?.audio?.data;
  if (typeof b64 !== 'string' || !b64.trim()) {
    throw new Error('MiMo 返回中缺少音频数据（choices[0].message.audio.data）');
  }

  const bytes = base64ToBytes(b64);
  if (bytes.byteLength === 0) {
    throw new Error('MiMo 返回的音频数据为空');
  }

  const detected = detectSupportedAudioMime(bytes);
  const mimeType: AudioMimeType =
    detected ?? (fallbackFormat === 'wav' ? 'audio/wav' : 'audio/mpeg');

  return {
    bytes,
    mimeType,
    blob: createAudioBlob(bytes, mimeType),
    model,
  };
}

// ---------------------------------------------------------------------------
// 串行节流 + 429 冷却客户端
// ---------------------------------------------------------------------------

export interface MimoClientDeps {
  transport?: HttpTransport;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new DOMException('操作已取消', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('操作已取消', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractErrorDetail(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
    if (typeof parsed.error === 'object' && parsed.error?.message) return parsed.error.message;
    if (parsed.message) return parsed.message;
  } catch {
    // 非 JSON 错误体直接截断返回
  }
  return rawText.slice(0, 180).trim();
}

function formatHttpError(status: number, rawText: string): string {
  const detail = extractErrorDetail(rawText);
  if (status === 401 || status === 403) {
    return `MiMo 鉴权失败（${status}），请检查 API Key 或切换 api-key / Bearer 认证头${detail ? `：${detail}` : ''}`;
  }
  if (status === 404) {
    return `MiMo 接口地址不存在（404），请检查 Base URL 配置${detail ? `：${detail}` : ''}`;
  }
  if (status === 400) {
    return `MiMo 请求参数不被接受（400）${detail ? `：${detail}` : ''}`;
  }
  return `MiMo 合成失败（HTTP ${status}）${detail ? `：${detail}` : ''}`;
}

export class MimoTtsClient {
  private readonly transport: HttpTransport;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private lastCallEndedAt = 0;
  private cooldownUntilMs = 0;
  private serialChain: Promise<void> = Promise.resolve();

  constructor(deps: MimoClientDeps = {}) {
    this.transport = deps.transport ?? defaultHttpTransport;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? abortableSleep;
  }

  /** 返回当前 429 冷却剩余秒数（0 表示未在冷却中） */
  getCooldownRemainingSec(): number {
    const remainingMs = this.cooldownUntilMs - this.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  /** 更换 API Key 或用户手动重置时清除冷却窗口 */
  resetCooldown(): void {
    this.cooldownUntilMs = 0;
  }

  /** 严格串行调度（并发度 = 1），并强制遵守 429 冷却期与 minIntervalMs 节流 */
  synthesize(request: MimoSynthesisRequest, settings: MimoSettings): Promise<MimoAudioResult> {
    const run = async (): Promise<MimoAudioResult> => {
      if (request.signal?.aborted) {
        throw new DOMException('操作已取消', 'AbortError');
      }

      const cooldownRemain = this.getCooldownRemainingSec();
      if (cooldownRemain > 0) {
        if (request.priority === 'batch') {
          request.onRateLimitCooldown?.(cooldownRemain, 0);
          await this.sleep(cooldownRemain * 1000, request.signal);
          this.cooldownUntilMs = 0;
        } else {
          throw new MimoRateLimitError(
            cooldownRemain,
            `小米 MiMo 仍在限流冷却中（剩余 ${cooldownRemain} 秒），请稍后重试或改用系统离线音色`,
          );
        }
      }

      const minInterval = Math.max(0, settings.minIntervalMs ?? 2000);
      if (this.lastCallEndedAt > 0 && minInterval > 0) {
        const elapsed = this.now() - this.lastCallEndedAt;
        if (elapsed < minInterval) {
          await this.sleep(minInterval - elapsed, request.signal);
        }
      }

      try {
        return await this.executeWithRetries(request, settings);
      } finally {
        this.lastCallEndedAt = this.now();
      }
    };

    const resultPromise = this.serialChain.then(run, run);
    this.serialChain = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  private async executeWithRetries(
    request: MimoSynthesisRequest,
    settings: MimoSettings,
  ): Promise<MimoAudioResult> {
    const url = joinEndpoint(settings.baseUrl, '/chat/completions');
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('小米 MiMo Base URL 无效，请填写以 https:// 开头的地址');
    }

    const headers = buildMimoHeaders(settings);
    const payload = buildMimoPayload(request, settings);
    const body = JSON.stringify(payload);
    const isBatch = request.priority === 'batch';
    const maxRateLimitRetries = isBatch ? 6 : 0;
    const maxTransientRetries = 3;

    let rateLimitAttempts = 0;
    let transientAttempts = 0;

    while (true) {
      if (request.signal?.aborted) {
        throw new DOMException('操作已取消', 'AbortError');
      }

      let response;
      try {
        response = await httpRequest(
          { url, method: 'POST', headers, body, signal: request.signal },
          this.transport,
        );
      } catch (error) {
        if (request.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        if (transientAttempts < maxTransientRetries) {
          transientAttempts += 1;
          await this.sleep(2000 * 2 ** (transientAttempts - 1), request.signal);
          continue;
        }
        throw new Error(
          `连接小米 MiMo 失败：${error instanceof Error ? error.message : '网络异常'}`,
        );
      }

      if (response.status === 200) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.text);
        } catch {
          throw new Error('MiMo 返回了非 JSON 响应体，请检查接口地址是否正确');
        }
        return decodeMimoAudioResponse(parsed, payload.audio.format, payload.model);
      }

      // 显式捕获 HTTP 429 限流（fetch 不会自动 throw），并记录全局冷却截止时间
      if (response.status === 429) {
        const retryAfter = parseRetryAfterSec(getHeader(response.headers, 'retry-after'), this.now());
        const waitSec = Math.max(
          5,
          retryAfter ?? (settings.rateLimitCooldownSec || 90),
        );
        this.cooldownUntilMs = this.now() + waitSec * 1000;

        if (rateLimitAttempts < maxRateLimitRetries) {
          rateLimitAttempts += 1;
          request.onRateLimitCooldown?.(waitSec, rateLimitAttempts);
          await this.sleep(waitSec * 1000, request.signal);
          this.cooldownUntilMs = 0;
          continue;
        }
        throw new MimoRateLimitError(waitSec);
      }

      // 5xx 服务端瞬时错误：2s -> 4s -> 8s 指数退避
      if (response.status >= 500 && transientAttempts < maxTransientRetries) {
        transientAttempts += 1;
        await this.sleep(2000 * 2 ** (transientAttempts - 1), request.signal);
        continue;
      }

      throw new MimoApiError(formatHttpError(response.status, response.text), response.status);
    }
  }
}

export const mimoTtsClient = new MimoTtsClient();
