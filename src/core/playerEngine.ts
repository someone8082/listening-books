/**
 * 播放控制纯逻辑（无 DOM / 无音频依赖，可完全单测）
 * 规格依据：设计规格书 §3.3.1 / §7.4
 *
 * 职责边界：
 * - 倍速与快进步长的合法区间夹紧、格式化
 * - 跨句快进 / 快退的落点计算（正向溢出、反向回溯、未知时长、跨句上限）
 * - 章节加载、句游标、播放状态、播完本章、定时关闭倒计时
 * 真实发声由 ttsManager（系统离线 TTS / 未来 MiMo 音频）驱动，本模块不触碰 Audio。
 */

import type { Chapter, ScriptLine } from '../types/models';

export const MIN_RATE = 0.5;
export const MAX_RATE = 3;
export const RATE_STEP = 0.05;
export const DEFAULT_RATE = 1;
export const RATE_PRESETS: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];

export const MIN_SEEK_STEP_SEC = 1;
export const MAX_SEEK_STEP_SEC = 60;
export const DEFAULT_SEEK_STEP_SEC = 5;
export const SEEK_STEP_PRESETS: readonly number[] = [3, 5, 10, 15, 30];

/** 单次快进 / 快退最多跨越的句子数，防止「跳飞」 */
export const MAX_CROSS_LINES = 5;

/** 系统离线 TTS 的安全倍速上限（部分浏览器内核限制 rate） */
export const SYSTEM_TTS_MAX_RATE = 2;

export type PlaybackStatus = 'idle' | 'playing' | 'paused' | 'finished';
export type SleepTimerMode = 'off' | 'chapter' | 'duration';

export interface SleepTimerState {
  mode: SleepTimerMode;
  /** duration 模式下的到期时间戳（毫秒） */
  endsAt: number | null;
  /** duration 模式下设定的分钟数 */
  minutes: number | null;
}

export interface PlayerSnapshot {
  chapterId: string;
  chapterTitle: string;
  lines: ScriptLine[];
  lineIndex: number;
  currentLine: ScriptLine | null;
  status: PlaybackStatus;
  rate: number;
  seekStepSec: number;
  sleepTimer: SleepTimerState;
  sleepRemainingSec: number | null;
}

export type SeekKind = 'in-line' | 'forward-cross' | 'backward-cross' | 'restart-line' | 'noop';

export interface SeekPlan {
  lineIndex: number;
  offsetSec: number;
  kind: SeekKind;
  crossedLines: number;
}

/** 倍速夹紧到 [0.50, 3.00] 并对齐 0.05 步进 */
export function clampRate(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_RATE;
  const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, value));
  return Number((Math.round(clamped / RATE_STEP) * RATE_STEP).toFixed(2));
}

/** 快进 / 快退步长夹紧到 [1, 60] 秒；非数字回退默认 5 秒 */
export function clampSeekStep(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SEEK_STEP_SEC;
  const rounded = Math.round(value);
  return Math.min(MAX_SEEK_STEP_SEC, Math.max(MIN_SEEK_STEP_SEC, rounded));
}

/** 系统离线 TTS 的 rate 安全夹紧 */
export function clampSystemRate(rate: number, max = SYSTEM_TTS_MAX_RATE): number {
  return Math.min(max, Math.max(MIN_RATE, clampRate(rate)));
}

/** 快进步长输入框的容错解析：空值 / 非数字回退到当前值，其余按 [1,60] 夹紧 */
export function parseSeekStepDraft(draft: string, fallback: number): number {
  const trimmed = draft.trim();
  if (!trimmed) return clampSeekStep(fallback);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return clampSeekStep(fallback);
  return clampSeekStep(parsed);
}

export function formatRate(rate: number): string {
  const safe = clampRate(rate);
  const text = Number.isInteger(safe) ? safe.toFixed(1) : String(Number(safe.toFixed(2)));
  return `${text}x`;
}

/** 改倍速时的处理策略 */
export type RateChangeAction = 'noop' | 'in-place' | 'restart';

/**
 * 决定改倍速时是「实时生效」还是「从本句开头重读」。
 *
 * - 音频元素已就绪：直接改 playbackRate，不打断
 * - 在线音色还在等 MiMo 返回（audioPending）：也不重启，等开播时读最新倍速
 * - 仅系统离线 TTS 才需要重读本句（它无法中途变速）
 */
