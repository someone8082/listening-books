/**
 * 结构化有声书剧本导入（纯 TypeScript，无 DOM / 无存储依赖）
 *
 * 支持两种范式（自动探测，命中率 <40% 则回退普通小说解析）：
 *  1. v4 精细化：`001 | [角色] (情绪,动作)正文 | 配音指导`
 *  2. 标准剧本：`[角色] (可选情绪)正文`
 *
 * 字段映射：
 *  - `[角色]` → 归并去重生成 CharacterProfile（`[旁白]` 归 NARRATOR_ID；同名克隆音色自动绑定 mimo_clone，否则离线）
 *  - `(情绪,动作)` → ScriptLine.styleTag
 *  - `| 配音指导` → ScriptLine.directingHint
 *  - `[音效]` / 配音指导 === '跳过' / 纯标点行 → ScriptLine.skip = true
 * 不改动 ScriptLine 既有语义，仅新增可选 skip 字段。
 */

import type {
  AgeTag,
  Book,
  Chapter,
  CharacterProfile,
  ClonedVoice,
  GenderTag,
  ScriptLine,
} from '../types/models';
import { NARRATOR_ID } from '../types/models';

export interface ScriptCharacterHint {
  name: string;
  gender?: GenderTag;
  ageGroup?: AgeTag;
  presetVoice?: string;
  voiceDescription?: string;
}

export interface ParsedScriptLine {
  text: string;
  speakerName: string;
  styleTag?: string;
  directingHint?: string;
  skip?: boolean;
}

export interface ParsedScriptChapter {
  title: string;
  lines: ParsedScriptLine[];
}

export interface ParsedScript {
  format: 'v4' | 'standard';
  chapters: ParsedScriptChapter[];
  characters: ScriptCharacterHint[];
}

/** 无章节标题的长剧本兜底：单「正文」章超 ~3500 字时按 ~3000 字切「第 N 部分」 */
function splitOversizeChapter(chapters: ParsedScriptChapter[]): ParsedScriptChapter[] {
  if (chapters.length !== 1) return chapters;
  const only = chapters[0];
  if (only.title !== '正文') return chapters;
  const total = only.lines.reduce((sum, line) => sum + line.text.length, 0);
  if (total <= 3500) return chapters;

  const parts: ParsedScriptChapter[] = [];
  let bucket: ParsedScriptLine[] = [];
  let bucketChars = 0;
  let partNo = 1;
  for (const line of only.lines) {
    if (bucket.length > 0 && bucketChars + line.text.length > 3000) {
      parts.push({ title: `第 ${partNo} 部分`, lines: bucket });
      partNo += 1;
      bucket = [];
      bucketChars = 0;
    }
    bucket.push(line);
    bucketChars += line.text.length;
  }
  if (bucket.length > 0) parts.push({ title: `第 ${partNo} 部分`, lines: bucket });
  return parts.length > 1 ? parts : chapters;
}

const PUNCT_ONLY = /^[\s\p{P}\p{S}]+$/u;
const CHAPTER_TITLE = /^第[零一二三四五六七八九十百千万两0-9]+[章节回卷部篇集]/;
const BRACKET_SPEAKER = /^[\[［]([^\]］]+)[\]］]\s*(.*)$/;
const LEADING_TAG = /^[（(]([^）)]*)[）)]\s*(.*)$/;
const LEADING_INDEX = /^\d+\s*[|｜]\s*/;

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** 拆出末尾的「| 配音指导」（全/半角竖线均可，取最后一个） */
function splitDirectingHint(input: string): { body: string; hint?: string } {
  const idx = Math.max(input.lastIndexOf('|'), input.lastIndexOf('｜'));
  if (idx > 0) {
    const hint = input.slice(idx + 1).trim();
    if (hint) return { body: input.slice(0, idx).trim(), hint };
  }
  return { body: input.trim(), hint: undefined };
}

