import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RATE,
  DEFAULT_SEEK_STEP_SEC,
  MAX_CROSS_LINES,
  PlayerEngine,
  clampRate,
  clampSeekStep,
  clampSystemRate,
  formatRate,
  formatRemaining,
  formatSeekStep,
  parseSeekStepDraft,
  resolveRateChangeAction,
  resolveSeek,
} from '../src/core/playerEngine';
import type { Chapter } from '../src/types/models';

function makeChapter(lineCount: number, id = 'ch-0'): Chapter {
  return {
    id,
    bookId: 'book-1',
    index: 0,
    title: '第一章 夜市初遇',
    charCount: lineCount * 10,
    lines: Array.from({ length: lineCount }, (_, i) => ({
      id: `${id}:L${i}`,
      index: i,
      text: `第 ${i + 1} 句台词。`,
      isDialogue: i % 2 === 1,
      speakerId: i % 2 === 1 ? 'unknown' : 'narrator',
    })),
  };
}

describe('clampRate', () => {
  it('夹紧到 0.5 - 3.0', () => {
    expect(clampRate(0.4)).toBe(0.5);
    expect(clampRate(3.5)).toBe(3);
    expect(clampRate(-2)).toBe(0.5);
  });

  it('对齐 0.05 步进并避免浮点误差', () => {
    expect(clampRate(1.234)).toBe(1.25);
    expect(clampRate(1.01)).toBe(1);
    expect(clampRate(0.73)).toBe(0.75);
    expect(clampRate(0.6500001)).toBe(0.65);
  });

  it('非数字回退默认 1.0', () => {
    expect(clampRate(Number.NaN)).toBe(DEFAULT_RATE);
    expect(clampRate(Number.POSITIVE_INFINITY)).toBe(DEFAULT_RATE);
  });

  it('系统离线 TTS 夹紧到 2.0', () => {
    expect(clampSystemRate(3)).toBe(2);
    expect(clampSystemRate(0.5)).toBe(0.5);
  });
});

describe('clampSeekStep', () => {
  it('夹紧到 1 - 60 秒', () => {
    expect(clampSeekStep(0)).toBe(1);
    expect(clampSeekStep(-5)).toBe(1);
    expect(clampSeekStep(61)).toBe(60);
    expect(clampSeekStep(12.4)).toBe(12);
  });

  it('非数字回退默认 5 秒', () => {
    expect(clampSeekStep(Number.NaN)).toBe(DEFAULT_SEEK_STEP_SEC);
  });
});

describe('格式化', () => {
  it('倍速显示一位或两位小数', () => {
    expect(formatRate(1)).toBe('1.0x');
    expect(formatRate(0.5)).toBe('0.5x');
    expect(formatRate(1.25)).toBe('1.25x');
    expect(formatRate(3)).toBe('3.0x');
  });

  it('步长显示带符号', () => {
    expect(formatSeekStep(5, true)).toBe('+5s');
    expect(formatSeekStep(5)).toBe('5s');
    expect(formatSeekStep(999)).toBe('60s');
  });

  it('剩余时间显示 mm:ss', () => {
    expect(formatRemaining(45)).toBe('45s');
    expect(formatRemaining(90)).toBe('1:30');
    expect(formatRemaining(0)).toBe('0s');
  });

  it('快进步长输入草稿的容错解析', () => {
    expect(parseSeekStepDraft('', 5)).toBe(5);
    expect(parseSeekStepDraft('   ', 5)).toBe(5);
    expect(parseSeekStepDraft('abc', 5)).toBe(5);
    expect(parseSeekStepDraft('15', 5)).toBe(15);
    expect(parseSeekStepDraft(' 12 ', 5)).toBe(12);
    expect(parseSeekStepDraft('0', 5)).toBe(1);
    expect(parseSeekStepDraft('999', 5)).toBe(60);
    expect(parseSeekStepDraft('-3', 5)).toBe(1);
  });
});

