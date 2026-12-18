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
  /** 目标段下标 */
  targetSegmentIndex: number;
  /** 跨段 / 到末段时：目标行下标 */
  targetLineIndex: number;
  /** 跨段后落在目标段内的起播秒数（支持正向与反向精确落点） */
  offsetSec: number;
  /** 跨越的段数 */
  crossedSegments: number;
}

/**
 * 合并段内的秒级快进 / 快退落点计算（纯函数，支持多段已知时长精确跳转）。
 *
 * - 段内：[0, duration) 原地 seek
 * - 正向跨段（pos+delta >= duration）：沿 segmentDurations 向后累加，精准落到目标段与段内秒数；
 *   遇未知时长段（null/undefined）按规格降级落到该段段首 0s，绝不为算时长发起额外云端请求
 * - 反向跨段（pos+delta < 0）：沿 segmentDurations 向前扣减，精准落到目标段与段内秒数；
 *   遇未知时长段降级落到上一段段首 0s
 */
export function resolveSegmentSkip(input: {
  segments: readonly LineSegment[];
  segmentIndex: number;
  positionSec: number;
  deltaSec: number;
  durationSec: number;
  /** 可选各段已知时长数组（与 segments 等长，未知项为 null/undefined） */
  segmentDurations?: ReadonlyArray<number | null | undefined>;
  maxCrossSegments?: number;
}): SegmentSkipPlan {
  const { segments, durationSec, segmentDurations } = input;
  const maxCross = Math.max(1, input.maxCrossSegments ?? 8);
  const pos = Math.max(0, input.positionSec);
  const idx = Math.min(Math.max(0, input.segmentIndex), Math.max(0, segments.length - 1));
  const current = segments[idx];

  const durationAt = (segIdx: number): number | null => {
    const provided = segmentDurations?.[segIdx];
    if (typeof provided === 'number' && Number.isFinite(provided) && provided > 0) return provided;
    if (segIdx === idx && Number.isFinite(durationSec) && durationSec > 0) return durationSec;
    return null;
  };

  const curDur = durationAt(idx);
  if (!current || !Number.isFinite(input.deltaSec) || input.deltaSec === 0 || curDur == null) {
    return {
      kind: 'seek',
      seekSec: pos,
      targetSegmentIndex: idx,
      targetLineIndex: current?.startIndex ?? 0,
      offsetSec: 0,
      crossedSegments: 0,
    };
  }

  const target = pos + input.deltaSec;

  if (target >= 0 && target < curDur) {
    const lineIdx = lineAtRatio(current, curDur > 0 ? target / curDur : 0);
    return {
      kind: 'seek',
      seekSec: target,
      targetSegmentIndex: idx,
      targetLineIndex: lineIdx,
      offsetSec: target,
      crossedSegments: 0,
    };
  }

  if (target >= curDur) {
    let overflow = target - curDur;
    let cursor = idx;
    let crossed = 0;
    while (crossed < maxCross) {
      if (cursor + 1 >= segments.length) {
        const lastSeg = segments[cursor];
        const lastDur = durationAt(cursor) ?? curDur;
        return {
          kind: 'end',
          seekSec: lastDur,
          targetSegmentIndex: cursor,
          targetLineIndex: lastSeg.endIndex,
          offsetSec: lastDur,
          crossedSegments: crossed,
        };
      }
      cursor += 1;
      crossed += 1;
      const seg = segments[cursor];
      const nextDur = durationAt(cursor);
      if (nextDur == null) {
        // 下一段时长未知：落到该段起点并携带剩余溢出秒数（不触发额外云端合成，由起播后自然裁剪定位）
        return {
          kind: 'next-segment',
          seekSec: 0,
          targetSegmentIndex: cursor,
          targetLineIndex: seg.startIndex,
          offsetSec: overflow,
          crossedSegments: crossed,
        };
      }
      if (overflow < nextDur) {
        const lineIdx = lineAtRatio(seg, nextDur > 0 ? overflow / nextDur : 0);
        return {
          kind: 'next-segment',
          seekSec: 0,
          targetSegmentIndex: cursor,
          targetLineIndex: lineIdx,
          offsetSec: overflow,
          crossedSegments: crossed,
        };
      }
      overflow -= nextDur;
    }
    const seg = segments[cursor];
    return {
      kind: 'next-segment',
      seekSec: 0,
      targetSegmentIndex: cursor,
      targetLineIndex: seg.startIndex,
      offsetSec: 0,
      crossedSegments: crossed,
    };
  }

  // target < 0：反向跨段
  let underflow = -target;
  let cursor = idx;
  let crossed = 0;
  while (crossed < maxCross) {
    if (cursor <= 0) {
      return {
        kind: 'seek',
        seekSec: 0,
        targetSegmentIndex: 0,
        targetLineIndex: segments[0].startIndex,
        offsetSec: 0,
        crossedSegments: crossed,
      };
    }
    cursor -= 1;
    crossed += 1;
    const seg = segments[cursor];
    const prevDur = durationAt(cursor);
    if (prevDur == null) {
      // 上一段时长未知：安全降级到上一段末句（offsetSec = 0）
      return {
        kind: 'prev-segment',
        seekSec: 0,
        targetSegmentIndex: cursor,
        targetLineIndex: seg.endIndex,
        offsetSec: 0,
        crossedSegments: crossed,
      };
    }
    if (underflow <= prevDur) {
      const landing = Math.max(0, prevDur - underflow);
      const lineIdx = lineAtRatio(seg, prevDur > 0 ? landing / prevDur : 0);
      return {
        kind: 'prev-segment',
        seekSec: 0,
        targetSegmentIndex: cursor,
        targetLineIndex: lineIdx,
        offsetSec: landing,
        crossedSegments: crossed,
      };
    }
    underflow -= prevDur;
  }
  const seg = segments[cursor];
  return {
    kind: 'prev-segment',
    seekSec: 0,
    targetSegmentIndex: cursor,
    targetLineIndex: seg.startIndex,
    offsetSec: 0,
    crossedSegments: crossed,
  };
}
