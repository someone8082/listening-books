/**
 * 播放粘合层：把 PlayerEngine（纯状态）与 TtsManager（真实发声）连起来。
 * UI 只调用这里的动作函数，并通过 usePlayerSnapshot 订阅快照。
 *
 * 并发安全：所有会改变「正在朗读哪一句」的操作都会 bump generation，
 * 使旧的 speak Promise 落空，避免暂停后又被旧回调推进。
 */

import { useEffect, useState } from 'preact/hooks';
import type { Chapter } from '../types/models';
import {
  PlayerEngine,
  formatRate,
  type PlayerSnapshot,
  type SkipResult,
  type SleepTimerMode,
} from '../core/playerEngine';
import { ttsManager } from '../core/ttsManager';
import { requestWakeLock, type WakeLockHandle } from '../core/wakeLock';
import { loadSettings, patchSettings } from '../storage/settings';

export type PlayerNotifyKind = 'info' | 'success' | 'error';
type Notifier = (text: string, kind?: PlayerNotifyKind) => void;
type ProgressSink = (chapterId: string, lineIndex: number) => void;
type ChapterAdvanceHandler = () => Promise<{ chapter: Chapter; index: number } | null>;

let notifier: Notifier = () => {};
let progressSink: ProgressSink = () => {};
let advanceHandler: ChapterAdvanceHandler = async () => null;

export function setPlayerNotifier(fn: Notifier): void {
  notifier = fn;
}

/** 由 store 注入：把「当前章节 + 句号」写进 IndexedDB */
export function setProgressSink(fn: ProgressSink): void {
  progressSink = fn;
}

/** 由 store 注入：返回下一章（最后一章返回 null） */
export function setChapterAdvanceHandler(fn: ChapterAdvanceHandler): void {
  advanceHandler = fn;
}

function notify(text: string, kind: PlayerNotifyKind = 'info'): void {
  notifier(text, kind);
}

const initialSettings = loadSettings();

export const playerEngine = new PlayerEngine({
  rate: initialSettings.playback.rate,
  seekStepSec: initialSettings.playback.seekStepSec,
  // 系统离线 TTS 不支持句内定位，引擎据此把快进 / 快退降级为切句
  supportsPreciseSeek: ttsManager.supportsPreciseSeek,
});

let generation = 0;
let controller: AbortController | null = null;
let wakeLock: WakeLockHandle | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let rateWarned = false;

// --- 阅读进度落盘（节流 1s，暂停 / 章末立即 flush） ---

const PROGRESS_THROTTLE_MS = 1000;
let lastPersistedKey = '';
let progressTimer: ReturnType<typeof setTimeout> | null = null;

function snapshotKey(snapshot: PlayerSnapshot): string {
  return snapshot.chapterId ? `${snapshot.chapterId}:${snapshot.lineIndex}` : '';
}

function persistProgressNow(): void {
  if (progressTimer !== null) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
  const snapshot = playerEngine.getSnapshot();
  const key = snapshotKey(snapshot);
  if (!key || key === lastPersistedKey) return;
  lastPersistedKey = key;
  progressSink(snapshot.chapterId, snapshot.lineIndex);
}

function schedulePersistProgress(): void {
  if (progressTimer !== null) return;
  progressTimer = setTimeout(() => {
    progressTimer = null;
    persistProgressNow();
  }, PROGRESS_THROTTLE_MS);
}

let observedKey = '';
playerEngine.subscribe((snapshot) => {
  const key = snapshotKey(snapshot);
  if (key && key !== observedKey) {
    observedKey = key;
    schedulePersistProgress();
  }
  if (snapshot.status === 'paused' || snapshot.status === 'finished') persistProgressNow();
});

function bumpGeneration(): void {
  generation += 1;
  controller?.abort();
  controller = null;
  ttsManager.cancel();
}

async function acquireWakeLock(): Promise<void> {
  if (wakeLock || !loadSettings().playback.keepAwake) return;
  wakeLock = await requestWakeLock();
}

function releaseWakeLock(): void {
  const handle = wakeLock;
  wakeLock = null;
  if (handle) void handle.release();
}

function ensureTicker(): void {
  if (ticker !== null) return;
  ticker = setInterval(() => {
    const { fired } = playerEngine.tick();
    if (!fired) return;
    bumpGeneration();
    releaseWakeLock();
    notify('定时关闭已到，播放已暂停', 'info');
    stopTicker();
  }, 1000);
}

function stopTicker(): void {
  if (ticker === null) return;
  clearInterval(ticker);
  ticker = null;
}

