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
import { logDiag } from './diagnostics';
import { requestAnnotation } from './annotationRetry';
import { supportsTemperature } from './llmProviders';
import {
  guardChapterLineSpeakers,
  isHardUnknownSpeakerLabel,
  type SpeakerGuardDecision,
} from './speakerGuard';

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
  if (line.manualDirecting) {
    return {
      ...line,
      speakerId,
    };
  }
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

export interface KnownCharacterHint {
  name: string;
  aliases?: readonly string[];
  gender?: GenderTag;
  ageGroup?: AgeTag;
}

export interface AnnotationResult {
  characters: AnnotatedCharacter[];
  lines: AnnotatedLine[];
  /** 本次解析是否允许模型省略普通无情绪旁白（决定未返回非对白行的回填语义） */
  omitPlainNarrator?: boolean;
  /** 经主批次与定向补试后，仍未返回归属的对白行号 */
  omittedDialogueIndices?: number[];
  /** 精标模式下经主批次与定向补试后，仍漏返回的非手改行号（含旁白行） */
  omittedDetailedIndices?: number[];
  /** 精标模式下是否存在漏返回的非手改行（true 时章节不得标为已完成） */
  incompleteDetailed?: boolean;
  /** 是否存在漏标对白或精标漏行（true 时调用方应标为未完成/部分解析而非整章已完成） */
  partial?: boolean;
  /** 本地说话人归属校验逐行决策（仅内存诊断/证据链追溯，不落库） */
  guardDecisions?: ReadonlyMap<number, SpeakerGuardDecision>;
}

export interface LlmDeps {
  annotationRetry?: { scope: string; notify: (message: string) => void };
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

const GENDER_ALIASES: Readonly<Record<string, GenderTag>> = {
  male: 'male',
  man: 'male',
  boy: 'male',
  m: 'male',
  男: 'male',
  男性: 'male',
  男声: 'male',
  男孩: 'male',
  男生: 'male',
  男人: 'male',
  男子: 'male',
  少年男: 'male',
  female: 'female',
  woman: 'female',
  girl: 'female',
  f: 'female',
  女: 'female',
  女性: 'female',
  女声: 'female',
  女孩: 'female',
  女生: 'female',
  女人: 'female',
  女子: 'female',
  少女: 'female',
  child: 'child',
  kid: 'child',
  童: 'child',
  童声: 'child',
  儿童: 'child',
  小孩: 'child',
  neutral: 'neutral',
  unknown: 'neutral',
  中性: 'neutral',
  未知: 'neutral',
};

const AGE_ALIASES: Readonly<Record<string, AgeTag>> = {
  child: 'child',
  kid: 'child',
  童年: 'child',
  儿童: 'child',
  幼年: 'child',
  小孩: 'child',
  童声: 'child',
  teen: 'teen',
  teenager: 'teen',
  adolescent: 'teen',
  少年: 'teen',
  少女: 'teen',
  青少年: 'teen',
  高中生: 'teen',
  初中生: 'teen',
  学生: 'teen',
  youth: 'youth',
  young: 'youth',
  young_adult: 'youth',
  adult: 'youth',
  青年: 'youth',
  年轻: 'youth',
  成年: 'youth',
  middle: 'middle',
  middle_aged: 'middle',
  middleaged: 'middle',
  中年: 'middle',
  大叔: 'middle',
  阿姨: 'middle',
  elder: 'elder',
  elderly: 'elder',
  old: 'elder',
  senior: 'elder',
  老年: 'elder',
  老人: 'elder',
  老者: 'elder',
};

/** 归一化模型返回的性别字段，兼容大小写与常见中英文别名；非法值返回 undefined */
export function normalizeGender(raw: unknown): GenderTag | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return undefined;
  if (VALID_GENDER.includes(key as GenderTag)) return key as GenderTag;
  return GENDER_ALIASES[key];
}

/** 归一化模型返回的年龄段字段，兼容大小写与常见中英文别名；非法值返回 undefined */
export function normalizeAgeGroup(raw: unknown): AgeTag | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return undefined;
  if (VALID_AGE.includes(key as AgeTag)) return key as AgeTag;
  return AGE_ALIASES[key];
}

// ---------------------------------------------------------------------------
// 纯函数：JSON 容错提取
// ---------------------------------------------------------------------------

/** 剥离推理模型的 <think>/<reasoning> 思考块（含未闭合思考块），避免思考文本中的花括号干扰 JSON 解析 */
export function stripThinkingBlocks(text: string): { cleaned: string; hadThink: boolean } {
  let hadThink = false;
  let cleaned = text.replace(/<(?:think|reasoning)\b[^>]*>[\s\S]*?<\/(?:think|reasoning)>/gi, () => {
    hadThink = true;
    return '';
  });
  // 未闭合的思考块（例如被截断在思考阶段）：去掉从开标签到结尾的部分
  cleaned = cleaned.replace(/<(?:think|reasoning)\b[^>]*>[\s\S]*$/gi, () => {
    hadThink = true;
    return '';
  });
  return { cleaned: cleaned.trim(), hadThink };
}

function tryParseJsonCandidate(raw: string): Record<string, unknown> | null {
  const repaired = raw.trim().replace(/,\s*([}\]])/g, '$1');
  if (!repaired.startsWith('{') || !repaired.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(repaired);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 解析失败继续尝试其他候选块
  }
  return null;
}

/** 按 JSON 字符串语义扫描顶层花括号配对对象，避免正文/说明中的孤立花括号破坏截取 */
function scanBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function scoreAnnotationCandidate(obj: Record<string, unknown>): number {
  let score = 0;
  if (Array.isArray(obj.lines)) score += 2;
  if (Array.isArray(obj.characters)) score += 2;
  return score;
}