describe('resolveSeek', () => {
  it('句内快进不跨句', () => {
    const plan = resolveSeek({ lineIndex: 0, positionSec: 3, deltaSec: 2, durations: [10, 10] });
    expect(plan).toEqual({ lineIndex: 0, offsetSec: 5, kind: 'in-line', crossedLines: 0 });
  });

  it('正向溢出跨到下一句并保留溢出量', () => {
    const plan = resolveSeek({ lineIndex: 0, positionSec: 9, deltaSec: 3, durations: [10, 10] });
    expect(plan).toEqual({ lineIndex: 1, offsetSec: 2, kind: 'forward-cross', crossedLines: 1 });
  });

  it('连续溢出会一直向后递进', () => {
    const plan = resolveSeek({
      lineIndex: 0,
      positionSec: 9,
      deltaSec: 25,
      durations: [10, 10, 10, 10],
    });
    // 9 + 25 = 34s，落在第 4 句（30–40s）内 4 秒处
    expect(plan.lineIndex).toBe(3);
    expect(plan.offsetSec).toBe(4);
  });

  it('下一句未合成时从 0s 起播', () => {
    const plan = resolveSeek({ lineIndex: 0, positionSec: 4, deltaSec: 8, durations: [10, null] });
    expect(plan).toEqual({ lineIndex: 1, offsetSec: 0, kind: 'forward-cross', crossedLines: 1 });
  });

  it('末句继续快进时停在末句末尾', () => {
    const plan = resolveSeek({ lineIndex: 0, positionSec: 9, deltaSec: 30, durations: [10] });
    expect(plan).toEqual({ lineIndex: 0, offsetSec: 10, kind: 'forward-cross', crossedLines: 0 });
  });

  it('跨句数受上限保护，不会跳飞', () => {
    const durations = Array.from({ length: 20 }, () => 1);
    const plan = resolveSeek({
      lineIndex: 0,
      positionSec: 0.5,
      deltaSec: 100,
      durations,
      maxCrossLines: MAX_CROSS_LINES,
    });
    expect(plan.crossedLines).toBe(MAX_CROSS_LINES);
    expect(plan.lineIndex).toBe(MAX_CROSS_LINES);
  });

  it('反向句内快退', () => {
    const plan = resolveSeek({ lineIndex: 1, positionSec: 4, deltaSec: -3, durations: [10, 10] });
    expect(plan).toEqual({ lineIndex: 1, offsetSec: 1, kind: 'in-line', crossedLines: 0 });
  });

  it('反向溢出回到上一句末尾', () => {
    const plan = resolveSeek({ lineIndex: 1, positionSec: 2, deltaSec: -5, durations: [10, 10] });
    expect(plan).toEqual({ lineIndex: 0, offsetSec: 7, kind: 'backward-cross', crossedLines: 1 });
  });

  it('首句继续快退停在 0s', () => {
    const plan = resolveSeek({ lineIndex: 0, positionSec: 1, deltaSec: -20, durations: [10, 10] });
    expect(plan).toEqual({ lineIndex: 0, offsetSec: 0, kind: 'restart-line', crossedLines: 0 });
  });

  it('上一句时长未知时回到该句开头', () => {
    const plan = resolveSeek({ lineIndex: 1, positionSec: 1, deltaSec: -5, durations: [null, 10] });
    expect(plan).toEqual({ lineIndex: 0, offsetSec: 0, kind: 'backward-cross', crossedLines: 1 });
  });

  it('位移为 0 或空章节时为空操作', () => {
    expect(resolveSeek({ lineIndex: 0, positionSec: 3, deltaSec: 0, durations: [10] }).kind).toBe(
      'noop',
    );
    expect(resolveSeek({ lineIndex: 0, positionSec: 3, deltaSec: 5, durations: [] }).kind).toBe(
      'noop',
    );
  });

  it('非法行号被夹紧到有效范围', () => {
    expect(resolveSeek({ lineIndex: 99, positionSec: 0, deltaSec: 1, durations: [10, 10] }).lineIndex).toBe(1);
    expect(resolveSeek({ lineIndex: -5, positionSec: 0, deltaSec: 1, durations: [10, 10] }).lineIndex).toBe(0);
  });
});