/** 解析单行剧本；无法识别返回 null */
export function parseScriptLine(raw: string): ParsedScriptLine | null {
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(LEADING_INDEX, '');
  const { body, hint } = splitDirectingHint(s);
  let rest = body;
  let speakerName = '旁白';

  const spk = rest.match(BRACKET_SPEAKER);
  if (spk) {
    speakerName = spk[1].trim();
    rest = (spk[2] ?? '').trim();
  }

  let styleTag: string | undefined;
  const tag = rest.match(LEADING_TAG);
  if (tag) {
    const inner = tag[1].trim();
    styleTag = inner ? `(${inner})` : undefined;
    rest = (tag[2] ?? '').trim();
  }

  const text = rest.trim();
  if (!text && !styleTag) return null;

  const skip =
    speakerName === '音效' || hint === '跳过' || (text.length > 0 && PUNCT_ONLY.test(text));

  return { text, speakerName, styleTag, directingHint: hint, skip };
}

/** 头部 `# 角色：名字 | 性别 | 年龄 | 预置音色 | 语气描述` 注释 → 角色提示 */
function parseHintComment(raw: string, hints: Map<string, ScriptCharacterHint>): void {
  const body = raw.replace(/^#+\s*/, '').trim();
  const matched = body.match(/^(?:角色|char|character)\s*[:：]\s*(.+)$/i);
  if (!matched) return;
  const parts = matched[1].split(/[|｜]/).map((p) => p.trim());
  const name = parts[0];
  if (!name) return;
  const hint: ScriptCharacterHint = { name };
  const gender = parts[1]?.toLowerCase();
  if (gender === 'male' || gender === 'female' || gender === 'child' || gender === 'neutral') {
    hint.gender = gender;
  }
  const age = parts[2]?.toLowerCase();
  if (age === 'child' || age === 'teen' || age === 'youth' || age === 'middle' || age === 'elder') {
    hint.ageGroup = age;
  }
  if (parts[3]) hint.presetVoice = parts[3];
  if (parts[4]) hint.voiceDescription = parts.slice(4).join(' | ');
  hints.set(name, hint);
}

/** 自动探测是否为结构化剧本；否则返回 null（走普通小说解析） */
export function detectScriptFormat(rawText: string): 'v4' | 'standard' | null {
  const lines = normalizeNewlines(rawText).split('\n');
  let total = 0;
  let matched = 0;
  let hasBar = false;
  for (const raw of lines) {
    const s = raw.trim();
    if (!s || s.startsWith('#')) continue;
    total += 1;
    const probe = s.replace(LEADING_INDEX, '');
    if (probe.includes('|') || probe.includes('｜')) hasBar = true;
    if (BRACKET_SPEAKER.test(probe)) matched += 1;
  }
  if (total === 0) return null;
  // 命中率不足 40% 视为普通小说（避免把少量方括号正文误判为剧本）
  if (matched / total < 0.4) return null;
  return hasBar ? 'v4' : 'standard';
}

/** 解析整篇结构化剧本 */
export function parseScriptContent(rawText: string): ParsedScript {
  const lines = normalizeNewlines(rawText).split('\n');
  const chapters: ParsedScriptChapter[] = [];
  const hints = new Map<string, ScriptCharacterHint>();
  let current: ParsedScriptChapter | null = null;

  const ensureChapter = (): ParsedScriptChapter => {
    if (!current) {
      current = { title: '正文', lines: [] };
      chapters.push(current);
    }
    return current;
  };

  for (const raw of lines) {
    const s = raw.trim();
    if (!s) continue;
    if (s.startsWith('#')) {
      parseHintComment(s, hints);
      continue;
    }
    const titleProbe = s.replace(/^[\[［]旁白[\]］]\s*/, '');
    if (CHAPTER_TITLE.test(titleProbe)) {
      current = { title: titleProbe.slice(0, 40).trim(), lines: [] };
      chapters.push(current);
      continue;
    }
    const parsed = parseScriptLine(s);
    if (!parsed) continue;
    ensureChapter().lines.push(parsed);
  }

  const normalizedChapters = splitOversizeChapter(chapters);

  // 收集角色名（排除旁白 / 音效）
  const names = new Set<string>();
  for (const chapter of normalizedChapters) {
    for (const line of chapter.lines) {
      if (line.speakerName && line.speakerName !== '旁白' && line.speakerName !== '音效') {
        names.add(line.speakerName);
      }
    }
  }
  const characters: ScriptCharacterHint[] = [...names].map(
    (name) => hints.get(name) ?? { name },
  );

  return { format: detectScriptFormat(rawText) ?? 'standard', chapters: normalizedChapters, characters };
}

export interface BuildScriptBookOptions {
  bookId: string;
  now: number;
  clonedVoices?: ReadonlyArray<Pick<ClonedVoice, 'id' | 'name'>>;
  /** 全局默认克隆音色：旁白无同名音色时继承它 */
  globalDefaultClonedVoiceId?: string;
}

function inferScriptBookTitle(fileName: string | undefined, parsed: ParsedScript): string {
  const fromFile = (fileName ?? '').replace(/\.[^.]+$/, '').replace(/[（(【\[].*$/, '').trim();
  if (fromFile) return fromFile;
  const first = parsed.chapters.find((c) => c.title && c.title !== '正文');
  return first?.title ?? '未命名剧本';
}

/** 由结构化剧本构建 Book + Chapters + Characters（含旁白），可直接落库 */
export function buildScriptBook(
  rawText: string,
  fileName: string | undefined,
  options: BuildScriptBookOptions,
): { book: Book; chapters: Chapter[]; characters: CharacterProfile[] } {
  const parsed = parseScriptContent(rawText);
  const { bookId, now } = options;
  const cloned = options.clonedVoices ?? [];
  const narratorVoice =
    cloned.find((v) => v.name.trim() === '旁白') ??
    cloned.find((v) => v.id === options.globalDefaultClonedVoiceId);

  const characters: CharacterProfile[] = [];
  const byName = new Map<string, CharacterProfile>();

  const narrator: CharacterProfile = {
    id: `${bookId}:narrator`,
    bookId,
    name: '旁白',
    aliases: [],
    isNarrator: true,
    colorIndex: 0,
    engine: narratorVoice ? 'mimo_clone' : 'system_tts',
    clonedVoiceId: narratorVoice?.id,
    voiceDescription: '',
    sentenceCount: 0,
  };
  characters.push(narrator);
  byName.set('旁白', narrator);

  let colorSeq = 0;
  const ensureCharacter = (name: string): CharacterProfile => {
    const existing = byName.get(name);
    if (existing) return existing;
    const hint = parsed.characters.find((c) => c.name === name);
    const sameNameVoice = cloned.find((v) => v.name.trim() === name);
    colorSeq += 1;
    const profile: CharacterProfile = {
      id: `${bookId}:char:${characters.length}`,
      bookId,
      name,
      aliases: [],
      isNarrator: false,
    colorIndex: ((colorSeq - 1) % 5) + 1,
      gender: hint?.gender,
      ageGroup: hint?.ageGroup,
      engine: sameNameVoice ? 'mimo_clone' : hint?.presetVoice ? 'mimo_preset' : 'system_tts',
      clonedVoiceId: sameNameVoice?.id,
      presetVoice: hint?.presetVoice,
      voiceDescription: hint?.voiceDescription ?? '',
      sentenceCount: 0,
    };
    characters.push(profile);
    byName.set(name, profile);
    return profile;
  };

  const chapters: Chapter[] = parsed.chapters.map((pc, ci) => {
    const id = `${bookId}:${ci}`;
    const lines: ScriptLine[] = [];
    for (const pl of pc.lines) {
      let speakerId = NARRATOR_ID;
      const isEffect = pl.speakerName === '音效';
      if (!isEffect && pl.speakerName !== '旁白') {
        speakerId = ensureCharacter(pl.speakerName).id;
      }
      const index = lines.length;
      lines.push({
        id: `${id}:L${index}`,
        index,
        text: pl.text,
        isDialogue: !isEffect && pl.speakerName !== '旁白',
        speakerId,
        styleTag: pl.styleTag,
        directingHint: pl.directingHint,
        skip: pl.skip ? true : undefined,
      });
    }
    const charCount = lines.reduce((sum, l) => sum + l.text.length, 0);
    return { id, bookId, index: ci, title: pc.title, charCount, lines };
  });

  for (const character of characters) {
    character.sentenceCount = chapters.reduce(
      (sum, chapter) =>
        sum +
        chapter.lines.filter((l) => {
          if (l.skip) return false;
          return character.isNarrator ? l.speakerId === NARRATOR_ID : l.speakerId === character.id;
        }).length,
      0,
    );
  }

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  const totalLines = chapters.reduce((sum, c) => sum + c.lines.length, 0);

  const book: Book = {
    id: bookId,
    title: inferScriptBookTitle(fileName, parsed),
    importedAt: now,
    chapterCount: chapters.length,
    totalChars,
    totalLines,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
  };

  return { book, chapters, characters };
}
