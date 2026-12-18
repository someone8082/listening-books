/**
 * TXT 小说解析核心（纯 TypeScript，无 DOM / 无框架依赖）
 *
 * 职责：
 * 1. 字节解码（UTF-8 严格优先，失败回退 GBK）与 BOM / 换行归一化
 * 2. 章节识别与兜底切分
 * 3. 段落 → 旁白 / 对白拆分 → 超长句切分 → ScriptLine
 *
 * 规格依据：设计规格书 §3.1
 */

import { NARRATOR_ID, UNKNOWN_SPEAKER_ID, type ScriptLine } from '../types/models';

export type TextEncoding = 'utf-8' | 'gbk';

export interface DecodedText {
  text: string;
  encoding: TextEncoding;
  hadBom: boolean;
}

export interface ParsedChapter {
  index: number;
  title: string;
  content: string;
  charCount: number;
}

/** 章节标题识别：按行首匹配，避免把正文误判为标题 */
const CHAPTER_TITLE_PATTERNS: readonly RegExp[] = [
  /^第\s*[零一二三四五六七八九十百千万两0-9]+\s*[章节回卷部篇集]/,
  /^chapter\s*\d+/i,
  /^序[章言]?(?=\s|$|[:：、.·—–-])/,
  /^楔子(?=\s|$|[:：、.·—–-])/,
  /^引子(?=\s|$|[:：、.·—–-])/,
  /^尾声(?=\s|$|[:：、.·—–-])/,
  /^番外(?=\s|$|[:：、.·—–-])/,
];

/** 标题行长度上限：超过视为正文 */
const MAX_TITLE_LENGTH = 60;
/** 首个章节标题之前的内容达到该字数才单独成「前言」章 */
export const PREFACE_MIN_CHARS = 24;
/** 兜底切分的目标单章字数 */
export const FALLBACK_CHAPTER_CHARS = 3000;
/** 单句 TTS 文本长度上限 */
export const MAX_LINE_LENGTH = 180;

/** 统计有效字数（去除空白） */
export function countChars(text: string): number {
  return text.replace(/\s/g, '').length;
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function stripBom(bytes: Uint8Array): { bytes: Uint8Array; hadBom: boolean } {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { bytes: bytes.subarray(3), hadBom: true };
  }
  return { bytes, hadBom: false };
}

/**
 * 解码 TXT 字节流：先 UTF-8 严格解码，抛错则回退 GBK。
 * 若环境不支持 GBK 解码器，退化为容错 UTF-8，保证不崩溃。
 */
export function decodeTxtBuffer(buffer: ArrayBuffer): DecodedText {
  const { bytes, hadBom } = stripBom(new Uint8Array(buffer));

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: normalizeNewlines(text), encoding: 'utf-8', hadBom };
  } catch {
    try {
      const text = new TextDecoder('gbk').decode(bytes);
      return { text: normalizeNewlines(text), encoding: 'gbk', hadBom };
    } catch {
      const text = new TextDecoder('utf-8').decode(bytes);
      return { text: normalizeNewlines(text), encoding: 'utf-8', hadBom };
    }
  }
}

export function isChapterTitle(line: string): boolean {
  if (!line || line.length > MAX_TITLE_LENGTH) return false;
  return CHAPTER_TITLE_PATTERNS.some((re) => re.test(line));
}

function makeChapter(index: number, title: string, content: string): ParsedChapter {
  const trimmed = content.trim();
  return { index, title, content: trimmed, charCount: countChars(trimmed) };
}

/**
 * 分章：命中章节标题则按标题切分；全文无标题时按 ~3000 字在段落边界切分。
 */
export function splitChapters(text: string): ParsedChapter[] {
  const normalized = normalizeNewlines(text).trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const hits: Array<{ lineIndex: number; title: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const candidate = (lines[i] ?? '').trim();
    if (candidate && isChapterTitle(candidate)) {
      hits.push({ lineIndex: i, title: candidate });
    }
  }

  if (hits.length === 0) return fallbackSplit(normalized);

  const chapters: ParsedChapter[] = [];

  const firstHit = hits[0];
  if (firstHit) {
    const preface = lines.slice(0, firstHit.lineIndex).join('\n').trim();
    // 首页书名/作者等短信息不单独成章
    if (countChars(preface) >= PREFACE_MIN_CHARS) {
      chapters.push(makeChapter(0, '前言', preface));
    }
  }

  hits.forEach((hit, i) => {
    const nextHit = hits[i + 1];
    const endLine = nextHit ? nextHit.lineIndex : lines.length;
    const body = lines.slice(hit.lineIndex + 1, endLine).join('\n');
    const chapter = makeChapter(chapters.length, hit.title, body);
    // 连续标题（如「第二卷」紧跟「第一章」）允许保留空章，避免后续索引错乱
    chapters.push(chapter);
  });

  return chapters;
}

