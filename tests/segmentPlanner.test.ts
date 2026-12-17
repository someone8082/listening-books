import { describe, expect, it } from 'vitest';
import {
  coalesceLines,
  joinForSpeech,
  lineAtRatio,
  lineStartRatio,
  resolveSegmentSkip,
  segmentIndexOf,
  type LineSegment,
} from '../src/core/segmentPlanner';
import type { ScriptLine } from '../src/types/models';

function line(index: number, text: string, extra: Partial<ScriptLine> = {}): ScriptLine {
  return {
    id: `L${index}`,
    index,
    text,
    isDialogue: false,
    speakerId: 'narrator',
    ...extra,
  };
}

const constKey = (): string => 'same';

describe('joinForSpeech', () => {
  it('末尾无标点时补逗号，已有句末标点则直接相接', () => {
    expect(joinForSpeech(['她抬起头', '看向远方'])).toBe('她抬起头，看向远方');
    expect(joinForSpeech(['夜深了。', '灯火渐暗'])).toBe('夜深了。灯火渐暗');
    expect(joinForSpeech(['「走吧，」']) ).toBe('「走吧，」');
    expect(joinForSpeech(['', '  ', '有效'])).toBe('有效');
  });
});

describe('coalesceLines 合并规则', () => {
  it('相邻同键短句合并为一段（覆盖全部行、首尾下标正确）', () => {
    const lines = [line(0, '长街的夜市在落雨之后才真正热闹起来。'), line(1, '青石板上浮着一层薄薄的水光。'), line(2, '摊子前的白炽灯照亮了水汽。')];
    const segs = coalesceLines(lines, constKey, { maxChars: 240 });
    expect(segs).toHaveLength(1);
    expect(segs[0].startIndex).toBe(0);
    expect(segs[0].endIndex).toBe(2);
    expect(segs[0].lines).toHaveLength(3);
    expect(segs[0].text).toContain('长街的夜市');
    expect(segs[0].totalChars).toBe(lines.reduce((s, l) => s + l.text.length, 0));
  });

  it('超过字数上限时切分为多段', () => {
    const lines = [line(0, '甲'.repeat(150)), line(1, '乙'.repeat(150)), line(2, '丙'.repeat(150))];
    const segs = coalesceLines(lines, constKey, { maxChars: 240 });
    // 150+150>240 → 前两句不能合并，各成一段
    expect(segs).toHaveLength(3);
    expect(segs.map((s) => s.startIndex)).toEqual([0, 1, 2]);
  });

  it('带 styleTag 或 directingHint 的行不参与合并', () => {
    const lines = [
      line(0, '旁白一。'),
      line(1, '旁白二。', { styleTag: '(低沉)' }),
      line(2, '旁白三。'),
    ];
    const segs = coalesceLines(lines, constKey, { maxChars: 240 });
    // 0 单独（下一句有 styleTag 不可并），1 单独，2 单独
    expect(segs.map((s) => [s.startIndex, s.endIndex])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });

  it('人工确认过清空语气的行仍独占一段', () => {
    const lines = [
      line(0, '旁白一。'),
      line(1, '旁白二。', { manualDirecting: true }),
      line(2, '旁白三。'),
    ];
    const segs = coalesceLines(lines, constKey, { maxChars: 240 });
    expect(segs.map((s) => [s.startIndex, s.endIndex])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });

  it('有持久化音频版本的行独占一段，不使用 manualDirecting 代替版本状态', () => {
    const lines = [
      line(0, '早。'),
      { ...line(1, '嗯。'), audioVersion: 1 } as ScriptLine,
      line(2, '晚。'),
      line(3, '嗯。'),
    ];
    const segs = coalesceLines(lines, constKey, { maxChars: 240 });

    expect(segs.map((segment) => [segment.startIndex, segment.endIndex])).toEqual([
      [0, 0],
      [1, 1],
      [2, 3],
    ]);
  });

  it('合并键为空的行（离线/不可合并）各自成段', () => {
    const lines = [line(0, '甲。'), line(1, '乙。')];
    const segs = coalesceLines(lines, () => '', { maxChars: 240 });
    expect(segs.map((s) => s.startIndex)).toEqual([0, 1]);
  });

  it('合并键不同的相邻行不合并', () => {
    const keys = ['A', 'A', 'B', 'B'];
    const lines = [line(0, '一。'), line(1, '二。'), line(2, '三。'), line(3, '四。')];
    const segs = coalesceLines(lines, (_l, i) => keys[i], { maxChars: 240 });
    expect(segs.map((s) => [s.startIndex, s.endIndex])).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });
});

describe('段内行映射', () => {
  const seg: LineSegment = {
    startIndex: 3,
    endIndex: 5,
    lines: [line(3, '12345'), line(4, '12345'), line(5, '12345')],
    text: '12345，12345，12345',
    charCounts: [5, 5, 5],
    totalChars: 15,
  };

  it('segmentIndexOf 命中包含行', () => {
    const segs = [
      { ...seg, startIndex: 0, endIndex: 2 } as LineSegment,
      seg,
    ];
    expect(segmentIndexOf(segs, 0)).toBe(0);
    expect(segmentIndexOf(segs, 3)).toBe(1);
    expect(segmentIndexOf(segs, 5)).toBe(1);
    expect(segmentIndexOf(segs, 9)).toBe(-1);
  });

  it('lineStartRatio 按累计字符给出起点比例', () => {
    expect(lineStartRatio(seg, 3)).toBe(0);
    expect(lineStartRatio(seg, 4)).toBeCloseTo(5 / 15, 5);
    expect(lineStartRatio(seg, 5)).toBeCloseTo(10 / 15, 5);
  });

  it('lineAtRatio 把播放比例映射回行（边界归属后一句）', () => {
    expect(lineAtRatio(seg, 0)).toBe(3);
    expect(lineAtRatio(seg, 0.2)).toBe(3); // 0.2*15=3 < 5
    expect(lineAtRatio(seg, 0.34)).toBe(4); // 5.1 → 第2句
    expect(lineAtRatio(seg, 0.7)).toBe(5);
    expect(lineAtRatio(seg, 1)).toBe(5);
  });
});

describe('resolveSegmentSkip 段内秒级快进/快退', () => {
  const segA: LineSegment = {
    startIndex: 0,
    endIndex: 4,
    lines: [],
    text: '',
    charCounts: [1, 1, 1, 1, 1],
    totalChars: 5,
  };
  const segB: LineSegment = {
    startIndex: 5,
    endIndex: 9,
    lines: [],
    text: '',
    charCounts: [1, 1, 1, 1, 1],
    totalChars: 5,
  };
  const segments = [segA, segB];

  it('段内正向/负向原地 seek（不跨段）', () => {
    const fwd = resolveSegmentSkip({ segments, segmentIndex: 0, positionSec: 10, deltaSec: 5, durationSec: 30 });
    expect(fwd.kind).toBe('seek');
    expect(fwd.seekSec).toBe(15);
    const back = resolveSegmentSkip({ segments, segmentIndex: 0, positionSec: 28, deltaSec: -5, durationSec: 30 });
    expect(back.kind).toBe('seek');
    expect(back.seekSec).toBe(23);
  });

  it('前越段末 → 跨到下一段起点并携带溢出秒', () => {
    const p = resolveSegmentSkip({ segments, segmentIndex: 0, positionSec: 28, deltaSec: 5, durationSec: 30 });
    expect(p.kind).toBe('next-segment');
    expect(p.targetLineIndex).toBe(segB.startIndex);
    expect(p.offsetSec).toBe(3);
  });

  it('末段前越 → end（停在段末）', () => {
    const p = resolveSegmentSkip({ segments, segmentIndex: 1, positionSec: 28, deltaSec: 5, durationSec: 30 });
    expect(p.kind).toBe('end');
    expect(p.targetLineIndex).toBe(segB.endIndex);
  });

  it('后越段首 → 跨回上一段末句', () => {
    const p = resolveSegmentSkip({ segments, segmentIndex: 1, positionSec: 2, deltaSec: -5, durationSec: 30 });
    expect(p.kind).toBe('prev-segment');
    expect(p.targetLineIndex).toBe(segA.endIndex);
  });

  it('首段后越 → 回到段首 0s', () => {
    const p = resolveSegmentSkip({ segments, segmentIndex: 0, positionSec: 2, deltaSec: -5, durationSec: 30 });
    expect(p.kind).toBe('seek');
    expect(p.seekSec).toBe(0);
  });
});