export function resolveRateChangeAction(input: {
  status: PlaybackStatus;
  audioAvailable: boolean;
  audioPending: boolean;
}): RateChangeAction {
  if (input.status !== 'playing') return 'noop';
  if (input.audioAvailable || input.audioPending) return 'in-place';
  return 'restart';
}

export function formatSeekStep(seconds: number, withSign = false): string {
  const safe = clampSeekStep(seconds);
  return `${withSign ? '+' : ''}${safe}s`;
}

/**
 * 计算一次时间位移的落点。
 * durations[i] 为第 i 句时长（秒），null 表示尚未合成 / 时长未知。
 */
export function resolveSeek(input: {
  lineIndex: number;
  positionSec: number;
  deltaSec: number;
  durations: ReadonlyArray<number | null>;
  maxCrossLines?: number;
}): SeekPlan {
  const { durations } = input;
  const maxCross = input.maxCrossLines ?? MAX_CROSS_LINES;
  const lastIndex = durations.length - 1;

  if (lastIndex < 0) {
    return { lineIndex: 0, offsetSec: 0, kind: 'noop', crossedLines: 0 };
  }

  const lineIndex = Math.min(Math.max(0, Math.trunc(input.lineIndex)), lastIndex);
  const position = Math.max(0, input.positionSec);
  const delta = input.deltaSec;

  if (!Number.isFinite(delta) || delta === 0) {
    return { lineIndex, offsetSec: position, kind: 'noop', crossedLines: 0 };
  }

  const currentDuration = durations[lineIndex] ?? null;

  if (delta > 0) {
    const target = position + delta;
    if (currentDuration != null && target < currentDuration) {
      return { lineIndex, offsetSec: target, kind: 'in-line', crossedLines: 0 };
    }

    // 当前句时长未知时，直接把整段增量当作溢出量向后推进
    let overflow = currentDuration != null ? target - currentDuration : delta;
    let index = lineIndex;
    let crossed = 0;

    while (crossed < maxCross) {
      if (index >= lastIndex) {
        const lastDuration = durations[lastIndex] ?? null;
        return {
          lineIndex: lastIndex,
          offsetSec: lastDuration ?? 0,
          kind: 'forward-cross',
          crossedLines: crossed,
        };
      }
      index += 1;
      crossed += 1;
      const duration = durations[index] ?? null;
      if (duration == null) {
        return { lineIndex: index, offsetSec: 0, kind: 'forward-cross', crossedLines: crossed };
      }
      if (overflow < duration) {
        return { lineIndex: index, offsetSec: overflow, kind: 'forward-cross', crossedLines: crossed };
      }
      overflow -= duration;
    }

    return { lineIndex: index, offsetSec: 0, kind: 'forward-cross', crossedLines: crossed };
  }

  const target = position + delta;
  if (target >= 0) {
    return { lineIndex, offsetSec: target, kind: 'in-line', crossedLines: 0 };
  }

  let underflow = -target;
  let index = lineIndex;
  let crossed = 0;

  while (crossed < maxCross) {
    if (index <= 0) {
      return { lineIndex: 0, offsetSec: 0, kind: 'restart-line', crossedLines: crossed };
    }
    index -= 1;
    crossed += 1;
    const duration = durations[index] ?? null;
    if (duration == null) {
      return { lineIndex: index, offsetSec: 0, kind: 'backward-cross', crossedLines: crossed };
    }
    if (underflow < duration) {
      return {
        lineIndex: index,
        offsetSec: duration - underflow,
        kind: 'backward-cross',
        crossedLines: crossed,
      };
    }
    underflow -= duration;
  }

  return { lineIndex: index, offsetSec: 0, kind: 'backward-cross', crossedLines: crossed };
}

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

export interface PlayerEngineOptions {
  rate?: number;
  seekStepSec?: number;
  /** 当前后端是否支持秒级定位（系统离线 TTS 为 false） */
  supportsPreciseSeek?: boolean;
  maxCrossLines?: number;
}

export interface SkipResult {
  plan: SeekPlan;
  /** 是否发生了降级（离线 TTS 无法秒级跳转，改为切句） */
  degraded: boolean;
}

export interface LineFinishedResult {
  status: PlaybackStatus;
  /** 本章最后一句已读完 */
  chapterEnded: boolean;
  /** 因为「播完本章」定时而停下（此时定时器已被清除） */
  stoppedBySleepTimer: boolean;
}

