/**
 * 导入服务：把原始文本组装为可持久化的 Book + Chapter 实体。
 * 与 IndexedDB 解耦，依赖以参数注入，便于确定性单测。
 */

import type { Book, Chapter, CharacterProfile, ClonedVoice, ScriptLine } from '../types/models';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../types/models';
import {
  FALLBACK_CHAPTER_CHARS,
  PREFACE_MIN_CHARS,
  buildScriptLines,
  countChars,
  decodeTxtBuffer,
  fallbackSplit,
  inferBookTitle,
  isChapterTitle,
  normalizeNewlines,
  parseTxtContent,
  type ParsedChapter,
  type TextEncoding,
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

export const STREAM_IMPORT_CHUNK_BYTES = 256 * 1024;
const STREAM_SCRIPT_DETECT_LIMIT_BYTES = 4 * 1024 * 1024;

export interface StreamImportOptions {
  chunkSizeBytes?: number;
  batchSize?: number;
  deps?: ImportDeps;
  clonedVoices?: ReadonlyArray<Pick<ClonedVoice, 'id' | 'name'>>;
  globalDefaultClonedVoiceId?: string;
  /** 分批写入回调：每攒够 batchSize 章立即落盘，避免百万字长文同时驻留全部章节 */
  onChapterBatch?: (chapters: Chapter[]) => Promise<void> | void;
  /** 进度回调（已读取字节 / 总字节） */
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  /** 中途失败时的孤儿章节清理回调（确保失败后 0 残留） */
  onAbortCleanup?: (bookId: string) => Promise<void> | void;
}

export interface StreamImportResult {
  book: Book;
  /** 若未提供 onChapterBatch，则返回完整章节列表；分批落盘时为空数组 */
  chapters: Chapter[];
  characters?: CharacterProfile[];
  encoding: TextEncoding;
  hadBom: boolean;
}

async function detectBlobEncodingStreaming(
  blob: Blob,
  chunkSize: number,
): Promise<{ encoding: TextEncoding; hadBom: boolean }> {
  const total = blob.size;
  let hadBom = false;
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (let offset = 0; offset < total; offset += chunkSize) {
      const slice = blob.slice(offset, Math.min(total, offset + chunkSize));
      let bytes = new Uint8Array(await slice.arrayBuffer());
      if (offset === 0 && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        hadBom = true;
        bytes = bytes.subarray(3);
      }
      utf8Decoder.decode(bytes, { stream: offset + chunkSize < total });
    }
    utf8Decoder.decode();
    return { encoding: 'utf-8', hadBom };
  } catch {
    return { encoding: 'gbk', hadBom };
  }
}

function createStreamDecoder(encoding: TextEncoding): TextDecoder {
  if (encoding === 'gbk') {
    try {
      return new TextDecoder('gbk');
    } catch {
      return new TextDecoder('utf-8');
    }
  }
  return new TextDecoder('utf-8');
}

/**
 * 分块流式 TXT 导入（M4）：
 * - 按 256 KB 分块读取 + TextDecoder({ stream: true }) 解码（保证 UTF-8 / GBK 跨块多字节字符不断裂）
 * - 按章切分、按批写入 IndexedDB（默认每 20 章一批），全部写完再提交 Book，失败自动清理孤儿章节
 * - 结果与全量 buildBookFromBuffer 在章节数、标题、总字数、句序列上严格一致
 */