/**
 * 从 LLM 文本中容错提取 JSON 对象：
 * 1. 先剥离 <think>/<reasoning> 思考块
 * 2. 尝试所有 ```json 代码围栏
 * 3. 再做字符串感知的花括号配对扫描，优先返回含 characters/lines 的合法对象
 */
export function extractJsonObject(text: string): unknown | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const { cleaned } = stripThinkingBlocks(text);
  if (!cleaned) return null;

  const candidates: Record<string, unknown>[] = [];
  const pushCandidate = (raw: string): void => {
    const parsed = tryParseJsonCandidate(raw);
    if (parsed) candidates.push(parsed);
  };

  for (const match of cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const block = match[1]?.trim() ?? '';
    if (!block) continue;
    pushCandidate(block);
    if (candidates.length === 0) {
      for (const slice of scanBalancedJsonObjects(block)) pushCandidate(slice);
    }
  }

  if (candidates.length === 0) {
    for (const slice of scanBalancedJsonObjects(cleaned)) pushCandidate(slice);
  }

  if (candidates.length === 0) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) pushCandidate(cleaned.slice(start, end + 1));
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => scoreAnnotationCandidate(b) - scoreAnnotationCandidate(a));
  return candidates[0] ?? null;
}

// ---------------------------------------------------------------------------
// 纯函数：标注结果规整
// ---------------------------------------------------------------------------

/** 解析模型返回的行号（支持数字、"040"、"040:"，拒绝空串避免 Number("") === 0 误判） */
function parseLineIndex(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[:：]+$/, '').trim();
    if (/^\d+$/.test(cleaned)) return Number(cleaned);
  }
  return Number.NaN;
}

/** 占位标签不能进入角色库，也不能作为模型新角色的身份依据（已在 knownNames 中的角色始终保留）。 */
export function isUnknownSpeakerLabel(name: string, knownNames?: readonly string[]): boolean {
  return isHardUnknownSpeakerLabel(name, knownNames);
}

