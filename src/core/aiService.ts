/**
 * AI 角色解析与「AI 阅读」问答（阶段 3，BYOK）
 *
 * 设计原则：
 * - 纯函数（JSON 容错 / 标注规整 / 音色匹配 / BM25 检索）与网络调用分离，纯函数可独立单测。
 * - 所有 HTTP 走统一 httpClient.ts（禁止裸 fetch）。
 * - v4-Lite 增量标注：只回行号映射，严禁改写/回吐正文；拿不准归属一律归「旁白」；
 *   默认「普通旁白不填 tag/hint」，保护 Wave 2 旁白块合并省流不被打散。
 */

import type {
  AgeTag,
  Chapter,
  CharacterProfile,
  ClonedVoice,
  GenderTag,
  LlmSettings,
  ScriptLine,
  TtsEngine,
} from '../types/models';
import {
  defaultHttpTransport,
  httpRequest,
  joinEndpoint,
  type HttpTransport,
} from './httpClient';
import { supportsTemperature } from './llmProviders';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AnnotatedLine {
  i: number;
  speaker: string;
  tag?: string;
  /** 句内音频标签，如 '[轻叹]'，最终并入 assistant 朗读正文 */
  inlineTag?: string;
  hint?: string;
  skip?: boolean;
}

/**
 * 归一化句内音频标签。
 *
 * - **只有方括号内容才算标签**：`hint` 里常写「压低声音，放慢语速。」这种普通指导语，
 *   一旦被当成标签拼进 assistant 正文，就会让 TTS 把指导语念出来。
 * - 裸词兜底只给显式 `inlinetag` 字段（AI 偶尔写「轻叹」），统一规范成 `[轻叹]`；
 *   含标点或过长的文本一律丢弃，避免把整句指导语包成标签。
 */
function collectInlineTags(explicit: string, hint: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const push = (value: string): void => {
    const tag = value.trim();
    if (!tag || seen.has(tag)) return;
    seen.add(tag);
    tags.push(tag);
  };
  const pushBracketed = (source: string): void => {
    for (const match of source.matchAll(/\[[^\]]+\]/g)) push(match[0]);
  };

  const explicitText = explicit.trim();
  if (explicitText) {
    const bracketed = [...explicitText.matchAll(/\[[^\]]+\]/g)].map((match) => match[0]);
    if (bracketed.length > 0) {
      bracketed.forEach(push);
    } else if (/^[^\s，。！？、,.!?；;：:（）()[\]]{1,8}$/.test(explicitText)) {
      // 裸词兜底只接受单个短词（"轻叹" → "[轻叹]"）；
      // 带标点或含空白的整句一定是指导语，直接丢弃
      push(`[${explicitText}]`);
    }
  }

  // hint 只取方括号标签，裸词一律忽略
  pushBracketed(hint);

  return tags;
}

/** 清掉历史版本误存进 inlineTag 的普通指导语，只保留合法 `[标签]` */
export function sanitizeInlineTag(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const tags = [...raw.matchAll(/\[[^\]]+\]/g)].map((match) => match[0]);
  return tags.length > 0 ? [...new Set(tags)].join(' ') : undefined;
}

/** 清洗章节里所有脏 inlineTag（打开旧书时调用，幂等） */
export function sanitizeChapterInlineTags(chapter: Chapter): Chapter {
  let changed = false;
  const lines = chapter.lines.map((line) => {
    if (!line.inlineTag) return line;
    const clean = sanitizeInlineTag(line.inlineTag);
    if (clean === line.inlineTag) return line;
    changed = true;
    if (!clean) {
      const next = { ...line };
      delete next.inlineTag;
      return next;
    }
    return { ...line, inlineTag: clean };
  });
  return changed ? { ...chapter, lines } : chapter;
}

/**
 * 用标注结果回填单行。
 *
 * `inlineTag` 不做 `?? 旧值` 兜底：标注是按行全量返回的，缺省即表示「这句没有句内标签」。
 * 否则重跑标注时旧的脏值（曾被误存成指导语）会一直留着，继续污染朗读正文与缓存键。
 */