export class PlayerEngine {
  private chapter: Chapter | null = null;
  private lineIndex = 0;
  private status: PlaybackStatus = 'idle';
  private rate: number;
  private seekStepSec: number;
  private sleepTimer: SleepTimerState = { mode: 'off', endsAt: null, minutes: null };
  private sleepRemainingSec: number | null = null;
  private listeners = new Set<(snapshot: PlayerSnapshot) => void>();
  private preciseSeekEnabled: boolean;
  private readonly maxCrossLines: number;

  constructor(options: PlayerEngineOptions = {}) {
    this.rate = clampRate(options.rate ?? DEFAULT_RATE);
    this.seekStepSec = clampSeekStep(options.seekStepSec ?? DEFAULT_SEEK_STEP_SEC);
    this.preciseSeekEnabled = options.supportsPreciseSeek ?? false;
    this.maxCrossLines = options.maxCrossLines ?? MAX_CROSS_LINES;
  }

  /** 当前后端是否支持秒级定位（阶段 2B 切换 MiMo 音频流后为 true） */
  get supportsPreciseSeek(): boolean {
    return this.preciseSeekEnabled;
  }

  /** 运行时切换定位能力：离线 TTS ⇄ 音频流 */
  setSupportsPreciseSeek(value: boolean): void {
    if (this.preciseSeekEnabled === value) return;
    this.preciseSeekEnabled = value;
    this.emit();
  }

  get lines(): ScriptLine[] {
    return this.chapter?.lines ?? [];
  }

  getSnapshot(): PlayerSnapshot {
    const lines = this.lines;
    return {
      chapterId: this.chapter?.id ?? '',
      chapterTitle: this.chapter?.title ?? '',
      lines,
      lineIndex: this.lineIndex,
      currentLine: lines[this.lineIndex] ?? null,
      status: this.status,
      rate: this.rate,
      seekStepSec: this.seekStepSec,
      sleepTimer: this.sleepTimer,
      sleepRemainingSec: this.sleepRemainingSec,
    };
  }