export async function streamImportBookFromBlob(
  blob: Blob,
  fileName: string | undefined,
  options: StreamImportOptions = {},
): Promise<StreamImportResult> {
  if (blob.size === 0) {
    throw new Error('文件为空，请换一个有效的 TXT 文件');
  }

  const chunkSize = Math.max(1024, options.chunkSizeBytes ?? STREAM_IMPORT_CHUNK_BYTES);
  const batchSize = Math.max(1, options.batchSize ?? 20);
  const deps = options.deps ?? defaultImportDeps;
  const bookId = deps.newBookId();
  const { encoding, hadBom } = await detectBlobEncodingStreaming(blob, chunkSize);

  // 小/中型文件先检查是否为结构化剧本格式（命中则沿用既有剧本解析以自动建角色）
  if (blob.size <= STREAM_SCRIPT_DETECT_LIMIT_BYTES) {
    const headBytes = new Uint8Array(await blob.slice(0, Math.min(blob.size, 32 * 1024)).arrayBuffer());
    const sampleBytes = hadBom && headBytes.length >= 3 ? headBytes.subarray(3) : headBytes;
    const headText = normalizeNewlines(createStreamDecoder(encoding).decode(sampleBytes));
    if (detectScriptFormat(headText)) {
      const fullBuffer = await blob.arrayBuffer();
      const built = buildBookFromBuffer(
        fullBuffer,
        fileName,
        deps,
        options.clonedVoices ?? [],
        options.globalDefaultClonedVoiceId,
      );
      if (options.onChapterBatch) {
        try {
          for (let i = 0; i < built.chapters.length; i += batchSize) {
            await options.onChapterBatch(built.chapters.slice(i, i + batchSize));
          }
          options.onProgress?.(blob.size, blob.size);
          return {
            book: built.book,
            chapters: [],
            characters: built.characters,
            encoding: encoding,
            hadBom,
          };
        } catch (err) {
          await options.onAbortCleanup?.(built.book.id);
          throw err;
        }
      }
      options.onProgress?.(blob.size, blob.size);
      return {
        book: built.book,
        chapters: built.chapters,
        characters: built.characters,
        encoding,
        hadBom,
      };
    }
  }

  const decoder = createStreamDecoder(encoding);
  const collectedChapters: Chapter[] = [];
  const sampleMetaForTitle: ParsedChapter[] = [];
  let pendingBatch: Chapter[] = [];
  let chapterCount = 0;
  let totalChars = 0;
  let totalLines = 0;

  let sawAnyTitle = false;
  let currentTitle: string | null = null;
  let currentLines: string[] = [];
  let prefaceLines: string[] = [];
  let trailingCarry = '';

  const flushBatch = async (): Promise<void> => {
    if (pendingBatch.length === 0) return;
    const batch = pendingBatch;
    pendingBatch = [];
    if (options.onChapterBatch) {
      await options.onChapterBatch(batch);
    } else {
      collectedChapters.push(...batch);
    }
  };

  const emitChapter = async (title: string, rawBody: string): Promise<void> => {
    const index = chapterCount;
    const trimmed = rawBody.trim();
    const charCount = countChars(trimmed);
    const id = `${bookId}:${index}`;
    const lines = buildScriptLines(id, trimmed);
    const chapter: Chapter = {
      id,
      bookId,
      index,
      title,
      charCount,
      lines,
    };
    chapterCount += 1;
    totalChars += charCount;
    totalLines += lines.length;
    if (sampleMetaForTitle.length < 3) {
      sampleMetaForTitle.push({ index, title, content: '', charCount });
    }
    pendingBatch.push(chapter);
    if (pendingBatch.length >= batchSize) {
      await flushBatch();
    }
  };

  const handlePhysicalLine = async (rawLine: string): Promise<void> => {
    const candidate = rawLine.trim();
    if (candidate && isChapterTitle(candidate)) {
      if (!sawAnyTitle) {
        sawAnyTitle = true;
        const preface = prefaceLines.join('\n').trim();
        prefaceLines = [];
        if (countChars(preface) >= PREFACE_MIN_CHARS) {
          await emitChapter('前言', preface);
        }
      } else if (currentTitle !== null) {
        await emitChapter(currentTitle, currentLines.join('\n'));
      }
      currentTitle = candidate;
      currentLines = [];
      return;
    }

    if (!sawAnyTitle) {
      prefaceLines.push(rawLine);
    } else {
      currentLines.push(rawLine);
    }
  };

  try {
    const totalBytes = blob.size;
    let pendingCr = false;

    for (let offset = 0; offset < totalBytes; offset += chunkSize) {
      const end = Math.min(totalBytes, offset + chunkSize);
      const isLast = end >= totalBytes;
      let bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      if (offset === 0 && hadBom && bytes.length >= 3) {
        bytes = bytes.subarray(3);
      }
      let decoded = decoder.decode(bytes, { stream: !isLast });
      if (pendingCr) {
        if (decoded.startsWith('\n')) decoded = decoded.slice(1);
        pendingCr = false;
      }
      if (!isLast && decoded.endsWith('\r')) {
        pendingCr = true;
        decoded = decoded.slice(0, -1) + '\n';
      }
      decoded = normalizeNewlines(decoded);

      const combined = trailingCarry + decoded;
      const parts = combined.split('\n');
      trailingCarry = parts.pop() ?? '';
      for (const line of parts) {
        await handlePhysicalLine(line);
      }
      options.onProgress?.(end, totalBytes);
    }

    const tail = normalizeNewlines(decoder.decode());
    const finalCombined = trailingCarry + tail;
    if (finalCombined.length > 0) {
      for (const line of finalCombined.split('\n')) {
        await handlePhysicalLine(line);
      }
    }

    if (sawAnyTitle) {
      if (currentTitle !== null) {
        await emitChapter(currentTitle, currentLines.join('\n'));
      }
    } else {
      const fullUnheaded = prefaceLines.join('\n').trim();
      prefaceLines = [];
      if (fullUnheaded) {
        const fallbackChapters = fallbackSplit(fullUnheaded, FALLBACK_CHAPTER_CHARS);
        for (const ch of fallbackChapters) {
          await emitChapter(ch.title, ch.content);
        }
      }
    }

    await flushBatch();

    if (chapterCount === 0) {
      throw new Error('没有解析到任何内容，请确认文件不是空白文本。');
    }

    const book: Book = {
      id: bookId,
      title: inferBookTitle(fileName, sampleMetaForTitle),
      importedAt: deps.now(),
      chapterCount,
      totalChars,
      totalLines,
      lastChapterIndex: 0,
      lastLineIndex: 0,
      castMode: 'multi',
      aiParsedChapters: 0,
    };

    return {
      book,
      chapters: collectedChapters,
      encoding,
      hadBom,
    };
  } catch (err) {
    await options.onAbortCleanup?.(bookId);
    throw err;
  }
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
