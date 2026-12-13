/**
 * 小米 MiMo TTS v2.5 三模型协议实现（纯 TypeScript，可独立单测）
 *
 * 规格依据：设计规格书 v1.1 §3.1 / §3.3.2 / §5.1
 * - 三模型：mimo-v2.5-tts-voiceclone / mimo-v2.5-tts-voicedesign / mimo-v2.5-tts
 * - 鉴权：默认 api-key 请求头（兼容标准与 Token Plan），支持切换 Bearer
 * - Base URL 归一化：防止用户粘贴含 /chat/completions 地址导致双重拼接 404
 * - 克隆默认「纯原声」：不注入 user 指令，先验证参考音频本身的相似度
 * - 全局风格默认空，不再强塞「自然、清晰地朗读」诱发播音腔
 * - 30 RPM 串行节流（默认 2000ms）+ HTTP 429 显式捕获与冷却重试
 * - Base64 音频按魔数识别转 Blob（播放走 Blob URL，严禁 data: URI）
 */

import type {
  AudioMimeType,
  CloneSceneMode,
  ClonedVoice,
  MimoSettings,
} from '../types/models';
import {
  defaultHttpTransport,
  getHeader,
  httpRequest,
  isTimeoutError,
  joinEndpoint,
  parseRetryAfterSec,
  type HttpTransport,
} from './httpClient';
import { base64ToBytes, createAudioBlob, detectSupportedAudioMime } from './voiceRecorder';

/** 全局风格默认留空：泛泛的「自然、清晰地朗读」容易诱发播音腔，交给用户按需填写 */
export const DEFAULT_GLOBAL_STYLE = '';

/** 仅在被合成模式强制要求 user 消息时使用的最小兜底（克隆纯原声模式不用） */
export const FALLBACK_USER_CONTENT = '自然、清晰地朗读';

/** 实时听书 429 阶梯冷却（秒）：依次 15 → 30 → 60；批量导出仍用 rateLimitCooldownSec */
export const REALTIME_COOLDOWN_LADDER_SEC = [15, 30, 60] as const;

/**
 * 解析多 API Key：支持换行 / 逗号 / 分号分隔，trim、去空、去重（保序）。
 * 单 Key 输入 100% 兼容旧配置。
 */