export function mergeAnnotationLine(
  line: ScriptLine,
  ann: AnnotatedLine,
  speakerId: string,
): ScriptLine {
  return {
    ...line,
    speakerId,
    styleTag: ann.tag ?? line.styleTag,
    inlineTag: ann.inlineTag,
    directingHint: ann.hint ?? line.directingHint,
    skip: ann.skip ?? line.skip,
  };
}

export interface AnnotatedCharacter {
  name: string;
  aliases?: string[];
  gender?: GenderTag;
  ageGroup?: AgeTag;
  voiceDescription?: string;
}

export interface AnnotationResult {
  characters: AnnotatedCharacter[];
  lines: AnnotatedLine[];
}

export interface LlmDeps {
  transport?: HttpTransport;
}

export class LlmApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'LlmApiError';
    this.status = status;
  }
}

const VALID_GENDER: readonly GenderTag[] = ['male', 'female', 'child', 'neutral'];
const VALID_AGE: readonly AgeTag[] = ['child', 'teen', 'youth', 'middle', 'elder'];

// ---------------------------------------------------------------------------
// 纯函数：JSON 容错提取
// ---------------------------------------------------------------------------

/** 从 LLM 文本中容错提取 JSON 对象：剥 ```json 围栏、截取首尾花括号、修复尾逗号 */
export function extractJsonObject(text: string): unknown | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  let body = text.trim();
  // 去掉 markdown 代码围栏
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1].trim();
  // 截取第一个 { 到最后一个 }
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let json = body.slice(start, end + 1);
  // 修复对象/数组尾逗号
  json = json.replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 纯函数：标注结果规整
// ---------------------------------------------------------------------------

/** 校验并规整 LLM 标注：越界行号丢弃、未知名/空说话人回退旁白、去除非字符串 tag/hint */
export function normalizeAnnotation(
  raw: unknown,
  lineCount: number,
  knownNames: readonly string[],
): AnnotationResult {
  const root = (raw ?? {}) as { characters?: unknown; lines?: unknown };
  void knownNames;

  const characters: AnnotatedCharacter[] = [];
  if (Array.isArray(root.characters)) {
    for (const item of root.characters) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      if (!name) continue;
      const character: AnnotatedCharacter = { name };
      if (Array.isArray(c.aliases)) {
        character.aliases = c.aliases.filter((a): a is string => typeof a === 'string').map((a) => a.trim());
      }
      if (typeof c.gender === 'string' && VALID_GENDER.includes(c.gender as GenderTag)) {
        character.gender = c.gender as GenderTag;
      }
      if (typeof c.ageGroup === 'string' && VALID_AGE.includes(c.ageGroup as AgeTag)) {
        character.ageGroup = c.ageGroup as AgeTag;
      }
      if (typeof c.voiceDescription === 'string') character.voiceDescription = c.voiceDescription.trim();
      characters.push(character);
    }
  }

  const byIndex = new Map<number, AnnotatedLine>();
  if (Array.isArray(root.lines)) {
    for (const item of root.lines) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Record<string, unknown>;
      const i = typeof l.i === 'number' ? l.i : Number(l.i);
      if (!Number.isInteger(i) || i < 0 || i >= lineCount) continue;
      let speaker = typeof l.speaker === 'string' ? l.speaker.trim() : '';
      if (!speaker || speaker === 'unknown' || speaker === '未知') speaker = '旁白';
      // 未知角色名也接受（可能是新角色）；但保留「旁白」语义
      const line: AnnotatedLine = { i, speaker };
      if (typeof l.tag === 'string' && l.tag.trim()) line.tag = l.tag.trim();
      // 句内音频标签：[inlinetag]/[inlineTag] 字段，或从 hint 中提取 [xxx] 并剥离
      const rawHint = typeof l.hint === 'string' ? l.hint.trim() : '';
      const directInline =
        typeof l.inlinetag === 'string'
          ? l.inlinetag.trim()
          : typeof l.inlineTag === 'string'
            ? l.inlineTag.trim()
            : '';
      const inlineTag = collectInlineTags(directInline, rawHint).join(' ');
      if (inlineTag) line.inlineTag = inlineTag;
      const cleanedHint = rawHint.replace(/\[[^\]]+\]/g, '').trim();
      if (cleanedHint) line.hint = cleanedHint;
      if (l.skip === true) line.skip = true;
      byIndex.set(i, line);
    }
  }

  return { characters, lines: [...byIndex.values()].sort((a, b) => a.i - b.i) };
}