async function speakCurrentLine(): Promise<void> {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.status !== 'playing' || !snapshot.currentLine) return;

  const myGeneration = generation;
  const aborter = new AbortController();
  controller?.abort();
  controller = aborter;

  try {
    const outcome = await ttsManager.speak(
      {
        text: snapshot.currentLine.text,
        engine: 'system_tts',
        rate: snapshot.rate,
      },
      aborter.signal,
    );

    if (myGeneration !== generation) return;

    if (!rateWarned && outcome.effectiveRate !== snapshot.rate) {
      rateWarned = true;
      notify(`系统离线音色最高支持 ${formatRate(outcome.effectiveRate)}，已自动夹紧`, 'info');
    }

    const finished = playerEngine.finishCurrentLine();

    if (finished.chapterEnded) {
      persistProgressNow();

      if (finished.stoppedBySleepTimer) {
        notify('已播完本章，按定时关闭暂停', 'info');
        releaseWakeLock();
        return;
      }

      const next = await advanceHandler();
      if (!next) {
        releaseWakeLock();
        return;
      }

      // 切章后旧 speak 链已失效，重新起播下一章
      bumpGeneration();
      playerEngine.loadChapter(next.chapter, 0);
      playerEngine.play();
      notify(`已连播：${next.chapter.title}`, 'info');
      void speakCurrentLine();
      return;
    }

    if (playerEngine.getSnapshot().status === 'playing') {
      void speakCurrentLine();
    } else {
      releaseWakeLock();
    }
  } catch (error) {
    if (myGeneration !== generation) return;
    playerEngine.pause();
    releaseWakeLock();
    notify(error instanceof Error ? error.message : '语音合成失败，请重试', 'error');
  } finally {
    if (controller === aborter) controller = null;
  }
}

/** 判断当前引擎是否已加载指定章节（避免后台播放时重复重载打断） */
export function isChapterLoaded(chapterId: string): boolean {
  return playerEngine.getSnapshot().chapterId === chapterId;
}

/** 载入待朗读章节（不自动开始播放） */
export function loadChapter(
  chapter: Chapter,
  startLineIndex = 0,
  options: { skipFlush?: boolean } = {},
): void {
  if (options.skipFlush) {
    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    lastPersistedKey = `${chapter.id}:${startLineIndex}`;
    observedKey = lastPersistedKey;
  } else {
    // 切章前先把旧章最后位置落盘，避免被新章的进度覆盖
    persistProgressNow();
  }
  bumpGeneration();
  playerEngine.loadChapter(chapter, startLineIndex);
  if (playerEngine.getSnapshot().sleepTimer.mode === 'duration') ensureTicker();
}

export function play(): void {
  const snapshot = playerEngine.getSnapshot();
  if (snapshot.lines.length === 0) return;
  if (snapshot.status === 'playing') return;

  if (snapshot.status === 'finished') playerEngine.goToLine(0);
  playerEngine.play();
  void speakCurrentLine();
  void acquireWakeLock();
  ensureTicker();
}

export function pause(): void {
  if (playerEngine.getSnapshot().status !== 'playing') return;
  bumpGeneration();
  playerEngine.pause();
  persistProgressNow();
  releaseWakeLock();
}

export function toggle(): void {
  if (playerEngine.getSnapshot().status === 'playing') pause();
  else play();
}

function moveLine(delta: number): void {
  const wasPlaying = playerEngine.getSnapshot().status === 'playing';
  bumpGeneration();
  if (delta > 0) playerEngine.nextLine();
  else playerEngine.prevLine();
  if (wasPlaying) void speakCurrentLine();
}

export function next(): void {
  moveLine(1);
}

export function prev(): void {
  moveLine(-1);
}

export function jumpToLine(index: number): void {
  const wasPlaying = playerEngine.getSnapshot().status === 'playing';
  bumpGeneration();
  playerEngine.goToLine(index);
  if (wasPlaying) void speakCurrentLine();
}

/** 时间位移：系统离线 TTS 下由引擎降级为切句 */
export function skipBy(deltaSec: number, positionSec = 0): SkipResult {
  const wasPlaying = playerEngine.getSnapshot().status === 'playing';
  bumpGeneration();
  const result = playerEngine.skip(deltaSec, [], positionSec);
  if (wasPlaying) void speakCurrentLine();
  return result;
}

export function setRate(rate: number): number {
  const applied = playerEngine.setRate(rate);
  patchSettings({ playback: { rate: applied } });

  // 规格要求倍速实时生效；离线 TTS 无法中途变速，从本句开头按新倍速重读
  if (playerEngine.getSnapshot().status === 'playing') {
    bumpGeneration();
    void speakCurrentLine();
  }
  return applied;
}

export function setSeekStep(seconds: number): number {
  const applied = playerEngine.setSeekStepSec(seconds);
  patchSettings({ playback: { seekStepSec: applied } });
  return applied;
}

export function setSleepTimer(mode: SleepTimerMode, minutes?: number): void {
  playerEngine.setSleepTimer(mode, minutes);
  if (mode === 'off') stopTicker();
  else ensureTicker();
}

export function releasePlaybackResources(): void {
  persistProgressNow();
  bumpGeneration();
  releaseWakeLock();
  stopTicker();
}

/** 订阅播放快照 */
export function usePlayerSnapshot(): PlayerSnapshot {
  const [snapshot, setSnapshot] = useState<PlayerSnapshot>(() => playerEngine.getSnapshot());

  useEffect(() => playerEngine.subscribe(setSnapshot), []);

  return snapshot;
}