export function parseApiKeys(raw: string): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const part of (raw ?? '').split(/[\n\r,;，；]+/)) {
    const key = part.trim();
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/** 32 位 FNV-1a 指纹：仅用于内存 Map 键与日志，绝不暴露明文 Key */
export function keyFingerprint(key: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export type { CloneSceneMode };

/**
 * 克隆演出场景：控制语气/节奏，但绝不改写音色本体。
 * pure = 完全不发 user 消息，用参考音频做基准相似度测试。
 */
export const CLONE_SCENE_PRESETS: Record<'narration' | 'dialogue' | 'tension', string> = {
  narration:
    '保持参考音频的原始音色特质，像深夜电台讲故事一样从容平和，语速适中，句间带有自然的轻微呼吸感与留白。',
  dialogue:
    '保持参考音频的原始音色特质，像和身边人面对面自然聊天，口语化有轻重起伏，不要播音腔念稿。',
  tension:
    '保持参考音频的原始音色特质，情绪起伏更鲜明，停顿和重音紧贴台词情境。',
};

export interface CloneSceneOption {
  id: CloneSceneMode;
  label: string;
  hint: string;
}

export const CLONE_SCENE_OPTIONS: readonly CloneSceneOption[] = [
  { id: 'pure', label: '纯原声', hint: '不发 user 指令，用于测克隆相似度基准' },
  { id: 'narration', label: '旁白·娓娓道来', hint: '从容平和、语速适中、句间呼吸感' },
  { id: 'dialogue', label: '角色·自然对话', hint: '口语化、有轻重起伏、不念稿' },
  { id: 'tension', label: '角色·情绪张力', hint: '情绪起伏鲜明、停顿重音贴台词' },
  { id: 'custom', label: '自定义', hint: '只写情绪/语速/场景，不写性别与音高' },
];

/** 场景 → 实际下发的 user 指令（pure 返回空串） */
/**
 * 场景提示词。
 * - pure：不发 user 指令
 * - custom：用自定义文案（缺省回落到音色默认文案）
 * - 预设：导演式文案 + 角色补充设定（只追加，不覆盖音色本体描述）
 */
export function resolveCloneScenePrompt(
  mode: CloneSceneMode,
  customStyle = '',
  extraStyle = '',
): string {
  if (mode === 'pure') return '';
  const extra = extraStyle.trim();
  if (mode === 'custom') return customStyle.trim() || extra;
  const preset = CLONE_SCENE_PRESETS[mode];
  return extra && !preset.includes(extra) ? `${preset}。${extra}` : preset;
}

export const MIMO_BASE_URL_PRESETS = [
  { label: '官方平台', url: 'https://api.xiaomimimo.com/v1' },
  { label: 'Token Plan (国内)', url: 'https://token-plan-cn.xiaomimimo.com/v1' },
] as const;

export interface MimoPresetVoiceOption {
  id: string;
  label: string;
  desc: string;
  lang: 'auto' | 'zh' | 'en';
  gender: 'female' | 'male' | 'neutral';
}

/** 实测对齐的小米 MiMo v2.5 预置音色（1 个集群默认 + 4 个中文 + 4 个英文） */
export const MIMO_PRESET_VOICES: readonly MimoPresetVoiceOption[] = [
  {
    id: 'mimo_default',
    label: 'MiMo-默认',
    desc: '随部署集群变化：中国集群默认冰糖，其他集群默认 Mia',
    lang: 'auto',
    gender: 'neutral',
  },
  { id: '冰糖', label: '冰糖', desc: '中文女声 · 少女清甜', lang: 'zh', gender: 'female' },
  { id: '茉莉', label: '茉莉', desc: '中文女声 · 成熟温润', lang: 'zh', gender: 'female' },
  { id: '苏打', label: '苏打', desc: '中文男声 · 青年爽朗', lang: 'zh', gender: 'male' },
  { id: '白桦', label: '白桦', desc: '中文男声 · 沉稳磁性', lang: 'zh', gender: 'male' },
  { id: 'Mia', label: 'Mia', desc: '英文女声 · English Female', lang: 'en', gender: 'female' },
  { id: 'Chloe', label: 'Chloe', desc: '英文女声 · English Female', lang: 'en', gender: 'female' },
  { id: 'Milo', label: 'Milo', desc: '英文男声 · English Male', lang: 'en', gender: 'male' },
  { id: 'Dean', label: 'Dean', desc: '英文男声 · English Male', lang: 'en', gender: 'male' },
];

export function findMimoPresetVoice(id: string | undefined): MimoPresetVoiceOption | undefined {
  if (!id) return undefined;
  return MIMO_PRESET_VOICES.find((voice) => voice.id === id.trim());
}

export function formatMimoPresetLabel(voice: MimoPresetVoiceOption): string {
  if (voice.id === 'mimo_default') {
    return `${voice.label} (mimo_default · 中国区冰糖/其他 Mia)`;
  }
  const lang = voice.lang === 'zh' ? '中文' : '英文';
  const gender = voice.gender === 'female' ? '女' : '男';
  return `${voice.label}（${lang} · ${gender}）`;
}

/** 预置音色自然语言风格指令（通过 user message 控制，不含克隆原声措辞） */
export const PRESET_SCENE_PROMPTS: Record<'narration' | 'dialogue' | 'tension', string> = {
  narration: '像深夜电台讲故事一样从容平和，语速适中，句间带有自然的轻微呼吸感与留白',
  dialogue: '像和身边人面对面自然聊天，口语化有轻重起伏，不要播音腔念稿',
  tension: '情绪起伏更鲜明，停顿和重音紧贴台词情境',
};

export type MimoMode = 'mimo_clone' | 'mimo_design' | 'mimo_preset';

export interface MimoSynthesisRequest {
  mode: MimoMode;
  text: string;
  /** 可选段首情绪/动作标签，如 '(温柔)' 或 '[轻叹]' */
  styleTag?: string;
  /** 句内音频标签（如 '[轻叹]'），并入 assistant 朗读正文 */
  inlineTag?: string;
  /** 角色专属声音/风格设定 */
  roleStyle?: string;
  /** 单句配音指导语 */
  directingHint?: string;
  /** mimo_design 专用：1-4 句白描声音本身 */
  designPrompt?: string;
  /** mimo_clone 专用：克隆参考音色 */
  clonedVoice?: Pick<ClonedVoice, 'mimeType' | 'base64Data' | 'defaultStyle' | 'styleMode'>;
  /** mimo_clone 专用：本次试听覆盖音色默认场景（A/B 对比用） */
  sceneMode?: CloneSceneMode;
  /** mimo_preset 专用：预置音色名 */
  presetVoice?: string;
  /**
   * 请求类型，决定 429 冷却策略：
   * - realtime：播放器连播，阶梯冷却 15→30→60s 自动重试续播
   * - batch：整章导出，长冷却（默认 90s）多次重试
   * - preview：设置页/角色试听，遇 429 立即失败并亮冷却横幅（不排队、不等待）
   * - prefetch：后台预取，遇 429 立即失败、不占串行链（不阻塞前台播放）
   */
  priority?: 'realtime' | 'batch' | 'preview' | 'prefetch';
  signal?: AbortSignal;
  onRateLimitCooldown?: (waitSec: number, attempt: number) => void;
}

export interface MimoRequestDiagnostics {
  model: string;
  format: 'mp3' | 'wav';
  voiceKind: 'clone' | 'preset' | 'design';
  /** 实际下发的 user 指令；null 表示本次没有 user 消息（纯原声） */
  userContent: string | null;
  sceneMode?: CloneSceneMode;
}

export interface MimoAudioResult {
  bytes: Uint8Array;
  mimeType: AudioMimeType;
  blob: Blob;
  model: string;
  diagnostics?: MimoRequestDiagnostics;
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

export class MimoNetworkError extends Error {
  readonly kind: 'timeout' | 'network';
  readonly cause?: unknown;

  constructor(kind: 'timeout' | 'network', message: string, cause?: unknown) {
    super(message);
    this.name = 'MimoNetworkError';
    this.kind = kind;
    this.cause = cause;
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

/**
 * 拼装 MiMo user role 指令。
 * 允许返回空串：调用方据此决定「不发 user 消息」（纯原声模式）。
 */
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

  if (ordered.length === 0) return '';
  // 去重相同描述
  const deduped: string[] = [];
  for (const item of ordered) {
    if (!deduped.includes(item)) deduped.push(item);
  }
  return deduped.join('。').replace(/。{2,}/g, '。');
}

/** 有 user 指令才下发 user 消息；纯原声模式仅保留 assistant 文本 */
function buildMessages(
  userContent: string,
  assistantContent: string,
): MimoPayload['messages'] {
  const messages: MimoPayload['messages'] = [];
  if (userContent.trim()) {
    messages.push({ role: 'user', content: userContent });
  }
  messages.push({ role: 'assistant', content: assistantContent });
  return messages;
}

/** 拼装 assistant role 待朗读正文，支持保留段首情绪/句内音频标签 */
export function composeAssistantContent(
  rawText: string,
  styleTag?: string,
  inlineTag?: string,
): string {
  const cleaned = cleanTextForTts(rawText);
  if (!cleaned) return '';

  const style = styleTag?.trim() ?? '';
  // 只认方括号标签：hint / 旧数据里可能残留「压低声音，放慢语速」这类指导语，
  // 它不是标签，绝不能拼进待朗读正文（会被 TTS 念出来）
  const inlineTags = (inlineTag?.match(/\[[^\]]+\]/g) ?? []).filter(
    (tag, index, all) => all.indexOf(tag) === index,
  );

  // 原文已自带段首风格时先剥掉，最后统一拼一份，避免 (哽咽)(哽咽)[轻叹] 这种重复
  const body = style && cleaned.startsWith(style) ? cleaned.slice(style.length).trimStart() : cleaned;

  // 正文里已有的标签不再重复插入（可能出现在段首或句中）
  const prefix = [
    style,
    ...inlineTags.filter((tag) => !body.includes(tag) && !style.includes(tag)),
  ].join('');

  return prefix ? `${prefix}${body}` : body;
}

/** 构造认证请求头（可显式指定本次使用的 Key，用于多 Key 轮询） */
export function buildMimoHeaders(
  settings: Pick<MimoSettings, 'apiKey' | 'authHeader'>,
  apiKeyOverride?: string,
): Record<string, string> {
  const apiKey = (apiKeyOverride ?? parseApiKeys(settings.apiKey)[0] ?? settings.apiKey).trim();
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
  const assistantContent = composeAssistantContent(request.text, request.styleTag, request.inlineTag);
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
    // 场景优先级：本次试听覆盖 > 音色默认场景 > 纯原声
    const sceneMode: CloneSceneMode = request.sceneMode ?? voice.styleMode ?? 'pure';
    // 纯原声：显式忽略全局风格与导演提示，确保一条 user 消息都不发，
    // 否则旧 localStorage 里残留的 globalStyle 会让「基准测试」失真
    const userContent =
      sceneMode === 'pure'
        ? ''
        : composeUserContent({
            roleStyle: resolveCloneScenePrompt(
              sceneMode,
              request.roleStyle || voice.defaultStyle,
              request.roleStyle,
            ),
            directingHint: request.directingHint,
            globalStyle: settings.globalStyle,
          });
    return {
      model: settings.cloneModel.trim() || 'mimo-v2.5-tts-voiceclone',
      messages: buildMessages(userContent, assistantContent),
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
      messages: buildMessages(userContent || FALLBACK_USER_CONTENT, assistantContent),
      audio: { format },
    };
  }

  // mimo_preset：预置音色支持通过 user message 传入自然语言风格指令与音频标签；
  // 指令全空时给最小兜底，避免个别服务端拒绝无 user 请求
  const presetScenePrompt =
    request.sceneMode &&
    request.sceneMode !== 'pure' &&
    request.sceneMode !== 'custom'
      ? PRESET_SCENE_PROMPTS[request.sceneMode]
      : undefined;
  const userContent =
    request.sceneMode === 'pure'
      ? ''
      : composeUserContent({
          designPrompt: presetScenePrompt,
          roleStyle: request.roleStyle,
          directingHint: request.directingHint,
          globalStyle: settings.globalStyle,
        });
  return {
    model: settings.presetModel.trim() || 'mimo-v2.5-tts',
    messages: buildMessages(userContent || FALLBACK_USER_CONTENT, assistantContent),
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
  /** 各模型独立的上次调用结束时刻，避免一个模型刚结束就拖慢其它模型的间隔 */
  private readonly lastCallEndedByMode = new Map<MimoMode, number>();
  /** 各模型独立的 429 冷却截止时间，clone / design / preset 互不连坐 */
  private readonly cooldownUntilByMode = new Map<MimoMode, number>();
  /** 多 Key 池：`${keyFingerprint}:${mode}` → 该 Key 该模型的冷却截止时间 */
  private readonly poolCooldown = new Map<string, number>();
  /** 最近一次解析出的 Key 列表（供冷却查询 / 诊断，不暴露明文） */
  private lastKeys: string[] = [];
  /** 多 Key 轮询游标（实例态，跨请求持续轮转） */
  private poolCursor = 0;
  /** 多 Key 池：`${指纹}:${mode}` → 该 Key 上次调用结束时刻（按 Key 独立节流） */
  private readonly poolLastEnded = new Map<string, number>();
  private serialChain: Promise<void> = Promise.resolve();

  constructor(deps: MimoClientDeps = {}) {
    this.transport = deps.transport ?? defaultHttpTransport;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? abortableSleep;
  }

  /**
   * 返回某模型（缺省为全部模型取最大）的 429 冷却剩余秒数；0 表示未在冷却中。
   * 多 Key 池：只要池内还有任一把 Key 对该模型未冷却，就返回 0（可继续用别的 Key 播）。
   */
  getCooldownRemainingSec(mode?: MimoMode): number {
    const now = this.now();
    const keys = this.lastKeys;

    if (keys.length > 1) {
      const modeRemaining = (m: MimoMode): number => {
        const usable = keys.some((key) => (this.poolCooldown.get(`${keyFingerprint(key)}:${m}`) ?? 0) <= now);
        if (usable) return 0;
        let minUntil = Number.POSITIVE_INFINITY;
        for (const key of keys) {
          const until = this.poolCooldown.get(`${keyFingerprint(key)}:${m}`) ?? 0;
          if (until > now) minUntil = Math.min(minUntil, until);
        }
        return Number.isFinite(minUntil) ? Math.ceil((minUntil - now) / 1000) : 0;
      };
      if (mode) return modeRemaining(mode);
      // 无参：与单 Key 语义一致，取各模型冷却剩余的最大值
      return Math.max(
        modeRemaining('mimo_clone'),
        modeRemaining('mimo_design'),
        modeRemaining('mimo_preset'),
      );
    }

    if (mode) {
      const until = this.cooldownUntilByMode.get(mode) ?? 0;
      return until > now ? Math.ceil((until - now) / 1000) : 0;
    }
    let maxUntil = 0;
    for (const until of this.cooldownUntilByMode.values()) maxUntil = Math.max(maxUntil, until);
    return maxUntil > now ? Math.ceil((maxUntil - now) / 1000) : 0;
  }

  /** 更换 API Key 或用户手动重置时清除冷却窗口（传 mode 只清该模型） */
  resetCooldown(mode?: MimoMode): void {
    if (mode) {
      this.cooldownUntilByMode.delete(mode);
      for (const key of [...this.poolCooldown.keys()]) {
        if (key.endsWith(`:${mode}`)) this.poolCooldown.delete(key);
      }
    } else {
      this.cooldownUntilByMode.clear();
      this.poolCooldown.clear();
    }
  }

  private setModeCooldown(mode: MimoMode, untilMs: number): void {
    this.cooldownUntilByMode.set(mode, untilMs);
  }

  private clearModeCooldown(mode: MimoMode): void {
    this.cooldownUntilByMode.delete(mode);
  }

  /** 清掉某模型下已过期的池冷却（等待结束后清理，保留仍有效的） */
  private clearExpiredPoolCooldown(mode: MimoMode): void {
    const now = this.now();
    for (const [key, until] of [...this.poolCooldown]) {
      if (key.endsWith(`:${mode}`) && until <= now) this.poolCooldown.delete(key);
    }
  }

  /** 串行调度（全局并发度 = 1，遵守 AGENTS §6.4），并强制遵守 429 冷却与节流 */
  synthesize(request: MimoSynthesisRequest, settings: MimoSettings): Promise<MimoAudioResult> {
    const priority = request.priority ?? 'realtime';
    const keys = parseApiKeys(settings.apiKey);
    this.lastKeys = keys;

    // 试听 / 后台预取：冷却期内立即失败、不入串行链，避免被批量导出或预取拖住、也不无声等待
    if (priority === 'preview' || priority === 'prefetch') {
      const remain = this.getCooldownRemainingSec(request.mode);
      if (remain > 0) {
        return Promise.reject(
          new MimoRateLimitError(
            remain,
            `小米 MiMo 仍在限流冷却中（剩余 ${remain} 秒），请稍后重试或改用系统离线音色`,
          ),
        );
      }
    }

    const run = async (): Promise<MimoAudioResult> => {
      if (request.signal?.aborted) {
        throw new DOMException('操作已取消', 'AbortError');
      }

      const cooldownRemain = this.getCooldownRemainingSec(request.mode);
      if (cooldownRemain > 0) {
        if (priority === 'preview' || priority === 'prefetch') {
          throw new MimoRateLimitError(
            cooldownRemain,
            `小米 MiMo 仍在限流冷却中（剩余 ${cooldownRemain} 秒），请稍后重试或改用系统离线音色`,
          );
        }
        // 连播 / 批量导出：排队等待冷却结束（不连坐、不报错），并回传倒计时
        request.onRateLimitCooldown?.(cooldownRemain, 0);
        await this.sleep(cooldownRemain * 1000, request.signal);
        if (keys.length > 1) this.clearExpiredPoolCooldown(request.mode);
        else this.clearModeCooldown(request.mode);
      }

      // 单 Key：按模型节流（原行为）；多 Key：节流在 executeWithKeyPool 内按「该 Key 自己」计时
      if (keys.length <= 1) {
        const baseMinInterval = Math.max(0, settings.minIntervalMs ?? 2000);
        // 克隆模式每次都要重传参考音频、更易触发限流，单独拉宽间隔
        const minInterval =
          request.mode === 'mimo_clone'
            ? Math.max(baseMinInterval, settings.cloneMinIntervalMs ?? 4000)
            : baseMinInterval;
        const lastEnded = this.lastCallEndedByMode.get(request.mode) ?? 0;
        if (lastEnded > 0 && minInterval > 0) {
          const elapsed = this.now() - lastEnded;
          if (elapsed < minInterval) {
            await this.sleep(minInterval - elapsed, request.signal);
          }
        }
      }

      try {
        if (keys.length > 1) return await this.executeWithKeyPool(request, settings, keys);
        return await this.executeWithRetries(request, settings);
      } finally {
        this.lastCallEndedByMode.set(request.mode, this.now());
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
    const priority = request.priority ?? 'realtime';
    const isBatch = priority === 'batch';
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
        throw new MimoNetworkError(
          isTimeoutError(error) ? 'timeout' : 'network',
          `连接小米 MiMo 失败：${error instanceof Error ? error.message : '网络异常'}`,
          error,
        );
      }

      if (response.status === 200) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.text);
        } catch {
          throw new Error('MiMo 返回了非 JSON 响应体，请检查接口地址是否正确');
        }
        const decoded = decodeMimoAudioResponse(parsed, payload.audio.format, payload.model);
        const userMessage = payload.messages.find((message) => message.role === 'user');
        const voiceKind =
          request.mode === 'mimo_clone'
            ? 'clone'
            : request.mode === 'mimo_design'
              ? 'design'
              : 'preset';
        return {
          ...decoded,
          diagnostics: {
            model: payload.model,
            format: payload.audio.format,
            voiceKind,
            userContent: userMessage?.content ?? null,
            sceneMode:
              request.mode === 'mimo_clone'
                ? (request.sceneMode ?? request.clonedVoice?.styleMode ?? 'pure')
                : undefined,
          },
        };
      }

      // 显式捕获 HTTP 429 限流（fetch 不会自动 throw），按请求类型分策略处理
      if (response.status === 429) {
        const retryAfter = parseRetryAfterSec(getHeader(response.headers, 'retry-after'), this.now());

        if (isBatch) {
          // 批量导出：长冷却 + 多次重试，稳妥跑完整章
          const waitSec = Math.max(5, retryAfter ?? (settings.rateLimitCooldownSec || 90));
          this.setModeCooldown(request.mode, this.now() + waitSec * 1000);
          if (rateLimitAttempts < 6) {
            rateLimitAttempts += 1;
            request.onRateLimitCooldown?.(waitSec, rateLimitAttempts);
            await this.sleep(waitSec * 1000, request.signal);
            this.clearModeCooldown(request.mode);
            continue;
          }
          throw new MimoRateLimitError(waitSec);
        }

        if (priority === 'realtime') {
          // 播放连播：阶梯短冷却（15→30→60），冷却后自动续播，尽量不断播
          const ladder = REALTIME_COOLDOWN_LADDER_SEC;
          const attemptIndex = Math.min(rateLimitAttempts, ladder.length - 1);
          const waitSec = Math.max(5, retryAfter ?? ladder[attemptIndex]);
          this.setModeCooldown(request.mode, this.now() + waitSec * 1000);
          if (rateLimitAttempts < ladder.length) {
            rateLimitAttempts += 1;
            request.onRateLimitCooldown?.(waitSec, rateLimitAttempts);
            await this.sleep(waitSec * 1000, request.signal);
            this.clearModeCooldown(request.mode);
            continue;
          }
          throw new MimoRateLimitError(waitSec);
        }

        // 试听 / 预取：立即失败（只打一次上游即止），写入冷却供设置页横幅与后续本地拦截
        const waitSec = Math.max(5, retryAfter ?? REALTIME_COOLDOWN_LADDER_SEC[0]);
        this.setModeCooldown(request.mode, this.now() + waitSec * 1000);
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

  /**
   * 多 Key 池调度：HTTP 仍全局串行（并发度 = 1）；单 Key 撞 429 只冷却该 Key，
   * 池内还有未冷却 Key 时立即换 Key 重试（不睡、不弹冷却横幅）；
   * 仅当全部 Key 都在冷却时才按最短剩余进入阶梯/导出冷却。
   */
  private async executeWithKeyPool(
    request: MimoSynthesisRequest,
    settings: MimoSettings,
    keys: string[],
  ): Promise<MimoAudioResult> {
    const url = joinEndpoint(settings.baseUrl, '/chat/completions');
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('小米 MiMo Base URL 无效，请填写以 https:// 开头的地址');
    }
    const payload = buildMimoPayload(request, settings);
    const body = JSON.stringify(payload);
    const priority = request.priority ?? 'realtime';
    const isBatch = priority === 'batch';
    const mode = request.mode;
    const maxTransientRetries = 3;

    let transientAttempts = 0;
    let rateLimitAttempts = 0;

    const cooling = (key: string): boolean =>
      (this.poolCooldown.get(`${keyFingerprint(key)}:${mode}`) ?? 0) > this.now();

    while (true) {
      if (request.signal?.aborted) {
        throw new DOMException('操作已取消', 'AbortError');
      }

      let chosen: string | null = null;
      for (let j = 0; j < keys.length; j += 1) {
        const candidate = keys[(this.poolCursor + j) % keys.length];
        if (!cooling(candidate)) {
          chosen = candidate;
          this.poolCursor = (this.poolCursor + j + 1) % keys.length;
          break;
        }
      }

      if (!chosen) {
        // 全部 Key 冷却：最短剩余冷却等待；preview/prefetch 立即失败
        let minUntil = Number.POSITIVE_INFINITY;
        for (const key of keys) {
          const until = this.poolCooldown.get(`${keyFingerprint(key)}:${mode}`) ?? 0;
          if (until > this.now()) minUntil = Math.min(minUntil, until);
        }
        const remainSec = Number.isFinite(minUntil)
          ? Math.max(1, Math.ceil((minUntil - this.now()) / 1000))
          : 15;
        if (priority === 'preview' || priority === 'prefetch') {
          throw new MimoRateLimitError(
            remainSec,
            `小米 MiMo 全部 Key 都在限流冷却中（最短剩余 ${remainSec} 秒），请稍后重试或改用系统离线音色`,
          );
        }
        if (rateLimitAttempts >= 6) throw new MimoRateLimitError(remainSec);
        rateLimitAttempts += 1;
        request.onRateLimitCooldown?.(remainSec, rateLimitAttempts);
        await this.sleep(remainSec * 1000, request.signal);
        continue;
      }

      // 按「该 Key 自己」的上次调用时间节流（多 Key 才能真实提速；仍受全局串行约束）
      const keySlot = `${keyFingerprint(chosen)}:${mode}`;
      const baseMin = Math.max(0, settings.minIntervalMs ?? 2000);
      const minInterval =
        mode === 'mimo_clone' ? Math.max(baseMin, settings.cloneMinIntervalMs ?? 4000) : baseMin;
      const lastEnded = this.poolLastEnded.get(keySlot) ?? 0;
      if (lastEnded > 0 && minInterval > 0) {
        const elapsed = this.now() - lastEnded;
        if (elapsed < minInterval) {
          await this.sleep(minInterval - elapsed, request.signal);
          if (request.signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
        }
      }

      const headers = buildMimoHeaders(settings, chosen);
      let response;
      try {
        response = await httpRequest(
          { url, method: 'POST', headers, body, signal: request.signal },
          this.transport,
        );
      } catch (error) {
        this.poolLastEnded.set(keySlot, this.now());
        if (request.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        if (transientAttempts < maxTransientRetries) {
          transientAttempts += 1;
          await this.sleep(2000 * 2 ** (transientAttempts - 1), request.signal);
          continue;
        }
        throw new MimoNetworkError(
          isTimeoutError(error) ? 'timeout' : 'network',
          `连接小米 MiMo 失败：${error instanceof Error ? error.message : '网络异常'}`,
          error,
        );
      }
      this.poolLastEnded.set(keySlot, this.now());

      if (response.status === 200) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.text);
        } catch {
          throw new Error('MiMo 返回了非 JSON 响应体，请检查接口地址是否正确');
        }
        const decoded = decodeMimoAudioResponse(parsed, payload.audio.format, payload.model);
        const userMessage = payload.messages.find((m) => m.role === 'user');
        const voiceKind =
          mode === 'mimo_clone' ? 'clone' : mode === 'mimo_design' ? 'design' : 'preset';
        return {
          ...decoded,
          diagnostics: {
            model: payload.model,
            format: payload.audio.format,
            voiceKind,
            userContent: userMessage?.content ?? null,
            sceneMode:
              mode === 'mimo_clone'
                ? (request.sceneMode ?? request.clonedVoice?.styleMode ?? 'pure')
                : undefined,
          },
        };
      }

      if (response.status === 429) {
        const retryAfter = parseRetryAfterSec(getHeader(response.headers, 'retry-after'), this.now());
        const waitSec = Math.max(
          5,
          retryAfter ??
            (isBatch ? settings.rateLimitCooldownSec || 90 : REALTIME_COOLDOWN_LADDER_SEC[0]),
        );
        this.poolCooldown.set(`${keyFingerprint(chosen)}:${mode}`, this.now() + waitSec * 1000);

        // 池内还有其它未冷却 Key → 立即换 Key 重试（不睡）
        if (keys.some((key) => key !== chosen && !cooling(key))) continue;

        if (isBatch) {
          if (rateLimitAttempts < 6) {
            rateLimitAttempts += 1;
            request.onRateLimitCooldown?.(waitSec, rateLimitAttempts);
            await this.sleep(waitSec * 1000, request.signal);
            continue;
          }
          throw new MimoRateLimitError(waitSec);
        }
        if (priority === 'realtime') {
          const ladder = REALTIME_COOLDOWN_LADDER_SEC;
          if (rateLimitAttempts < ladder.length) {
            const wait = Math.max(5, retryAfter ?? ladder[rateLimitAttempts]);
            rateLimitAttempts += 1;
            request.onRateLimitCooldown?.(wait, rateLimitAttempts);
            await this.sleep(wait * 1000, request.signal);
            continue;
          }
          throw new MimoRateLimitError(waitSec);
        }
        throw new MimoRateLimitError(waitSec);
      }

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