// ---------------------------------------------------------------------------
// 纯函数：Prompt 构建
// ---------------------------------------------------------------------------

export function buildAnnotationMessages(input: {
  lines: readonly string[];
  knownNames: readonly string[];
  detailedDirecting: boolean;
  startIndex?: number;
}): ChatMessage[] {
  const base = input.startIndex ?? 0;
  const numbered = input.lines
    .map((text, i) => `${String(base + i).padStart(3, '0')}: ${text}`)
    .join('\n');
  const known = input.knownNames.length ? input.knownNames.join('、') : '（无）';
  const system: ChatMessage = {
    role: 'system',
    content:
      '你是有声书剧本标注助手。只能返回 JSON，绝不改写、合并或回吐原文。' +
      '未知归属对白一律标为「旁白」，宁可归旁白也不要乱猜。' +
      '纯标点/纯拟声句（如「……」「？」）标 skip=true。',
  };
  const directingRule = input.detailedDirecting
    ? '可为关键情绪句补充 tag（如 "(哽咽)"）与 hint（如 "压低声音"）。'
    : '默认模式：普通旁白不要填 tag/hint，仅对情绪强烈或关键对白填写，以免打断旁白批量合成长句。';
  const user: ChatMessage = {
    role: 'user',
    content:
      `已有角色：${known}\n\n请按行号对以下台词做归属标注：\n${numbered}\n\n` +
      `只返回形如 {"characters":[{"name":"顾念","aliases":["小念"],"gender":"female","ageGroup":"youth","voiceDescription":"清冷慵懒的年轻女声"}],` +
      `"lines":[{"i":7,"speaker":"顾念","tag":"(哽咽)","inlinetag":"[轻叹]","hint":"接电话，声音发颤","skip":false}]} 的 JSON；` +
      `tag 放段首情绪用括号 (风格) 如 (慵懒)/(哽咽)；inlinetag 放句中音频标签用方括号如 [叹气]/[轻笑]；hint 只放动作/语气（不要含标签）；` +
      `行号 i 必须来自上面列表；${directingRule}`,
  };
  return [system, user];
}

export function buildReaderMessages(
  question: string,
  contextBlocks: readonly string[],
  history: readonly ChatMessage[] = [],
): ChatMessage[] {
  const system: ChatMessage = {
    role: 'system',
    content:
      '你是轻咕听书的阅读助手。仅依据提供的原文片段回答问题，不要编造。' +
      '回答中如引用到某段，用「第X章」标注来源；若片段不足以回答，请直说不知道。',
  };
  const context = contextBlocks.length ? contextBlocks.join('\n\n---\n\n') : '（无可用原文片段）';
  const user: ChatMessage = {
    role: 'user',
    content: `参考资料：\n${context}\n\n问题：${question}`,
  };
  return [system, ...history, user];
}

// ---------------------------------------------------------------------------
// 纯函数：音色智能匹配
// ---------------------------------------------------------------------------

export interface CharacterVoiceMatch {
  characterId: string;
  characterName: string;
  engine: TtsEngine;
  clonedVoiceId?: string;
  presetVoice?: string;
  score: number;
  reason: string;
}

function presetFor(gender: GenderTag | undefined, age: AgeTag | undefined): string {
  if (gender === 'female' || gender === 'child') {
    return age === 'middle' || age === 'elder' ? '茉莉' : '冰糖';
  }
  if (gender === 'male') {
    return age === 'elder' ? '白桦' : '苏打';
  }
  return 'mimo_default';
}