/** 无章节标题时的兜底切分：按段落边界聚合到目标字数 */
export function fallbackSplit(text: string, targetChars = FALLBACK_CHAPTER_CHARS): ParsedChapter[] {
  const paragraphs = normalizeNewlines(text)
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paragraphs.length === 0) return [];

  const chapters: ParsedChapter[] = [];
  let buffer: string[] = [];
  let bufferChars = 0;

  const flush = (): void => {
    if (buffer.length === 0) return;
    const content = buffer.join('\n\n');
    chapters.push(makeChapter(chapters.length, `第 ${chapters.length + 1} 部分`, content));
    buffer = [];
    bufferChars = 0;
  };

  for (const paragraph of paragraphs) {
    const len = countChars(paragraph);
    if (bufferChars > 0 && bufferChars + len > targetChars) flush();
    buffer.push(paragraph);
    bufferChars += len;
  }
  flush();

  return chapters;
}

interface Segment {
  text: string;
  isDialogue: boolean;
}

/**
 * 顶层对白引号：仅识别真正表示「人物开口说话」的成对引号。
 * 『』 在中文网文里更多用于书名强调或嵌套引语（如 『山海经』），
 * 若当作顶层对白会把专有名词拆成独立句子并误切成角色台词，故不参与顶层拆分；
 * 出现在 「」/“” 内部时按普通字符原样保留。
 */
const QUOTE_PAIRS: ReadonlyArray<{ open: string; close: string }> = [
  { open: '“', close: '”' },
  { open: '「', close: '」' },
];

/**
 * 段落内拆分旁白 / 对白片段，自动剥离成对中文引号；
 * 未闭合引号按对白宽容处理，避免丢字。
 */
export function splitParagraphSegments(paragraph: string): Segment[] {
  const segments: Segment[] = [];
  let buffer = '';
  let activePair: { open: string; close: string } | null = null;

  const push = (raw: string, isDialogue: boolean): void => {
    const text = raw.trim();
    if (text) segments.push({ text, isDialogue });
  };

  for (const ch of paragraph) {
    if (activePair) {
      if (ch === activePair.close) {
        push(buffer, true);
        buffer = '';
        activePair = null;
      } else {
        buffer += ch;
      }
      continue;
    }

    const pair = QUOTE_PAIRS.find((p) => p.open === ch);
    if (pair) {
      push(buffer, false);
      buffer = '';
      activePair = pair;
      continue;
    }

    if (ch === '"' || ch === '＂') {
      push(buffer, false);
      buffer = '';
      activePair = { open: ch, close: ch === '＂' ? '＂' : '"' };
      continue;
    }

    buffer += ch;
  }

  push(buffer, activePair !== null);
  return segments;
}

/** 按句末标点切句，超长片段再做硬切，保证每句不超过 maxLen */
export function splitLongText(text: string, maxLen = MAX_LINE_LENGTH): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (countChars(trimmed) <= maxLen) return [trimmed];

  const pieces = trimmed.match(/[^。！？；!?;]*[。！？；!?;]?/g) ?? [];
  const result: string[] = [];
  let buffer = '';

  const hardSplit = (chunk: string): void => {
    let rest = chunk;
    while (rest.length > maxLen) {
      result.push(rest.slice(0, maxLen));
      rest = rest.slice(maxLen);
    }
    buffer = rest;
  };

  for (const rawPiece of pieces) {
    const piece = rawPiece.trim();
    if (!piece) continue;

    const candidate = buffer + piece;
    if (candidate.length <= maxLen) {
      buffer = candidate;
      continue;
    }

    if (buffer) {
      result.push(buffer);
      buffer = '';
    }

    if (piece.length > maxLen) {
      hardSplit(piece);
    } else {
      buffer = piece;
    }
  }

  if (buffer.trim()) result.push(buffer.trim());
  return result;
}

/**
 * 将一章正文转为剧本句子序列。
 * 旁白 → speakerId = 'narrator'；对白 → speakerId = 'unknown'（待 AI 解析或用户绑定）
 */
export function buildScriptLines(
  chapterId: string,
  content: string,
  maxLen = MAX_LINE_LENGTH,
): ScriptLine[] {
  const paragraphs = normalizeNewlines(content)
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const lines: ScriptLine[] = [];

  for (const paragraph of paragraphs) {
    for (const segment of splitParagraphSegments(paragraph)) {
      for (const piece of splitLongText(segment.text, maxLen)) {
        const text = piece.trim();
        if (!text) continue;
        const index = lines.length;
        lines.push({
          id: `${chapterId}:L${index}`,
          index,
          text,
          isDialogue: segment.isDialogue,
          speakerId: segment.isDialogue ? UNKNOWN_SPEAKER_ID : NARRATOR_ID,
        });
      }
    }
  }

  return lines;
}

