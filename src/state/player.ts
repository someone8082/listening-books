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

let notifier: Notifier = () => {};

export function setPlayerNotifier(fn: Notifier): void {
  notifier = fn;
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

    playerEngine.finishCurrentLine();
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

/** 载入待朗读章节（不自动开始播放） */
export function loadChapter(chapter: Chapter, startLineIndex = 0): void {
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
export function skipBy(deltaSec: number): SkipResult {
  const wasPlaying = playerEngine.getSnapshot().status === 'playing';
  bumpGeneration();
  const result = playerEngine.skip(deltaSec, []);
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