/** 校验并规整 LLM 标注：越界行号丢弃、未知名/空说话人回退旁白、去除非字符串 tag/hint */
export function normalizeAnnotation(
  raw: unknown,
  lineCount: number,
  knownNames: readonly string[],
): AnnotationResult {
  const root = (raw ?? {}) as { characters?: unknown; lines?: unknown };

  const characters: AnnotatedCharacter[] = [];
  if (Array.isArray(root.characters)) {
    for (const item of root.characters) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      if (!name || isUnknownSpeakerLabel(name, knownNames)) continue;
      const character: AnnotatedCharacter = { name };
      if (Array.isArray(c.aliases)) {
        character.aliases = c.aliases.filter((a): a is string => typeof a === 'string').map((a) => a.trim());
      }
      const gender = normalizeGender(c.gender);
      if (gender) character.gender = gender;
      const ageGroup = normalizeAgeGroup(c.ageGroup);
      if (ageGroup) character.ageGroup = ageGroup;
      if (typeof c.voiceDescription === 'string') character.voiceDescription = c.voiceDescription.trim();
      characters.push(character);
    }
  }

  const byIndex = new Map<number, AnnotatedLine>();
  if (Array.isArray(root.lines)) {
    for (const item of root.lines) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Record<string, unknown>;
      const rawIdx = l.i !== undefined ? l.i : l.index !== undefined ? l.index : l.line;
      const i = parseLineIndex(rawIdx);
      if (!Number.isInteger(i) || i < 0 || i >= lineCount) continue;
      const rawSpeaker =
        typeof l.speaker === 'string'
          ? l.speaker
          : typeof l.character === 'string'
            ? l.character
            : typeof l.role === 'string'
              ? l.role
              : '';
      let speaker = rawSpeaker.trim();
      if (!speaker || isUnknownSpeakerLabel(speaker, knownNames)) speaker = '旁白';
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

const GENDER_CN: Record<GenderTag, string> = {
  male: '男',
  female: '女',
  child: '童声',
  neutral: '中性',
};

const AGE_CN: Record<AgeTag, string> = {
  child: '童年',
  teen: '少年',
  youth: '青年',
  middle: '中年',
  elder: '老年',
};

function formatKnownCharacters(
  knownNames: readonly string[],
  knownCharacters?: readonly KnownCharacterHint[],
): string {
  if (knownCharacters && knownCharacters.length > 0) {
    return knownCharacters
      .map((c) => {
        const meta: string[] = [];
        if (c.gender) meta.push(GENDER_CN[c.gender]);
        if (c.ageGroup) meta.push(AGE_CN[c.ageGroup]);
        if (c.aliases && c.aliases.length > 0) meta.push(`别名:${c.aliases.slice(0, 3).join('/')}`);
        return meta.length > 0 ? `${c.name}(${meta.join(',')})` : c.name;
      })
      .join('、');
  }
  return knownNames.length ? knownNames.join('、') : '（无）';
}

export function buildAnnotationMessages(input: {
  lines: readonly string[];
  knownNames: readonly string[];
  knownCharacters?: readonly KnownCharacterHint[];
  detailedDirecting: boolean;
  startIndex?: number;
  /** 本批各行是否为对白（提供时在非精标模式启用「普通旁白可省略，对白必回」瘦身规则） */
  lineIsDialogue?: readonly boolean[];
  /** 本批各行是否已有用户手动归属说话人（已人工确认的行无需反复要求模型标注） */
  manualSpeakerFlags?: readonly boolean[];
  /** 前文只读参考句（仅用于代词指代消歧，绝不编行号） */
  contextLines?: readonly string[];
  /** 仅在格式错误重试时追加严格 JSON 提醒 */
  strictJsonReminder?: boolean;
}): ChatMessage[] {
  const base = input.startIndex ?? 0;
  const numbered = input.lines
    .map((text, i) => `${String(base + i).padStart(3, '0')}: ${text}`)
    .join('\n');
  const known = formatKnownCharacters(input.knownNames, input.knownCharacters);
  const omitPlainNarrator = !input.detailedDirecting && Array.isArray(input.lineIsDialogue);
  const dialogueIndices: string[] = [];
  if (input.lineIsDialogue) {
    for (let i = 0; i < input.lines.length; i += 1) {
      if (input.lineIsDialogue[i] && !input.manualSpeakerFlags?.[i]) {
        dialogueIndices.push(String(base + i).padStart(3, '0'));
      }
    }
  }
  const contextBlock =
    input.contextLines && input.contextLines.length > 0
      ? `前文只读参考（仅供判断代词指代，切勿输出这些内容的行号）：\n${input.contextLines
          .map((line) => `> ${line}`)
          .join('\n')}\n\n`
      : '';
  const system: ChatMessage = {
    role: 'system',
    content:
      '你是有声书剧本标注助手。只能返回单个合法 JSON 对象，绝不输出思考过程、Markdown 解释或回吐原文。' +
      '未知归属对白一律标为「旁白」，宁可归旁白也不要乱猜。' +
      '同姓不同人物（如父子、兄妹或同姓配角）不得合并为同一角色；仅在上下文确凿指代同一人时写入 aliases。' +
      '纯标点/纯拟声句（如「……」「？」）标 skip=true。' +
      (input.strictJsonReminder
        ? input.detailedDirecting
          ? '重要：上次输出未通过校验（或精标批次返回空 lines），请务必直接以 `{` 开头、`}` 结尾，并为本批每一行返回有效标注，不得返回空 lines 数组。'
          : '重要：上次输出未能解析为 JSON 或未命中本批行号，请务必直接以 `{` 开头、`}` 结尾，严格符合标准 JSON 语法并沿用原始行号。'
        : ''),
  };
  const directingRule = input.detailedDirecting
    ? '可为关键情绪句补充 tag（如 "(哽咽)"）与 hint（如 "压低声音"）。'
    : '默认模式：普通旁白不要填 tag/hint，仅对情绪强烈或关键对白填写，以免打断旁白批量合成长句。';
  // 精标与普通模式共用：明确「引号外是叙述」，避免「顾沉低声问：」这类说话引导句
  // 被因为句中出现人名而判给角色。精标模式会逐句回填旁白/对白，这条规则尤其关键。
  const narrationRule = '说话人判定：只有引号（“…”或「…」）内直接说出的话才是该角色的台词；引号外的环境、动作、神态、场景描写以及“……问：/……说：/……道：”这类说话引导句一律为旁白（speaker 填「旁白」），不得因为句中出现人名就判给该角色。若原文确为无引号对白体（如「角色：台词」或破折号对白），按原文的明确标记判断。';
  const lineTypeHint = Array.isArray(input.lineIsDialogue)
    ? `\n分句器预判（仅供参考，请以原文语义为准）：对白行号 ${dialogueIndices.join('、') || '无'}；其余行号为非对白（叙述）候选。`
    : '';
  const omitRule = omitPlainNarrator
    ? `为节省输出：普通无情绪且无需 skip 的非对白旁白行可省略（省略的非对白行会自动归为旁白）；${
        dialogueIndices.length > 0
          ? `以下对白行号必须全部输出归属：${dialogueIndices.join('、')}。`
          : '本批无引号对白，仅需输出出现角色、需归属的破折号对白或 skip=true 行。'
      }`
    : '';
  const enumRule =
    'characters 中 gender 必须从 "male"（男）/"female"（女）/"neutral"（未知或中性）中选取（男孩填 "male"、女孩填 "female"）；' +
    'ageGroup 必须从 "child"（童年）/"teen"（少年）/"youth"（青年）/"middle"（中年）/"elder"（老年）中选取。' +
    'characters.gender 记录角色全书常态性别；若遇灵魂互换/伪装等临时声线变化，不要改写角色全书性别，仅在该行 hint 中注明临时声线。';
  const exampleIdx = dialogueIndices.length > 0 ? Number(dialogueIndices[0]) : base;
  const lastIdx = base + Math.max(0, input.lines.length - 1);
  const user: ChatMessage = {
    role: 'user',
    content:
      `已有角色：${known}\n\n${contextBlock}请按行号对以下台词做归属标注：\n${numbered}\n\n` +
      `只返回形如 {"characters":[{"name":"顾念","aliases":["小念"],"gender":"female","ageGroup":"youth","voiceDescription":"清冷慵懒的年轻女声"}],` +
      `"lines":[{"i":${exampleIdx},"speaker":"顾念","tag":"(哽咽)","inlinetag":"[轻叹]","hint":"接电话，声音发颤","skip":false}]} 的 JSON；` +
      `${enumRule}` +
      `${narrationRule}${lineTypeHint}` +
      `tag 放段首情绪用括号 (风格) 如 (慵懒)/(哽咽)；inlinetag 放句中音频标签用方括号如 [叹气]/[轻笑]；hint 只放动作/语气（不要含标签）；` +
      `行号 i 必须沿用上面列表中的原始整数编号（范围 ${base}–${lastIdx}，切勿从 0 重新编号）；${directingRule}${omitRule}`,
  };
  return [system, user];
}

export interface ApplyLinesResult {
  lines: ScriptLine[];
  omittedDialogueCount: number;
}

/**
 * 将 AI 标注结果回填到章节台词（纯函数，可独立单测）。
 *
 * 严格区分四类情况：
 * 1. 用户手动改派过说话人（`manualSpeaker === true`）：始终保留人工说话人，仅按需合并标签。
 * 2. 模型显式返回了该行：按返回结果覆盖归属与标签。
 * 3. 启用了「省略普通旁白」且该行是非对白行：显式重置回 `narratorId` 并清掉旧脏 `inlineTag`，
 *    避免之前曾被错分给角色的旁白在重跑时永久留错。
 * 4. 模型漏返回了对白行：记入 `omittedDialogueCount`，不盲目抹掉既有说话人。
 */
export function applyAnnotationToLines(
  lines: readonly ScriptLine[],
  result: AnnotationResult,
  nameToId: ReadonlyMap<string, string | readonly string[]>,
  narratorId: string,
): ApplyLinesResult {
  const byIndex = new Map(result.lines.map((l) => [l.i, l]));
  let omittedDialogueCount = 0;

  const updated = lines.map((line, pos) => {
    const ann = byIndex.get(pos);
    if (line.manualSpeaker) {
      if (!ann) return line;
      return mergeAnnotationLine(line, ann, line.speakerId);
    }
    if (ann) {
      const speakerName = ann.speaker?.trim();
      const candidateIds = speakerName ? nameToId.get(speakerName) : undefined;
      const candidates = candidateIds === undefined
        ? []
        : typeof candidateIds === 'string'
          ? [candidateIds]
          : [...candidateIds];
      const speakerId = speakerName === '旁白'
        ? narratorId
        : !speakerName || candidates.length === 0
          ? line.speakerId
          : candidates.includes(line.speakerId)
            ? line.speakerId
            : candidates.length === 1
              ? candidates[0]
              : narratorId;
      return mergeAnnotationLine(line, ann, speakerId);
    }
    if (!line.isDialogue && result.omitPlainNarrator) {
      if (line.manualDirecting) return line;
      const next: ScriptLine = { ...line, speakerId: narratorId };
      delete next.inlineTag;
      return next;
    }
    if (line.isDialogue) omittedDialogueCount += 1;
    return line;
  });

  return { lines: updated, omittedDialogueCount };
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

export interface MatchVoiceOptions {
  /** 无克隆音色匹配且角色无明确性别时使用的预置音色（缺省 mimo_default） */
  defaultPresetVoice?: string;
  /** 全局默认克隆音色 ID（仅在 includeUnboundNarrator 时用于旁白） */
  defaultClonedVoiceId?: string;
  /** 是否一并为仍处于 system_tts 且未手改的旁白匹配在线 MiMo 音色 */
  includeUnboundNarrator?: boolean;
}

function presetFor(
  gender: GenderTag | undefined,
  age: AgeTag | undefined,
  fallbackPreset = 'mimo_default',
): string {
  if (gender === 'female') {
    return age === 'middle' || age === 'elder' ? '茉莉' : '冰糖';
  }
  if (gender === 'male') {
    return age === 'elder' ? '白桦' : '苏打';
  }
  if (gender === 'child') {
    return '冰糖';
  }
  return fallbackPreset || 'mimo_default';
}

function isGenderConflict(
  characterGender: GenderTag | undefined,
  voiceGender: GenderTag,
): boolean {
  if (!characterGender || characterGender === 'neutral' || voiceGender === 'neutral') return false;
  if (characterGender === 'male' && voiceGender === 'female') return true;
  if (characterGender === 'female' && voiceGender === 'male') return true;
  return false;
}

/**
 * 为角色匹配音色：
 * - 手动指定过音色的角色（`manualVoice === true`）优先保留，不被覆写
 * - 精确同名/别名 → 克隆音色（最高分）
 * - 属性打分前先排除明确性别冲突（男角不配女声，女角不配男声）
 * - 仍无匹配时按性别/年龄给同性别 MiMo 预置音色
 */
export function matchVoicesToCharacters(
  characters: readonly CharacterProfile[],
  clonedVoices: readonly ClonedVoice[],
  options: MatchVoiceOptions = {},
): CharacterVoiceMatch[] {
  const out: CharacterVoiceMatch[] = [];
  const fallbackPreset = options.defaultPresetVoice?.trim() || 'mimo_default';

  for (const character of characters) {
    if (character.manualVoice) continue;

    if (character.isNarrator) {
      if (!options.includeUnboundNarrator || character.engine !== 'system_tts') continue;
      const preferredClone = options.defaultClonedVoiceId
        ? clonedVoices.find((v) => v.id === options.defaultClonedVoiceId)
        : undefined;
      if (preferredClone) {
        out.push({
          characterId: character.id,
          characterName: character.name,
          engine: 'mimo_clone',
          clonedVoiceId: preferredClone.id,
          score: 100,
          reason: '旁白绑定全局默认克隆音色',
        });
      } else {
        out.push({
          characterId: character.id,
          characterName: character.name,
          engine: 'mimo_preset',
          presetVoice: fallbackPreset,
          score: 50,
          reason: '旁白绑定 MiMo 预置音色',
        });
      }
      continue;
    }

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

    // 2) 属性打分（排除明确性别冲突，防止男角因年龄/标签重合被分到女声）
    let best: ClonedVoice | null = null;
    let bestScore = 0;
    for (const voice of clonedVoices) {
      if (isGenderConflict(character.gender, voice.gender)) continue;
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

    // 3) 同性别预置音色兜底
    const presetVoice = presetFor(character.gender, character.ageGroup, fallbackPreset);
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
  /** 内部用：标注层允许把 finish_reason="length" 且 content 为空交由上层折半拆批 */
  allowEmptyOnLength?: boolean;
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
/** 端点+模型的自适应安全批大小上限：遇 length 截断后记住折半结果，避免后续批次反复撞墙 */
const adaptiveBatchCaps = new Map<string, number>();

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

/** 测试用：清空能力与批大小缓存 */
export function resetLlmCapabilitiesForTest(): void {
  unsupportedParams.clear();
  adaptiveBatchCaps.clear();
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

interface LlmChatDetailedResult {
  content: string;
  finishReason: string;
  contentType: 'string' | 'array' | 'empty';
  hasReasoning: boolean;
}

function extractMessageContent(raw: unknown): {
  content: string;
  contentType: 'string' | 'array' | 'empty';
} {
  if (typeof raw === 'string') {
    return { content: raw, contentType: raw.trim() ? 'string' : 'empty' };
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const part of raw) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (part && typeof part === 'object') {
        const record = part as { type?: unknown; text?: unknown };
        if (typeof record.text === 'string' && record.type !== 'reasoning' && record.type !== 'thinking') {
          parts.push(record.text);
        }
      }
    }
    const joined = parts.join('');
    return { content: joined, contentType: joined.trim() ? 'array' : 'empty' };
  }
  return { content: '', contentType: 'empty' };
}

/** 内部调用：保留 finish_reason 与内容形态供批处理诊断与截断折半 */
async function llmChatDetailed(
  settings: LlmSettings,
  messages: readonly ChatMessage[],
  deps: LlmDeps = {},
  options: LlmCallOptions = {},
): Promise<LlmChatDetailedResult> {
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
  const request = {
      url,
      method: 'POST' as const,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body,
      signal: options.signal,
  };
  const transport = deps.transport ?? defaultHttpTransport;
  const policy = deps.annotationRetry;
  const response = policy
    ? await requestAnnotation(request, transport, policy.scope, policy.notify)
    : await httpRequest(request, transport);
  if (response.status !== 200) {
    const info = extractLlmErrorInfo(response.text);
    const detail = info.message;
    if (response.status === 400) {
      // 降级只有「重试成功」才写入能力缓存：
      // 上下文超长等普通 400 重试同样会失败，不能因此永久关掉 JSON 模式。
      if (!skipTemperature && rejectsParam(info, 'temperature')) {
        const result = await llmChatDetailed(settings, messages, deps, {
          ...options,
          omitTemperature: true,
        });
        markUnsupported(capKey, 'temperature');
        return result;
      }
      // 仅当错误明确指向 response_format / json_object 时才降级，避免无关 400 误判
      if (wantJson && rejectsParam(info, 'json')) {
        const result = await llmChatDetailed(settings, messages, deps, { ...options, json: false });
        markUnsupported(capKey, 'json');
        return result;
      }
    }
    logDiag('error', 'llm.http_error', {
      model: settings.model,
      status: response.status,
      param: info.param || undefined,
      code: info.code || undefined,
      parsed: info.parsed,
    });
    throw new LlmApiError(
      `LLM 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      response.status,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    logDiag('error', 'llm.non_json_body', {
      model: settings.model,
      status: response.status,
      length: response.text.length,
    });
    throw new LlmApiError('LLM 返回非 JSON 响应体', 200);
  }
  const choice = (
    parsed as {
      choices?: Array<{
        finish_reason?: unknown;
        message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
      }>;
    }
  )?.choices?.[0];
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : '';
  const hasReasoning = Boolean(choice?.message?.reasoning_content || choice?.message?.reasoning);
  const { content, contentType } = extractMessageContent(choice?.message?.content);
  if (!content.trim()) {
    // 推理模型在思考阶段耗尽输出配额时，常返回 finish_reason="length" 且 content 为空：
    // 若调用方支持折半拆批（如 annotateChapter），交由上层按截断处理而非直接判空失败。
    if (options.allowEmptyOnLength && finishReason === 'length') {
      return { content: '', finishReason, contentType, hasReasoning };
    }
    logDiag('error', 'llm.empty_content', {
      model: settings.model,
      finishReason: finishReason || 'unknown',
      contentType,
      hasReasoning,
    });
    throw new LlmApiError('LLM 返回内容为空', 200);
  }
  return { content, finishReason, contentType, hasReasoning };
}

/** 调用 OpenAI 兼容 /chat/completions，返回 assistant.content */
export async function llmChat(
  settings: LlmSettings,
  messages: readonly ChatMessage[],
  deps: LlmDeps = {},
  options: LlmCallOptions = {},
): Promise<string> {
  const result = await llmChatDetailed(settings, messages, deps, options);
  return result.content;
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
  knownCharacters?: readonly KnownCharacterHint[];
  /** 与 lines 等长，标记每行是否为对白（用于开启非精标模式旁白瘦身与漏行检测） */
  lineIsDialogue?: readonly boolean[];
  /** 与 lines 等长，标记每行是否已由用户手动指定说话人（人工已确认的行不计入漏标也不重复补试） */
  manualSpeakerFlags?: readonly boolean[];
  detailedDirecting: boolean;
  signal?: AbortSignal;
  /** 每批句数，默认 80；遇截断自动折半重试 */
  batchSize?: number;
  onBatchProgress?: (done: number, total: number) => void;
}

const MIN_SPLIT_BATCH_SIZE = 10;
const MAX_SPLIT_DEPTH = 3;
const CONTEXT_WINDOW_LINES = 3;
const BACKFILL_CHUNK_SIZE = 20;
const MAX_BACKFILL_CALLS = 2;

/** 校验提取出的 JSON 具备合法标注结构（必须包含 lines 数组，拒绝空对象 `{}`） */
function isValidAnnotationSchema(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return Array.isArray(obj.lines);
}

/** 提取首条 line 对象的纯 ASCII 字段名用于诊断日志（不含任何正文、角色名或值） */
function extractSampleLineKeys(rawObj: unknown): string | undefined {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return undefined;
  const lines = (rawObj as { lines?: unknown }).lines;
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  const first = lines.find((item) => item && typeof item === 'object' && !Array.isArray(item));
  if (!first || typeof first !== 'object') return undefined;
  const keys = Object.keys(first as Record<string, unknown>)
    .filter((k) => /^[a-zA-Z0-9_]{1,20}$/.test(k))
    .slice(0, 6);
  return keys.length > 0 ? keys.join(',') : undefined;
}

/** 构造针对漏标行（普通模式漏对白 / 精标模式漏任意行）的定向补试 Prompt（仅送漏标行及其邻近只读上文） */
function buildBackfillMessages(input: {
  allLines: readonly string[];
  missingIndices: readonly number[];
  knownNames: readonly string[];
  knownCharacters?: readonly KnownCharacterHint[];
  detailedDirecting?: boolean;
}): ChatMessage[] {
  const known = formatKnownCharacters(input.knownNames, input.knownCharacters);
  const blocks: string[] = [];
  for (const idx of input.missingIndices) {
    const prev = idx > 0 ? input.allLines[idx - 1] : '';
    const curr = input.allLines[idx] ?? '';
    const next = idx + 1 < input.allLines.length ? input.allLines[idx + 1] : '';
    const snippet: string[] = [];
    if (prev) snippet.push(`> 上文: ${prev}`);
    snippet.push(`${String(idx).padStart(3, '0')}: ${curr}`);
    if (next) snippet.push(`> 下文: ${next}`);
    blocks.push(snippet.join('\n'));
  }
  const required = input.missingIndices.map((i) => String(i).padStart(3, '0')).join('、');
  const scopeLabel = input.detailedDirecting ? '以下精标台词/旁白行' : '以下对白行';
  const formatHint = input.detailedDirecting
    ? '返回格式：{"characters":[...],"lines":[{"i":行号,"speaker":"角色名或旁白","tag":"可选","hint":"可选"}]}（平淡句可省略 tag/hint，但每一行号必须返回对象）；'
    : '返回格式：{"characters":[...],"lines":[{"i":行号,"speaker":"角色名"}]}；';
  return [
    {
      role: 'system',
      content:
        `你是有声书剧本标注助手。${scopeLabel}在上一轮遗漏，请严格返回单个合法 JSON 对象补齐每一行的归属` +
        `${input.detailedDirecting ? '与可选情绪标签' : ''}。` +
        '未知归属填「旁白」，绝不遗漏指定行号，绝不输出解释文字。',
    },
    {
      role: 'user',
      content:
        `已有角色：${known}\n\n${scopeLabel}号必须全部返回（${required}）：\n${blocks.join('\n\n')}\n\n` +
        `${formatHint}` +
        `characters 中 gender 仅用 "male"/"female"/"neutral"，ageGroup 仅用 "child"/"teen"/"youth"/"middle"/"elder"。`,
    },
  ];
}

/**
 * 解析一章（按 ~80 句分批，保留全局行号；前批新角色名透传后批，避免角色名分裂）。
 *
 * 容错与诊断原则：
 * - 失败时仅记录可诊断元信息（finish_reason/内容类型/长度/批次/错误类别），绝不记书稿、思考内容或 Key。
 * - 明确截断（含推理耗尽导致 finish_reason === 'length' 且 content 为空）时限次折半重试，
 *   并按「端点 + 模型」记住安全批大小上限，避免后续批次重复撞墙。
 * - 校验 JSON 标注结构（拒绝 `{}` 等缺 `lines` 数组的空对象），对漏标对白做限次定向补试；
 *   仍有漏标时标记 `partial: true` 与 `omittedDialogueIndices`，绝不虚标整章已完成。
 * - 绝不因单次 JSON/格式失败关闭 `response_format`。
 */
export async function annotateChapter(
  settings: LlmSettings,
  input: AnnotateChapterInput,
  deps: LlmDeps = {},
): Promise<AnnotationResult> {
  const url = llmEndpoint(settings.baseUrl);
  const capKey = capabilityKey(settings.model, url);
  // 精标模式会逐句输出旁白 tag/hint，响应体积约为普通模式的 2 倍：
  // 单独记录精标/普通两种模式的安全批上限，且精标默认 40 句起跑，避免每次多撞两次截断墙。
  const batchCapKey = `${capKey}|${input.detailedDirecting ? 'detail' : 'lite'}`;
  const defaultBatchSize = input.detailedDirecting ? 40 : 80;
  const explicitBatch = input.batchSize != null ? Math.max(1, input.batchSize) : null;
  const omitPlainNarrator = !input.detailedDirecting && Array.isArray(input.lineIsDialogue);
  const known = [...input.knownNames];
  const knownChars: KnownCharacterHint[] = (input.knownCharacters ?? []).map((c) => ({ ...c }));
  const merged: AnnotationResult = {
    characters: [],
    lines: [],
    omitPlainNarrator,
    omittedDialogueIndices: [],
    omittedDetailedIndices: [],
    incompleteDetailed: false,
    partial: false,
  };
  const seenChar = new Set<string>();
  const lineByIndex = new Map<number, AnnotatedLine>();

  const registerKnown = (c: AnnotatedCharacter): void => {
    if (!seenChar.has(c.name)) {
      seenChar.add(c.name);
      merged.characters.push(c);
    }
    if (!known.includes(c.name)) known.push(c.name);
    if (!knownChars.some((k) => k.name === c.name)) {
      knownChars.push({
        name: c.name,
        aliases: c.aliases,
        gender: c.gender,
        ageGroup: c.ageGroup,
      });
    }
  };

  const acceptBatchResult = (res: AnnotationResult, start: number, end: number): void => {
    for (const c of res.characters) registerKnown(c);
    for (const l of res.lines) {
      if (l.i >= start && l.i < end) {
        lineByIndex.set(l.i, l);
        if (l.speaker !== '旁白' && !known.includes(l.speaker)) {
          known.push(l.speaker);
          if (!knownChars.some((k) => k.name === l.speaker)) knownChars.push({ name: l.speaker });
        }
      }
    }
  };

  const recordSafeBatchCap = (failedSize: number): void => {
    const nextCap = Math.max(MIN_SPLIT_BATCH_SIZE, Math.floor(failedSize / 2));
    const prevCap = adaptiveBatchCaps.get(batchCapKey);
    if (prevCap === undefined || nextCap < prevCap) {
      adaptiveBatchCaps.set(batchCapKey, nextCap);
    }
  };

  const processBatch = async (
    start: number,
    end: number,
    depth: number,
    formatRetried: boolean,
  ): Promise<void> => {
    const slice = input.lines.slice(start, end);
    const sliceIsDialogue = input.lineIsDialogue?.slice(start, end);
    const sliceManual = input.manualSpeakerFlags?.slice(start, end);
    const batchDialogueCount = sliceIsDialogue
      ? sliceIsDialogue.filter((isDlg, idx) => isDlg && !sliceManual?.[idx]).length
      : 0;
    const contextLines =
      start > 0 ? input.lines.slice(Math.max(0, start - CONTEXT_WINDOW_LINES), start) : undefined;

    const messages = buildAnnotationMessages({
      lines: slice,
      knownNames: known,
      knownCharacters: knownChars.length > 0 ? knownChars : undefined,
      lineIsDialogue: sliceIsDialogue,
      manualSpeakerFlags: sliceManual,
      contextLines,
      detailedDirecting: input.detailedDirecting,
      startIndex: start,
      strictJsonReminder: formatRetried,
    });

    const response = await llmChatDetailed(settings, messages, deps, {
      json: true,
      temperature: 0.1,
      signal: input.signal,
      allowEmptyOnLength: true,
    });
    const { hadThink } = stripThinkingBlocks(response.content);
    const truncated = response.finishReason === 'length';
    const rawObj = truncated ? null : extractJsonObject(response.content);
    const validSchema = rawObj !== null && isValidAnnotationSchema(rawObj);
    const normalized = validSchema ? normalizeAnnotation(rawObj, input.lines.length, known) : null;

    const inRangeLinesCount = normalized
      ? normalized.lines.filter((l) => l.i >= start && l.i < end).length
      : 0;
    // 若模型回传了非本批范围的行号（例如误从 0 重编号或回吐上一批旧行号），
    // 绝不盲目平移以免把上一批角色张冠李戴贴到本批；走严格重试 + 定向对白补试，仍无归属则保留原说话人并标部分解析。
    const allOutOfRange =
      normalized !== null && normalized.lines.length > 0 && inRangeLinesCount === 0;

    // 精标模式（omitPlainNarrator === false）要求逐句返回旁白/对白标注：
    // 非空批次若返回 0 条本批有效行（例如纯旁白章返回 `{"lines":[]}`），绝不能视作成功完成。
    const emptyDetailedBatch =
      input.detailedDirecting &&
      slice.length > 0 &&
      normalized !== null &&
      normalized.lines.length === 0;

    // 校验有待归属对白的批次不能返回 0 条对白（防止 `{"lines":[]}` 把有对白的批次静默当成功）
    const returnedBatchDialogues =
      normalized && sliceIsDialogue
        ? normalized.lines.filter(
            (l) =>
              l.i >= start &&
              l.i < end &&
              Boolean(sliceIsDialogue[l.i - start]) &&
              !Boolean(sliceManual?.[l.i - start]),
          ).length
        : 0;
    const droppedAllDialogues =
      normalized !== null && batchDialogueCount > 0 && returnedBatchDialogues === 0;

    if (!normalized || droppedAllDialogues || allOutOfRange || emptyDetailedBatch) {
      const errorKind = truncated
        ? response.content.trim()
          ? 'truncated'
          : 'truncated_empty'
        : rawObj === null
          ? 'invalid_json'
          : !validSchema
            ? 'invalid_schema'
            : allOutOfRange
              ? 'out_of_range_indices'
              : emptyDetailedBatch
                ? 'empty_detailed_batch'
                : 'missing_dialogues';

      const rawLinesCount =
        rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj) && Array.isArray((rawObj as { lines?: unknown }).lines)
          ? ((rawObj as { lines: unknown[] }).lines.length)
          : 0;
      const normalizedLinesCount = normalized?.lines.length ?? 0;
      const minLineIndex =
        normalized && normalized.lines.length > 0 ? normalized.lines[0].i : undefined;
      const maxLineIndex =
        normalized && normalized.lines.length > 0
          ? normalized.lines[normalized.lines.length - 1].i
          : undefined;

      logDiag('warn', 'ai.annotate.parse_failed', {
        model: settings.model,
        finishReason: response.finishReason || 'unknown',
        contentType: response.contentType,
        contentLength: response.content.length,
        hasThinkTag: hadThink,
        hasReasoning: response.hasReasoning,
        batchStart: start,
        batchSize: slice.length,
        batchDialogueCount,
        rawLinesCount,
        normalizedLinesCount,
        inRangeLinesCount,
        minLineIndex,
        maxLineIndex,
        sampleLineKeys: extractSampleLineKeys(rawObj),
        depth,
        formatRetried,
        errorKind,
      });

      // 明确截断（含推理耗尽空 content）：记安全批上限并限次折半重试
      if (truncated && slice.length > MIN_SPLIT_BATCH_SIZE && depth < MAX_SPLIT_DEPTH) {
        recordSafeBatchCap(slice.length);
        const mid = start + Math.ceil(slice.length / 2);
        await processBatch(start, mid, depth + 1, false);
        await processBatch(mid, end, depth + 1, false);
        return;
      }

      // 格式错 / 空 `{}` / 全漏对白：先同批严格提醒重试 1 次（保留 response_format）
      if (!truncated && !formatRetried) {
        await processBatch(start, end, depth, true);
        return;
      }

      // 重试仍失败且批次较大：限次折半一次
      if (!truncated && slice.length > MIN_SPLIT_BATCH_SIZE * 2 && depth < 1) {
        const mid = start + Math.ceil(slice.length / 2);
        await processBatch(start, mid, depth + 1, false);
        await processBatch(mid, end, depth + 1, false);
        return;
      }

      // 仅对白全漏、行号越批或精标整批空回包（但返回了合法结构）：
      // 限次重试耗尽后允许保留原数据并进入后续逐行覆盖率检查/定向补试；
      // acceptBatchResult 严格过滤非 [start, end) 行，绝不把错位行号贴到本批。
      if ((droppedAllDialogues || allOutOfRange || emptyDetailedBatch) && normalized) {
        acceptBatchResult(normalized, start, end);
        return;
      }

      throw new LlmApiError(
        truncated
          ? 'AI 输出因长度被截断，拆批重试后仍不完整，请更换支持更长输出的模型'
          : 'AI 返回无法解析为有效标注 JSON，请重试、切换模型或在设置页导出诊断日志',
        200,
      );
    }

    acceptBatchResult(normalized, start, end);
  };

  let cursor = 0;
  while (cursor < input.lines.length) {
    const step = explicitBatch ?? (adaptiveBatchCaps.get(batchCapKey) ?? defaultBatchSize);
    const end = Math.min(input.lines.length, cursor + Math.max(1, step));
    await processBatch(cursor, end, 0, false);
    cursor = end;
    input.onBatchProgress?.(cursor, input.lines.length);
  }

  // 覆盖率检查与限次定向补试（最多 2 轮 × 20 句）：
  // - 精标模式（detailedDirecting === true）：检查全章所有非手改行（含旁白行），允许某行无 tag/hint 但不可整行漏返回；
  //   补试后仍有漏行则记 omittedDetailedIndices + incompleteDetailed + partial，绝不把只返部分旁白的章节标完成。
  // - 普通模式（detailedDirecting === false）：仅检查未人工确认的对白行，纯旁白章合法返回空 lines。
  const runBackfillFor = async (missingIndices: readonly number[]): Promise<void> => {
    let calls = 0;
    for (
      let offset = 0;
      offset < missingIndices.length && calls < MAX_BACKFILL_CALLS;
      offset += BACKFILL_CHUNK_SIZE
    ) {
      calls += 1;
      const chunk = missingIndices.slice(offset, offset + BACKFILL_CHUNK_SIZE);
      const wanted = new Set(chunk);
      try {
        const messages = buildBackfillMessages({
          allLines: input.lines,
          missingIndices: chunk,
          knownNames: known,
          knownCharacters: knownChars.length > 0 ? knownChars : undefined,
          detailedDirecting: input.detailedDirecting,
        });
        const response = await llmChatDetailed(settings, messages, deps, {
          json: true,
          temperature: 0.1,
          signal: input.signal,
          allowEmptyOnLength: true,
        });
        const obj = response.finishReason === 'length' ? null : extractJsonObject(response.content);
        if (obj && isValidAnnotationSchema(obj)) {
          const res = normalizeAnnotation(obj, input.lines.length, known);
          for (const c of res.characters) registerKnown(c);
          for (const l of res.lines) {
            if (wanted.has(l.i)) {
              lineByIndex.set(l.i, l);
              if (l.speaker !== '旁白' && !known.includes(l.speaker)) {
                known.push(l.speaker);
                if (!knownChars.some((k) => k.name === l.speaker)) knownChars.push({ name: l.speaker });
              }
            }
          }
        }
      } catch (error) {
        if (input.signal?.aborted) throw error;
        logDiag('warn', 'ai.annotate.backfill_failed', {
          model: settings.model,
          chunkSize: chunk.length,
        });
      }
    }
  };

  if (input.detailedDirecting) {
    const collectMissingDetailed = (): number[] => {
      const missing: number[] = [];
      for (let i = 0; i < input.lines.length; i += 1) {
        if (!input.manualSpeakerFlags?.[i] && !lineByIndex.has(i)) {
          missing.push(i);
        }
      }
      return missing;
    };

    const initialMissing = collectMissingDetailed();
    if (initialMissing.length > 0) {
      await runBackfillFor(initialMissing);
    }

    const remainingDetailed = collectMissingDetailed();
    const remainingDialogues = input.lineIsDialogue
      ? remainingDetailed.filter((i) => Boolean(input.lineIsDialogue?.[i]))
      : [];
    merged.omittedDetailedIndices = remainingDetailed;
    merged.omittedDialogueIndices = remainingDialogues;
    merged.incompleteDetailed = remainingDetailed.length > 0;
    merged.partial = remainingDetailed.length > 0;
    if (remainingDetailed.length > 0) {
      logDiag('info', 'ai.annotate.omitted_detailed', {
        model: settings.model,
        count: remainingDetailed.length,
        dialogueCount: remainingDialogues.length,
        totalLines: input.lines.length,
      });
    }
  } else if (input.lineIsDialogue) {
    const collectMissingDialogues = (): number[] => {
      const missing: number[] = [];
      for (let i = 0; i < input.lines.length; i += 1) {
        if (input.lineIsDialogue?.[i] && !input.manualSpeakerFlags?.[i] && !lineByIndex.has(i)) {
          missing.push(i);
        }
      }
      return missing;
    };

    const initialMissing = collectMissingDialogues();
    if (initialMissing.length > 0) {
      await runBackfillFor(initialMissing);
    }

    const remainingMissing = collectMissingDialogues();
    merged.omittedDialogueIndices = remainingMissing;
    merged.partial = remainingMissing.length > 0;
    if (remainingMissing.length > 0) {
      logDiag('info', 'ai.annotate.omitted_dialogue', {
        model: settings.model,
        count: remainingMissing.length,
        totalLines: input.lines.length,
      });
    }
  }

  merged.lines = [...lineByIndex.values()].sort((a, b) => a.i - b.i);
  if (Array.isArray(input.lineIsDialogue)) {
    const chapterLines = input.lines.map((text, index) => ({
      index,
      text,
      isDialogue: Boolean(input.lineIsDialogue?.[index]),
      manualSpeaker: Boolean(input.manualSpeakerFlags?.[index]),
    }));
    const guarded = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: merged.lines,
      annotatedCharacters: merged.characters,
      knownNames: input.knownNames,
    });
    merged.lines = guarded.lines;
    merged.characters = guarded.characters;
    merged.guardDecisions = guarded.decisions;
  }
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