  subscribe(listener: (snapshot: PlayerSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  loadChapter(chapter: Chapter, startLineIndex = 0): void {
    this.chapter = chapter;
    this.lineIndex = this.clampLineIndex(startLineIndex);
    this.status = 'idle';
    this.emit();
  }

  /**
   * 仅替换当前已加载章的数据（例如逐句校正「仅保存修改」后的行内容），
   * 保留当前句索引与播放状态：不重载章节、不回到第 0 句、不改变正在播放的音频。
   */
  replaceChapter(chapter: Chapter): void {
    if (!this.chapter || this.chapter.id !== chapter.id) return;
    this.chapter = chapter;
    this.lineIndex = this.clampLineIndex(this.lineIndex);
    this.emit();
  }

  private clampLineIndex(index: number): number {
    const lastIndex = this.lines.length - 1;
    if (lastIndex < 0) return 0;
    return Math.min(Math.max(0, Math.trunc(index)), lastIndex);
  }

  setStatus(status: PlaybackStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit();
  }

  play(): void {
    if (this.lines.length === 0) return;
    this.status = 'playing';
    this.emit();
  }

  pause(): void {
    if (this.status !== 'playing') return;
    this.status = 'paused';
    this.emit();
  }

  toggle(): PlaybackStatus {
    if (this.status === 'playing') {
      this.pause();
    } else {
      this.play();
    }
    return this.status;
  }

  goToLine(index: number): number {
    const next = this.clampLineIndex(index);
    if (next === this.lineIndex) return next;
    this.lineIndex = next;
    if (this.status === 'finished') this.status = 'paused';
    this.emit();
    return next;
  }

  setRate(value: number): number {
    const next = clampRate(value);
    if (next === this.rate) return this.rate;
    this.rate = next;
    this.emit();
    return next;
  }

  setSeekStepSec(value: number): number {
    const next = clampSeekStep(value);
    if (next === this.seekStepSec) return this.seekStepSec;
    this.seekStepSec = next;
    this.emit();
    return next;
  }

  nextLine(): number {
    return this.moveBy(1);
  }

  prevLine(): number {
    return this.moveBy(-1);
  }

  private moveBy(delta: number): number {
    const next = this.clampLineIndex(this.lineIndex + delta);
    if (next === this.lineIndex) return next;
    this.lineIndex = next;
    if (this.status === 'finished') this.status = 'paused';
    this.emit();
    return next;
  }

  /**
   * 当前句朗读完毕：自动前进；末句则结束本章。
   * 是否连播下一章由调用方根据 chapterEnded / stoppedBySleepTimer 决定。
   */
  finishCurrentLine(): LineFinishedResult {
    if (this.lines.length === 0) {
      return { status: this.status, chapterEnded: false, stoppedBySleepTimer: false };
    }

    if (this.lineIndex >= this.lines.length - 1) {
      const stoppedBySleepTimer = this.sleepTimer.mode === 'chapter';
      this.status = 'finished';
      if (stoppedBySleepTimer) {
        this.sleepTimer = { mode: 'off', endsAt: null, minutes: null };
        this.sleepRemainingSec = null;
      }
      this.emit();
      return { status: this.status, chapterEnded: true, stoppedBySleepTimer };
    }

    this.lineIndex += 1;
    this.emit();
    return { status: this.status, chapterEnded: false, stoppedBySleepTimer: false };
  }

  /**
   * 时间位移。精确后端按秒定位（需传入当前播放位置）；系统离线 TTS 降级为切句。
   */
  skip(
    deltaSec: number,
    durations: ReadonlyArray<number | null> = [],
    positionSec = 0,
  ): SkipResult {
    if (!Number.isFinite(deltaSec) || deltaSec === 0) {
      return {
        plan: { lineIndex: this.lineIndex, offsetSec: 0, kind: 'noop', crossedLines: 0 },
        degraded: false,
      };
    }

    if (!this.preciseSeekEnabled) {
      const before = this.lineIndex;
      if (deltaSec > 0) this.nextLine();
      else this.prevLine();
      return {
        plan: {
          lineIndex: this.lineIndex,
          offsetSec: 0,
          kind: this.lineIndex === before ? 'noop' : deltaSec > 0 ? 'forward-cross' : 'backward-cross',
          crossedLines: Math.abs(this.lineIndex - before),
        },
        degraded: true,
      };
    }

    const plan = resolveSeek({
      lineIndex: this.lineIndex,
      positionSec,
      deltaSec,
      durations,
      maxCrossLines: this.maxCrossLines,
    });

    if (plan.lineIndex !== this.lineIndex) {
      this.lineIndex = this.clampLineIndex(plan.lineIndex);
      if (this.status === 'finished') this.status = 'paused';
      this.emit();
    }

    return { plan, degraded: false };
  }

  // --- 定时关闭 ---

  setSleepTimer(mode: SleepTimerMode, minutes = 30, nowMs = Date.now()): void {
    if (mode === 'off') {
      this.clearSleepTimer();
      return;
    }
    if (mode === 'chapter') {
      this.sleepTimer = { mode: 'chapter', endsAt: null, minutes: null };
      this.sleepRemainingSec = null;
      this.emit();
      return;
    }
    const safeMinutes = Math.max(1, Math.min(180, Math.round(minutes)));
    this.sleepTimer = {
      mode: 'duration',
      endsAt: nowMs + safeMinutes * 60_000,
      minutes: safeMinutes,
    };
    this.sleepRemainingSec = safeMinutes * 60;
    this.emit();
  }

  clearSleepTimer(): void {
    this.sleepTimer = { mode: 'off', endsAt: null, minutes: null };
    this.sleepRemainingSec = null;
    this.emit();
  }

  /** 由 UI 的定时器驱动，返回是否到点触发 */
  tick(nowMs = Date.now()): { fired: boolean; remainingSec: number | null } {
    if (this.sleepTimer.mode !== 'duration' || this.sleepTimer.endsAt == null) {
      return { fired: false, remainingSec: null };
    }

    const remaining = Math.max(0, Math.ceil((this.sleepTimer.endsAt - nowMs) / 1000));
    if (remaining <= 0) {
      this.sleepTimer = { mode: 'off', endsAt: null, minutes: null };
      this.sleepRemainingSec = null;
      this.status = 'paused';
      this.emit();
      return { fired: true, remainingSec: 0 };
    }

    if (remaining !== this.sleepRemainingSec) {
      this.sleepRemainingSec = remaining;
      this.emit();
    }
    return { fired: false, remainingSec: remaining };
  }
}

export function formatRemaining(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  if (minutes === 0) return `${rest}s`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}
