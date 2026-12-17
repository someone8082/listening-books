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
      rawKey.length > 0 &&
      !line.styleTag &&
      !line.inlineTag &&
      !line.directingHint &&
      !line.manualDirecting &&
      !(line.audioVersion && line.audioVersion > 0) &&
      !line.skip &&
      line.text.trim().length > 0;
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

export type SegmentSkipKind = 'seek' | 'next-segment' | 'prev-segment' | 'end' | 'noop';

export interface SegmentSkipPlan {
  kind: SegmentSkipKind;
  /** kind === 'seek'：当前段内目标播放秒数 */
  seekSec: number;
  /** 跨段 / 到末段时：目标行下标（跨段为下一段首句 / 上一段末句） */
  targetLineIndex: number;
  /** kind === 'next-segment'：溢出到下一段的起播秒数 */
  offsetSec: number;
}

/**
 * 合并段内的秒级快进 / 快退落点计算（纯函数）。
 *
 * 按「段边界」而非「单句」结算，避免把整段时长误当成单句时长导致的跳错/倒退：
 * - 段内：[0, duration) 原地 seek
 * - 前越（pos+delta ≥ duration）：跨到下一段起点（末段则到段末）
 * - 后越（pos+delta < 0）：跨回上一段末句（首段则回到段首 0s）
 */
export function resolveSegmentSkip(input: {
  segments: readonly LineSegment[];
  segmentIndex: number;
  positionSec: number;
  deltaSec: number;
  durationSec: number;
}): SegmentSkipPlan {
  const { segments, durationSec } = input;
  const pos = Math.max(0, input.positionSec);
  const idx = Math.min(Math.max(0, input.segmentIndex), Math.max(0, segments.length - 1));
  const current = segments[idx];

  if (!current || !Number.isFinite(input.deltaSec) || input.deltaSec === 0 || durationSec <= 0) {
    return { kind: 'seek', seekSec: pos, targetLineIndex: current?.startIndex ?? 0, offsetSec: 0 };
  }

  const target = pos + input.deltaSec;

  if (target >= 0 && target < durationSec) {
    return { kind: 'seek', seekSec: target, targetLineIndex: current.startIndex, offsetSec: 0 };
  }

  if (target >= durationSec) {
    const overflow = target - durationSec;
    if (idx + 1 < segments.length) {
      return {
        kind: 'next-segment',
        seekSec: 0,
        targetLineIndex: segments[idx + 1].startIndex,
        offsetSec: overflow,
      };
    }
    return { kind: 'end', seekSec: durationSec, targetLineIndex: current.endIndex, offsetSec: 0 };
  }

  // target < 0
  if (idx > 0) {
    return { kind: 'prev-segment', seekSec: 0, targetLineIndex: segments[idx - 1].endIndex, offsetSec: 0 };
  }
  return { kind: 'seek', seekSec: 0, targetLineIndex: current.startIndex, offsetSec: 0 };
}