/**
 * 为角色匹配音色：精确同名/别名 → 克隆音色（最高分）；否则按性别+年龄+标签打分克隆音色；
 * 仍无匹配时按性别/年龄给 MiMo 预置音色。旁白沿用其所绑克隆音色（若有）否则离线。
 */
export function matchVoicesToCharacters(
  characters: readonly CharacterProfile[],
  clonedVoices: readonly ClonedVoice[],
): CharacterVoiceMatch[] {
  const out: CharacterVoiceMatch[] = [];
  for (const character of characters) {
    if (character.isNarrator) continue;

    // 1) 精确同名 / 别名
    const exact = clonedVoices.find(
      (v) => v.name.trim() === character.name.trim() || character.aliases.some((a) => a === v.name.trim()),
    );
    if (exact) {
      out.push({
        characterId: character.id,
        characterName: character.name,
        engine: 'mimo_clone',
        clonedVoiceId: exact.id,
        score: 100,
        reason: '同名/别名克隆音色',
      });
      continue;
    }

    // 2) 属性打分
    let best: ClonedVoice | null = null;
    let bestScore = 0;
    for (const voice of clonedVoices) {
      let score = 0;
      if (character.gender && voice.gender === character.gender) score += 40;
      if (character.ageGroup && voice.ageGroup === character.ageGroup) score += 30;
      const overlap = character.voiceDescription
        ? voice.tags.filter((t) => character.voiceDescription.includes(t)).length
        : 0;
      score += overlap * 10;
      if (score > bestScore) {
        bestScore = score;
        best = voice;
      }
    }
    if (best && bestScore > 0) {
      out.push({
        characterId: character.id,
        characterName: character.name,
        engine: 'mimo_clone',
        clonedVoiceId: best.id,
        score: bestScore,
        reason: '性别/年龄/标签匹配',
      });
      continue;
    }

    // 3) 预置音色兜底
    const presetVoice = presetFor(character.gender, character.ageGroup);
    out.push({
      characterId: character.id,
      characterName: character.name,
      engine: 'mimo_preset',
      presetVoice,
      score: 1,
      reason: '按性别/年龄预置兜底',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 纯函数：轻量 BM25 检索
// ---------------------------------------------------------------------------

interface Bm25Doc {
  tokens: string[];
  length: number;
}

export interface Bm25Index {
  docs: Bm25Doc[];
  df: Map<string, number>;
  avgLen: number;
}

export interface SearchHit {
  index: number;
  score: number;
}

/** 中文按单字 + 二元组切分，英文/数字按词切分 */
export function tokenize(text: string): string[] {
  const lower = (text ?? '').toLowerCase();
  const tokens: string[] = lower.match(/[a-z0-9]+/g) ?? [];
  const cjk = lower.replace(/[^\u4e00-\u9fff]+/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    for (let i = 0; i < seg.length; i += 1) {
      tokens.push(seg[i]);
      if (i + 1 < seg.length) tokens.push(seg.slice(i, i + 2));
    }
  }
  return tokens;
}

export function buildBm25Index(docs: readonly string[]): Bm25Index {
  const docTokens = docs.map((d) => tokenize(d));
  const df = new Map<string, number>();
  let totalLen = 0;
  for (const tokens of docTokens) {
    totalLen += tokens.length;
    for (const token of new Set(tokens)) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const avgLen = docTokens.length ? totalLen / docTokens.length : 0;
  return {
    docs: docTokens.map((tokens) => ({ tokens, length: tokens.length })),
    df,
    avgLen,
  };
}

/** BM25 打分返回 TopK；空查询返回空 */
export function searchBm25(index: Bm25Index, query: string, topK = 8): SearchHit[] {
  const qTokens = tokenize(query);
  if (qTokens.length === 0 || index.docs.length === 0) return [];
  const N = index.docs.length;
  const k1 = 1.5;
  const b = 0.75;
  const scored = index.docs.map((doc, di) => {
    const tf = new Map<string, number>();
    for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    let score = 0;
    for (const token of new Set(qTokens)) {
      const freq = tf.get(token) ?? 0;
      if (freq === 0) continue;
      const df = index.df.get(token) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const denom = freq + k1 * (1 - b + (b * doc.length) / (index.avgLen || 1));
      score += idf * ((freq * (k1 + 1)) / denom);
    }
    return { index: di, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b2) => b2.score - a.score)
    .slice(0, Math.max(1, topK));
}

// ---------------------------------------------------------------------------
// 网络：LLM 调用（统一走 httpClient）
// ---------------------------------------------------------------------------

export interface LlmCallOptions {
  json?: boolean;
  temperature?: number;
  signal?: AbortSignal;
  /** 内部用：服务端拒绝 temperature 后，去掉该参数重试一次 */
  omitTemperature?: boolean;
}

function llmEndpoint(baseUrl: string): string {
  return joinEndpoint(baseUrl, '/chat/completions');
}

/**
 * 端点+模型的参数能力缓存。
 *
 * 批量标注会连续发多批请求；若每次都在第一批里发现「不支持 temperature」，
 * 后面每批都会再白白失败一次。这里按「端点 + 模型」记住结论，同一次运行内复用。
 */
type UnsupportedParam = 'temperature' | 'json';

const unsupportedParams = new Map<string, Set<UnsupportedParam>>();

/** 归一化请求 URL：协议与主机小写，路径/查询保留大小写（HTTP 路径区分大小写） */
function normalizeCapabilityEndpoint(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

/**
 * 能力缓存键用**最终请求 URL**，不是用户填的 Base URL。
 * `/v1` 与 `/v1/chat/completions` 经 normalizeBaseUrl 后发往同一地址，
 * 若按原始 Base URL 建键会各探测一次。
 */
function capabilityKey(model: string, requestUrl: string): string {
  return `${normalizeCapabilityEndpoint(requestUrl)}|${model.trim()}`;
}

function markUnsupported(key: string, param: UnsupportedParam): void {
  const set = unsupportedParams.get(key) ?? new Set<UnsupportedParam>();
  set.add(param);
  unsupportedParams.set(key, set);
}

/** 测试用：清空能力缓存 */
export function resetLlmCapabilitiesForTest(): void {
  unsupportedParams.clear();
}

interface LlmErrorInfo {
  /** 界面提示：取不到结构化字段时会回退到截断的原文 */
  message: string;
  /**
   * 明确的错误消息字段（error.message / detail 字符串等）。
   * JSON 体只用它做降级判断——原文回退里可能回显请求参数（如超长请求的
   * response_format），拿它判断会把「业务错误」误记成「不支持该参数」。
   */
  reason: string;
  /** OpenAI 错误结构里的 error.param：被拒绝的字段名 */
  param: string;
  /** error.code / error.type：如 unsupported_parameter */
  code: string;
  /** 响应体是否为可解析的 JSON */
  parsed: boolean;
}

/** 错误体的对象部分：OpenAI 用 error，自建网关常用 detail */
interface ErrorBody {
  message?: unknown;
  error?: unknown;
  param?: unknown;
  code?: unknown;
  type?: unknown;
}

/**
 * 解析错误响应体。
 *
 * 兼容 OpenAI 的 `{ error: { message, param, code, type } }`、部分厂商的
 * `{ code, message }` 平铺结构、FastAPI 风格 `{ detail: '...' }` 或
 * `{ detail: { message } }`，以及非 JSON 文本。结构化字段优先，
 * 因为不少兼容网关只回一句「当前模型不支持该参数」，参数名只在 param 里。
 */
function extractLlmErrorInfo(rawText: string): LlmErrorInfo {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  try {
    const parsed = JSON.parse(rawText) as {
      error?: ErrorBody | string;
      message?: unknown;
      param?: unknown;
      code?: unknown;
      /** 自定义网关（FastAPI / 自研代理）常用 detail 承载错误正文 */
      detail?: ErrorBody | string;
    };
    const nested = typeof parsed.error === 'object' && parsed.error ? parsed.error : null;
    const detail = typeof parsed.detail === 'object' && parsed.detail ? parsed.detail : null;
    const reason =
      text(nested?.message) ||
      (typeof parsed.error === 'string' ? parsed.error.trim() : '') ||
      text(parsed.message) ||
      (typeof parsed.detail === 'string' ? parsed.detail.trim() : '') ||
      text(detail?.message) ||
      text(detail?.error);
    return {
      // 原文只用于界面提示，缺结构化字段时至少让用户看到服务端说了什么
      message: reason || rawText.slice(0, 160).trim(),
      reason,
      param: text(nested?.param) || text(parsed.param) || text(detail?.param),
      code: text(nested?.code) || text(parsed.code) || text(nested?.type) || text(detail?.code),
      parsed: true,
    };
  } catch {
    // 非 JSON 错误体直接截断
  }
  return { message: rawText.slice(0, 160).trim(), reason: '', param: '', code: '', parsed: false };
}

const PARAM_PATTERNS: Record<UnsupportedParam, RegExp> = {
  temperature: /temperature/i,
  json: /response[_\s-]?format|json[_\s-]?object|json\s*mode/i,
};

/**
 * 判断错误是否**明确指向**某个参数。
 *
 * 先看结构化的 param / code（参数名只出现在这里时也能识别），再看明确的错误消息；
 * 泛化 code（如 unsupported_parameter）本身不算证据，必须真的出现字段名。
 * JSON 体绝不拿回退的原文判断：网关报「请求超长」时常把收到的 response_format
 * 一并回显，若据此降级会永久关掉后续请求的 JSON 模式。
 */
function rejectsParam(info: LlmErrorInfo, param: UnsupportedParam): boolean {
  const pattern = PARAM_PATTERNS[param];
  if (info.param && pattern.test(info.param)) return true;
  if (info.code && pattern.test(info.code)) return true;
  return pattern.test(info.parsed ? info.reason : info.message);
}

/** 调用 OpenAI 兼容 /chat/completions，返回 assistant.content */
export async function llmChat(
  settings: LlmSettings,
  messages: readonly ChatMessage[],
  deps: LlmDeps = {},
  options: LlmCallOptions = {},
): Promise<string> {
  if (!settings.apiKey.trim()) throw new LlmApiError('请先在设置中填写 LLM API Key', 401);
  if (!settings.baseUrl.trim()) throw new LlmApiError('请先填写 LLM Base URL', 400);
  if (!settings.model.trim()) throw new LlmApiError('请先填写 LLM 模型名', 400);

  const url = llmEndpoint(settings.baseUrl);
  if (!/^https?:\/\//i.test(url)) throw new LlmApiError('LLM Base URL 无效，需以 https:// 开头', 400);

  const capKey = capabilityKey(settings.model, url);
  const unsupported = unsupportedParams.get(capKey);
  // 推理类模型（o 系列 / GPT-5 / Kimi K3 等）不接受自定义温度，直接不发该字段；
  // 同一端点/模型探测过不支持后，后续批次也不再发
  const skipTemperature =
    Boolean(options.omitTemperature) ||
    !supportsTemperature(settings.model) ||
    Boolean(unsupported?.has('temperature'));
  const wantJson = Boolean(options.json) && !unsupported?.has('json');

  const payload: Record<string, unknown> = { model: settings.model, messages };
  if (!skipTemperature) payload.temperature = options.temperature ?? 0.2;
  if (wantJson) payload.response_format = { type: 'json_object' };
  const body = JSON.stringify(payload);
  const response = await httpRequest(
    {
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body,
      signal: options.signal,
    },
    deps.transport ?? defaultHttpTransport,
  );
  if (response.status !== 200) {
    const info = extractLlmErrorInfo(response.text);
    const detail = info.message;
    if (response.status === 400) {
      // 降级只有「重试成功」才写入能力缓存：
      // 上下文超长等普通 400 重试同样会失败，不能因此永久关掉 JSON 模式。
      if (!skipTemperature && rejectsParam(info, 'temperature')) {
        const content = await llmChat(settings, messages, deps, { ...options, omitTemperature: true });
        markUnsupported(capKey, 'temperature');
        return content;
      }
      // 仅当错误明确指向 response_format / json_object 时才降级，避免无关 400 误判
      if (wantJson && rejectsParam(info, 'json')) {
        const content = await llmChat(settings, messages, deps, { ...options, json: false });
        markUnsupported(capKey, 'json');
        return content;
      }
    }
    throw new LlmApiError(
      `LLM 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      response.status,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw new LlmApiError('LLM 返回非 JSON 响应体', 200);
  }
  const content = (parsed as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]
    ?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new LlmApiError('LLM 返回内容为空', 200);
  }
  return content;
}

export async function testLlmConnection(
  settings: LlmSettings,
  deps: LlmDeps = {},
): Promise<{ ok: boolean; message: string }> {
  try {
    await llmChat(settings, [{ role: 'user', content: '你好，请只回复 pong。' }], deps, {
      temperature: 0,
    });
    return { ok: true, message: `连接成功（${settings.model}）` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '连接失败' };
  }
}

export interface AnnotateChapterInput {
  lines: readonly string[];
  knownNames: readonly string[];
  detailedDirecting: boolean;
  signal?: AbortSignal;
  /** 每批句数，默认 80，防长章输出超限被截断 */
  batchSize?: number;
}

/**
 * 解析一章（按 ~80 句分批，保留全局行号；前批新角色名透传后批，避免角色名分裂）。
 * 每批失败会如实抛出（含无 JSON），由调用方提示重试/降级。
 */
export async function annotateChapter(
  settings: LlmSettings,
  input: AnnotateChapterInput,
  deps: LlmDeps = {},
): Promise<AnnotationResult> {
  const batchSize = Math.max(1, input.batchSize ?? 80);
  const known = [...input.knownNames];
  const merged: AnnotationResult = { characters: [], lines: [] };
  const seenChar = new Set<string>();

  for (let start = 0; start < input.lines.length; start += batchSize) {
    const slice = input.lines.slice(start, start + batchSize);
    const messages = buildAnnotationMessages({
      lines: slice,
      knownNames: known,
      detailedDirecting: input.detailedDirecting,
      startIndex: start,
    });
    const content = await llmChat(settings, messages, deps, {
      json: true,
      temperature: 0.1,
      signal: input.signal,
    });
    const obj = extractJsonObject(content);
    if (!obj) throw new LlmApiError('AI 返回无法解析为 JSON，请重试或切换模型', 200);
    const res = normalizeAnnotation(obj, input.lines.length, known);
    for (const c of res.characters) {
      if (!seenChar.has(c.name)) {
        seenChar.add(c.name);
        merged.characters.push(c);
      }
      if (!known.includes(c.name)) known.push(c.name);
    }
    for (const l of res.lines) {
      // 只接纳本批行号范围，防止模型回吐越批旧行覆盖已解析结果
      if (l.i >= start && l.i < start + slice.length) {
        merged.lines.push(l);
        if (l.speaker !== '旁白' && !known.includes(l.speaker)) known.push(l.speaker);
      }
    }
  }

  merged.lines.sort((a, b) => a.i - b.i);
  return merged;
}

/** AI 阅读问答（基于检索片段） */
export async function answerReading(
  settings: LlmSettings,
  question: string,
  contextBlocks: readonly string[],
  history: readonly ChatMessage[] = [],
  deps: LlmDeps = {},
  signal?: AbortSignal,
): Promise<string> {
  const messages = buildReaderMessages(question, contextBlocks, history);
  return llmChat(settings, messages, deps, { temperature: 0.3, signal });
}
