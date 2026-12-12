/**
 * 连续同说话人短句合并（纯函数，无 DOM / 无状态）
 *
 * 目的：把「相邻、同说话人、同解析音色、无独立 styleTag/directingHint」的短句
 * 合并成一个「合成段（segment）」，一次请求合成整段音频，从而把旁白等
 * 碎句的请求量降低 60%–75%（小米 MiMo 每次克隆请求都要重传参考音频，代价高）。
 *
 * 边界：不改动 ScriptLine 存储模型；仅播放 / 预取 / 导出层使用本模块。
 * 剧本 UI 仍按原句显示，播放时按各句字符数占比把音频位置映射回「当前高亮句」。
 */

import type { ScriptLine } from '../types/models';

export interface LineSegment {
  /** 段内第一句在章节 lines 数组中的下标（含） */
  startIndex: number;
  /** 段内最后一句下标（含） */
  endIndex: number;
  lines: ScriptLine[];
  /** 送入合成引擎的整段文本（各句按标点自然拼接） */
  text: string;
  /** 每句字符数，用于把音频播放比例映射回具体行 */
  charCounts: number[];
  totalChars: number;
}

/** 合并键：返回「相同且非空」的相邻行才能合并；返回空串表示该行独占一段 */
export type CoalesceKey = (line: ScriptLine, index: number) => string;

export interface CoalesceOptions {
  /** 单个合并段的目标字数上限（超过就不再加句） */
  maxChars?: number;
}

export const DEFAULT_SEGMENT_MAX_CHARS = 240;

/** 判断一段文本末尾是否已是停顿/句末标点（决定拼接时是否补逗号） */
const TRAILING_PAUSE = /[。！？!?…；;，,、：:”’”"』」》】）)>\s]$/;

/** 把多句按标点自然拼接成一段朗读文本（不改语义，只补必要停顿） */
export function joinForSpeech(parts: readonly string[]): string {
  let out = '';
  for (const raw of parts) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!out) {
      out = piece;
      continue;
    }
    out += (TRAILING_PAUSE.test(out) ? '' : '，') + piece;
  }
  return out;
}

/**
 * 将整章 lines 按合并键切成连续的段，覆盖 [0, lines.length) 全部行。
 * 不满足合并条件（键为空 / 带 styleTag / 带 directingHint）的行各自成单句段。
 */
export function coalesceLines(
  lines: readonly ScriptLine[],
  keyOf: CoalesceKey,
  options: CoalesceOptions = {},
): LineSegment[] {
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_SEGMENT_MAX_CHARS);
  const segments: LineSegment[] = [];

  let runKey: string | null = null;
  let runIndices: number[] = [];
  let runChars = 0;

  const flush = (): void => {
    if (runIndices.length === 0) return;
    const segLines = runIndices.map((i) => lines[i]);
    const charCounts = segLines.map((l) => l.text.length);
    segments.push({
      startIndex: runIndices[0],
      endIndex: runIndices[runIndices.length - 1],
      lines: segLines,
      text: joinForSpeech(segLines.map((l) => l.text)),
      charCounts,
      totalChars: charCounts.reduce((a, b) => a + b, 0),
    });
    runIndices = [];
    runChars = 0;
    runKey = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const rawKey = keyOf(line, i) || '';
    const mergeable =
      rawKey.length > 0 && !line.styleTag && !line.directingHint && line.text.trim().length > 0;
    const len = line.text.length;

    if (mergeable && runIndices.length > 0 && runKey === rawKey && runChars + len <= maxChars) {
      runIndices.push(i);
      runChars += len;
      continue;
    }

    flush();
    runKey = mergeable ? rawKey : null;
    runIndices = [i];
    runChars = len;
  }

  flush();
  return segments;
}

/** 找到包含指定行下标的段；找不到返回 -1 */
export function segmentIndexOf(segments: readonly LineSegment[], lineIndex: number): number {
  for (let s = 0; s < segments.length; s += 1) {
    if (lineIndex >= segments[s].startIndex && lineIndex <= segments[s].endIndex) return s;
  }
  return -1;
}

/** 某行在某段内的「字符起点比例」[0,1)，用于从该句中途开始播放 */
export function lineStartRatio(segment: LineSegment, lineIndex: number): number {
  const rel = lineIndex - segment.startIndex;
  if (rel <= 0 || segment.totalChars <= 0) return 0;
  let sum = 0;
  for (let k = 0; k < rel && k < segment.charCounts.length; k += 1) sum += segment.charCounts[k];
  return Math.min(1, sum / segment.totalChars);
}

/** 给定段内播放比例 [0,1]，返回应高亮的行下标（按字符数占比映射） */
export function lineAtRatio(segment: LineSegment, ratio: number): number {
  if (segment.totalChars <= 0) return segment.startIndex;
  const target = Math.min(1, Math.max(0, ratio)) * segment.totalChars;
  let acc = 0;
  for (let k = 0; k < segment.charCounts.length; k += 1) {
    acc += segment.charCounts[k];
    if (target < acc) return segment.startIndex + k;
  }
  return segment.endIndex;
}