/** 由文件名推断书名（去掉扩展名与常见后缀噪音） */
export function inferBookTitle(fileName: string | undefined, chapters: ParsedChapter[]): string {
  const fromFile = (fileName ?? '')
    .replace(/\.[^.]+$/, '')
    .replace(/[（(【\[][^)）】\]]*[)）】\]]\s*$/, '')
    .trim();
  if (fromFile) return fromFile;

  const firstTitled = chapters.find((c) => c.title !== '前言' && !/^第\s*\d+\s*部分$/.test(c.title));
  if (firstTitled) return firstTitled.title;
  return '未命名小说';
}

/** 解析入口：纯文本 → 章节列表 */
export function parseTxtContent(rawText: string): { chapters: ParsedChapter[] } {
  const normalized = normalizeNewlines(rawText);
  const chapters = splitChapters(normalized);
  return { chapters };
}

// ---------------------------------------------------------------------------
// 内置示例小说（2 章 · 旁白 + 3 位人物，覆盖多种引号与超长句）
// ---------------------------------------------------------------------------

export const SAMPLE_BOOK_TITLE = '灯下长街（示例）';

export const SAMPLE_BOOK_TEXT = `第一章 夜市初遇

长街的夜市在落雨之后才真正热闹起来。青石板上浮着一层薄薄的水光，摊子前的白炽灯把水汽照成一片暖黄的雾。阿棠把最后一盏灯笼挂上木架，指尖沾了些灯油，她在围裙上擦了擦，抬头看见一个人影停在摊前。

“姑娘，这副字怎么卖？”那人个子很高，帽檐压得很低，声音却意外地温和。

阿棠没有立刻答话。她看的是他脚边那只旧木箱，箱角磨得发白，锁扣上缠着一圈褪色的红绳。

「十文。」她终于说，「若是喜欢那个‘归’字，二十文。」

老陶从隔壁的葱油饼摊上探出头来，笑得很响：“阿棠，你这价开得比灯还亮堂。”

“卖字的不兴讲价。”阿棠淡淡回了一句，转身去扶梯子。

摊子最里头坐着小满，一个瘦得像竹枝的男孩，正把『山海经』的插页一张张摊在膝头。他忽然抬头说：“姐姐，那句话又不亮了。”

阿棠顺着他指的方向看过去。那盏挂在最外面的灯笼，纸面上写着四个字——照亮归途。灯芯明明灭灭，笔画便跟着一明一暗，像有人在很远的地方喘气。

她怔了一会儿，才轻声说：「该换灯芯了。」

那一晚收摊时，高个子的男人又回来了。他没有买字，只把那只旧木箱放在摊子上，箱盖裂着一条缝，里面整整齐齐码着几十张信纸。「替我写一封信，」他说，「写给一个已经看不到的人。」

第二章 灯影里的信

雨又下起来了。阿棠把摊子往屋檐下挪了半尺，雨水顺着瓦当串成一道断断续续的线。老陶送来两块刚出锅的饼，饼油把纸袋浸出深色的圆点，他一边擦手一边劝她早点收摊，说这条街上的灯，数她这盏最晚灭，也数她这盏最费油。

阿棠摇头，说还有一封信没写完。

她写得很慢。那个男人要写的话不多，只说了三句：家里的桂花今年开了，西屋的窗修好了，孙儿会叫人了。阿棠把这三句翻来覆去地写，写废了七张纸，每一张都揉成一团塞进袖口——她总觉得，写给再也收不到信的人，字迹本身就该诚实一些，不能有一笔敷衍。

小满趴在桌边看，忽然问：“姐姐，人走了以后，真的还能收到信吗？”

“收不到的。”阿棠说。

“那为什么还要写？”

她停下笔，看着灯纸上那几个被火苗照亮又被阴影吞没的字，过了很久才回答：「因为写的人还活着。」

屋檐下的雨声忽然大了。高个子的男人不知何时站在灯影之外，帽檐上的水一滴一滴落下来。他没有上前，也没有催，只等阿棠把最后一张信纸折好，装进旧木箱。

临走时他从怀里摸出一枚铜钱，放在灯笼下面，说了句谢谢，声音轻得像怕惊动什么。铜钱在湿漉漉的青石板上转了两圈，正面朝上——是一枚已经不再通行的旧钱。

老陶凑过来看了半天，嘟囔说这钱现在连半块饼都换不到。阿棠却把它拾起来，用那圈褪色的红绳穿好，挂在了灯笼的挂钩上。

那一夜，长街的灯一直亮到很晚。小满睡在摊子后面的竹椅上，老陶打着哈欠收完了最后一张饼。阿棠坐在灯下，把那只旧木箱摆在膝上，一封一封地数里面的信——她不知道这些信要寄到哪里，也不知道它们会不会在某一天被另一盏灯照亮。

她只知道，灯还得有人点着。
`;
