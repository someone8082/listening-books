/**
 * 导入服务：把原始文本组装为可持久化的 Book + Chapter 实体。
 * 与 IndexedDB 解耦，依赖以参数注入，便于确定性单测。
 */

import type { Book, Chapter, CharacterProfile, ClonedVoice, ScriptLine } from '../types/models';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../types/models';
import {
  buildScriptLines,
  countChars,
  decodeTxtBuffer,
  inferBookTitle,
  parseTxtContent,
} from './txtParser';
import { buildScriptBook, detectScriptFormat } from './scriptParser';

export interface ImportDeps {
  newBookId: () => string;
  now: () => number;
}

export const defaultImportDeps: ImportDeps = {
  newBookId: () =>
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `book-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  now: () => Date.now(),
};

export interface ImportResult {
  book: Book;
  chapters: Chapter[];
  /** 结构化剧本导入自动生成的角色（含旁白）；普通小说解析时为 undefined */
  characters?: CharacterProfile[];
  encoding: string;
  hadBom: boolean;
}

/** 由已解码文本构建书籍实体 */
export function buildBookFromText(
  rawText: string,
  fileName: string | undefined,
  deps: ImportDeps = defaultImportDeps,
): Omit<ImportResult, 'encoding' | 'hadBom'> {
  const { chapters: parsed } = parseTxtContent(rawText);

  if (parsed.length === 0) {
    throw new Error('没有解析到任何内容，请确认文件不是空白文本。');
  }

  const bookId = deps.newBookId();
  const chapters: Chapter[] = parsed.map((parsedChapter) => {
    const id = `${bookId}:${parsedChapter.index}`;
    return {
      id,
      bookId,
      index: parsedChapter.index,
      title: parsedChapter.title,
      charCount: parsedChapter.charCount,
      lines: buildScriptLines(id, parsedChapter.content),
    };
  });

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  const totalLines = chapters.reduce((sum, c) => sum + c.lines.length, 0);

  const book: Book = {
    id: bookId,
    title: inferBookTitle(fileName, parsed),
    importedAt: deps.now(),
    chapterCount: chapters.length,
    totalChars,
    totalLines,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
  };

  return { book, chapters };
}

/**
 * 从文件字节导入（浏览器入口）。
 * 自动探测结构化剧本范式：命中则走剧本解析（自动建角色），否则走普通小说解析。
 */
export function buildBookFromBuffer(
  buffer: ArrayBuffer,
  fileName: string | undefined,
  deps: ImportDeps = defaultImportDeps,
  clonedVoices: ReadonlyArray<Pick<ClonedVoice, 'id' | 'name'>> = [],
  globalDefaultClonedVoiceId?: string,
): ImportResult {
  const decoded = decodeTxtBuffer(buffer);
  if (detectScriptFormat(decoded.text)) {
    const built = buildScriptBook(decoded.text, fileName, {
      bookId: deps.newBookId(),
      now: deps.now(),
      clonedVoices,
      globalDefaultClonedVoiceId,
    });
    return { ...built, encoding: decoded.encoding, hadBom: decoded.hadBom };
  }
  const built = buildBookFromText(decoded.text, fileName, deps);
  return { ...built, encoding: decoded.encoding, hadBom: decoded.hadBom };
}

/** 统计一章内的说话人集合（旁白 + 未知 + 已绑定角色） */
export function collectSpeakerIds(chapters: Chapter[]): string[] {
  const set = new Set<string>();
  for (const chapter of chapters) {
    for (const line of chapter.lines) set.add(line.speakerId);
  }
  return [...set];
}

/** 已识别角色数（不含旁白与未知角色） */
export function countNamedCharacters(lines: ScriptLine[]): number {
  const set = new Set<string>();
  for (const line of lines) {
    if (line.speakerId !== NARRATOR_ID && line.speakerId !== UNKNOWN_SPEAKER_ID) set.add(line.speakerId);
  }
  return set.size;
}

export { countChars };