describe('PlayerEngine', () => {
  it('加载章节后处于 idle，句游标夹紧', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(3), 99);
    const snapshot = engine.getSnapshot();
    expect(snapshot.status).toBe('idle');
    expect(snapshot.lineIndex).toBe(2);
    expect(snapshot.currentLine?.index).toBe(2);
    expect(snapshot.chapterTitle).toBe('第一章 夜市初遇');
  });

  it('replaceChapter 只刷新当前章数据，保留当前句与播放状态', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(3), 1);
    engine.play();
    const base = makeChapter(3);
    const next = { ...base, lines: base.lines.map((l, i) => (i === 1 ? { ...l, styleTag: '(低沉)' } : l)) };
    engine.replaceChapter(next);
    const snapshot = engine.getSnapshot();
    expect(snapshot.lineIndex).toBe(1);
    expect(snapshot.status).toBe('playing');
    expect(snapshot.currentLine?.styleTag).toBe('(低沉)');
  });

  it('播放 / 暂停 / 切换状态', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(3));

    engine.play();
    expect(engine.getSnapshot().status).toBe('playing');

    engine.toggle();
    expect(engine.getSnapshot().status).toBe('paused');

    engine.toggle();
    expect(engine.getSnapshot().status).toBe('playing');
  });

  it('空章节时 play 不进入播放态', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(0));
    engine.play();
    expect(engine.getSnapshot().status).toBe('idle');
  });

  it('倍速与步长设置会夹紧并通知订阅者', () => {
    const engine = new PlayerEngine({ rate: 1, seekStepSec: 5 });
    const listener = vi.fn();
    engine.subscribe(listener);

    expect(engine.setRate(4)).toBe(3);
    expect(engine.setRate(0.1)).toBe(0.5);
    expect(engine.setSeekStepSec(120)).toBe(60);
    expect(engine.setSeekStepSec(0)).toBe(1);

    expect(listener).toHaveBeenCalled();
    expect(engine.getSnapshot().rate).toBe(0.5);
    expect(engine.getSnapshot().seekStepSec).toBe(1);
  });

  it('跳句与前后句在边界处停住', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(3));

    expect(engine.nextLine()).toBe(1);
    expect(engine.prevLine()).toBe(0);
    expect(engine.prevLine()).toBe(0);
    expect(engine.goToLine(2)).toBe(2);
    expect(engine.nextLine()).toBe(2);
  });

  it('当前句读完自动前进，末句读完进入 finished', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(2));
    engine.play();

    const first = engine.finishCurrentLine();
    expect(first.status).toBe('playing');
    expect(first.chapterEnded).toBe(false);
    expect(engine.getSnapshot().lineIndex).toBe(1);

    const end = engine.finishCurrentLine();
    expect(end.status).toBe('finished');
    expect(end.chapterEnded).toBe(true);
    expect(end.stoppedBySleepTimer).toBe(false);
    expect(engine.getSnapshot().lineIndex).toBe(1);
  });

  it('「播完本章」在末句结束时会标记 stoppedBySleepTimer 并清除定时', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(1));
    engine.play();
    engine.setSleepTimer('chapter');

    const result = engine.finishCurrentLine();

    expect(result.chapterEnded).toBe(true);
    expect(result.stoppedBySleepTimer).toBe(true);
    expect(engine.getSnapshot().status).toBe('finished');
    expect(engine.getSnapshot().sleepTimer.mode).toBe('off');
  });

  it('未开定时时章末不会被标记为定时暂停（交给调用方连播）', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(1));
    engine.play();
    engine.setSleepTimer('duration', 30, 0);

    const result = engine.finishCurrentLine();
    expect(result.chapterEnded).toBe(true);
    expect(result.stoppedBySleepTimer).toBe(false);
  });

  it('倒计时定时器到点后暂停播放', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(2));
    engine.play();

    const now = 1_000_000;
    engine.setSleepTimer('duration', 15, now);
    expect(engine.getSnapshot().sleepRemainingSec).toBe(900);

    const midway = engine.tick(now + 60_000);
    expect(midway.fired).toBe(false);
    expect(midway.remainingSec).toBe(840);

    const done = engine.tick(now + 900_000);
    expect(done.fired).toBe(true);
    expect(engine.getSnapshot().status).toBe('paused');
    expect(engine.getSnapshot().sleepTimer.mode).toBe('off');
  });

  it('关闭定时器后 tick 不再触发', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(1));
    engine.setSleepTimer('duration', 15, 0);
    engine.clearSleepTimer();

    expect(engine.tick(10_000_000).fired).toBe(false);
    expect(engine.getSnapshot().sleepRemainingSec).toBeNull();
  });

  it('离线 TTS 模式下快进 / 快退降级为切句', () => {
    const engine = new PlayerEngine({ supportsPreciseSeek: false });
    engine.loadChapter(makeChapter(3));
    engine.play();

    const forward = engine.skip(5);
    expect(forward.degraded).toBe(true);
    expect(forward.plan.lineIndex).toBe(1);
    expect(engine.getSnapshot().lineIndex).toBe(1);

    const backward = engine.skip(-5);
    expect(backward.degraded).toBe(true);
    expect(engine.getSnapshot().lineIndex).toBe(0);

    const noop = engine.skip(0);
    expect(noop.plan.kind).toBe('noop');
    expect(engine.getSnapshot().lineIndex).toBe(0);
  });

  it('精确模式下按秒定位并跨句', () => {
    const engine = new PlayerEngine({ supportsPreciseSeek: true });
    engine.loadChapter(makeChapter(3));
    engine.play();

    const result = engine.skip(12, [10, 10, 10]);
    expect(result.degraded).toBe(false);
    expect(result.plan.lineIndex).toBe(1);
    expect(result.plan.offsetSec).toBe(2);
    expect(engine.getSnapshot().lineIndex).toBe(1);
  });

  it('skip 透传当前播放位置，句内定位不跨句', () => {
    const engine = new PlayerEngine({ supportsPreciseSeek: true });
    engine.loadChapter(makeChapter(3));

    const result = engine.skip(5, [10, 10, 10], 2);
    expect(result.plan).toEqual({ lineIndex: 0, offsetSec: 7, kind: 'in-line', crossedLines: 0 });
  });

  it('运行时切换定位能力（离线 TTS ⇄ 音频流）', () => {
    const engine = new PlayerEngine({ supportsPreciseSeek: false });
    engine.loadChapter(makeChapter(3));

    expect(engine.supportsPreciseSeek).toBe(false);
    expect(engine.skip(5, [10, 10, 10], 2).degraded).toBe(true);

    engine.setSupportsPreciseSeek(true);
    expect(engine.supportsPreciseSeek).toBe(true);

    const precise = engine.skip(5, [10, 10, 10], 2);
    expect(precise.degraded).toBe(false);
    expect(precise.plan.kind).toBe('in-line');
    expect(precise.plan.offsetSec).toBe(7);
  });

  it('订阅可取消', () => {
    const engine = new PlayerEngine();
    engine.loadChapter(makeChapter(2));
    const listener = vi.fn();
    const unsubscribe = engine.subscribe(listener);

    engine.play();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    engine.pause();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('resolveRateChangeAction', () => {
  it('音频已就绪时实时变速，不打断当前句', () => {
    expect(
      resolveRateChangeAction({ status: 'playing', audioAvailable: true, audioPending: false }),
    ).toBe('in-place');
  });

  it('在线音色还在等合成时也不重启（开播时读最新倍速）', () => {
    expect(
      resolveRateChangeAction({ status: 'playing', audioAvailable: false, audioPending: true }),
    ).toBe('in-place');
  });

  it('系统离线 TTS 只能重读本句', () => {
    expect(
      resolveRateChangeAction({ status: 'playing', audioAvailable: false, audioPending: false }),
    ).toBe('restart');
  });

  it('未在播放时只更新设置', () => {
    expect(
      resolveRateChangeAction({ status: 'paused', audioAvailable: true, audioPending: false }),
    ).toBe('noop');
  });
});
