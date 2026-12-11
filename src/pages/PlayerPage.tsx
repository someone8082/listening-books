/**
 * 播放页（阶段 2A）：剧本句子流 + 增强播放甲板
 * 规格依据 §3.3.1：剧本式句子列表、0.5–3.0x 倍速、自定义秒数快进/快退、
 * 定时关闭、系统离线 TTS 兜底。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import { formatRate, formatSeekStep, formatRemaining } from '../core/playerEngine';
import {
  AlarmIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ForwardIcon,
  PauseIcon,
  PlayIcon,
  RewindIcon,
  SkipBackIcon,
  SkipForwardIcon,
  SoundWaveIcon,
} from '../components/icons';
import { SleepTimerModal } from '../components/SleepTimerModal';
import { SpeedSeekSheet } from '../components/SpeedSeekSheet';
import type { TabKey } from '../components/TabBar';
import {
  jumpToLine,
  next,
  pause,
  play,
  prev,
  setRate,
  setSeekStep,
  setSleepTimer,
  skipBy,
  usePlayerSnapshot,
} from '../state/player';
import { selectChapter, showToast, useAppStore } from '../state/store';

interface PlayerPageProps {
  onNavigate: (tab: TabKey) => void;
}

export function PlayerPage({ onNavigate }: PlayerPageProps) {
  const snapshot = usePlayerSnapshot();
  const book = useAppStore((state) => state.activeBook);
  const chapters = useAppStore((state) => state.activeChapters);
  const chapterIndex = useAppStore((state) => state.activeChapterIndex);

  const [speedSheetOpen, setSpeedSheetOpen] = useState(false);
  const [timerOpen, setTimerOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const { lines, lineIndex, status } = snapshot;
  const hasContent = lines.length > 0;

  // 当前朗读句平滑滚动到可视区中部
  useEffect(() => {
    if (!hasContent) return;
    const container = listRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>(`[data-line-index="${lineIndex}"]`);
    active?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [lineIndex, hasContent]);

  const switchChapter = async (delta: number): Promise<void> => {
    const target = chapterIndex + delta;
    if (target < 0 || target >= chapters.length) {
      showToast(delta > 0 ? '已经是最后一章' : '已经是第一章', 'info');
      return;
    }
    const wasPlaying = status === 'playing';
    await selectChapter(target);
    if (wasPlaying) play();
  };

  const handleSkip = (delta: number): void => {
    if (!hasContent) return;
    const result = skipBy(delta);
    if (result.degraded) {
      showToast(
        `系统离线音色不支持秒级跳转，已${delta > 0 ? '切到下一句' : '回到上一句'}`,
        'info',
      );
    }
  };

  if (!book || !hasContent) {
    return (
      <div class="empty-state">
        <span class="empty-state__art">
          <SoundWaveIcon size={44} />
        </span>
        <h3 class="empty-state__title">还没有可以朗读的章节</h3>
        <p class="empty-state__desc">
          先在书架打开一本书，选一章，剧本台词就会出现在这里，旁白与对白已按句拆好。
        </p>
        <button type="button" class="btn btn--primary" onClick={() => onNavigate('shelf')}>
          去书架
        </button>
      </div>
    );
  }

  const playing = status === 'playing';
  const progressPercent = lines.length === 0 ? 0 : ((lineIndex + 1) / lines.length) * 100;
  const timerLabel =
    snapshot.sleepTimer.mode === 'duration' && snapshot.sleepRemainingSec != null
      ? formatRemaining(snapshot.sleepRemainingSec)
      : snapshot.sleepTimer.mode === 'chapter'
        ? '本章'
        : null;

  return (
    <>
      <div class="player-page">
        <div class="player-head">
          <button
            type="button"
            class="icon-btn"
            aria-label="上一章"
            disabled={chapterIndex <= 0}
            onClick={() => void switchChapter(-1)}
          >
            <ChevronLeftIcon size={18} />
          </button>
          <div class="player-head__center">
            <span class="player-head__title">{snapshot.chapterTitle}</span>
            <span class="player-head__sub">
              第 {chapterIndex + 1} / {chapters.length} 章 · {lines.length} 句
            </span>
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label="下一章"
            disabled={chapterIndex >= chapters.length - 1}
            onClick={() => void switchChapter(1)}
          >
            <ChevronRightIcon size={18} />
          </button>
        </div>

        <div class="script-list" ref={listRef}>
          {lines.map((line, index) => {
            const active = index === lineIndex;
            return (
              <button
                type="button"
                key={line.id}
                data-line-index={index}
                class={`script-line${active ? ' is-active' : ''}${
                  line.isDialogue ? ' is-dialogue' : ''
                }`}
                aria-current={active ? 'true' : undefined}
                onClick={() => jumpToLine(index)}
              >
                <span class="script-line__no">{index + 1}</span>
                <span class={`speaker-chip${line.isDialogue ? ' speaker-chip--dialogue' : ''}`}>
                  {line.isDialogue ? '对白' : '旁白'}
                </span>
                <span class="script-line__text">{line.text}</span>
                {active && playing ? <span class="script-line__pulse" aria-hidden="true" /> : null}
              </button>
            );
          })}
          <p class="script-end">本章已排到末尾</p>
        </div>
      </div>

      <section class="deck" aria-label="播放控制">
        <div class="deck__progress">
          <div class="progress">
            <span class="progress__fill" style={{ width: `${progressPercent}%` }} />
          </div>
          <span class="deck__count">
            {lineIndex + 1} / {lines.length} 句
          </span>
        </div>

        <div class="deck__controls">
          <button
            type="button"
            class="deck__speed"
            onClick={() => setSpeedSheetOpen(true)}
            aria-label="播放倍速与快进步长"
          >
            {formatRate(snapshot.rate)}
          </button>

          <button
            type="button"
            class="deck__btn"
            onClick={() => handleSkip(-snapshot.seekStepSec)}
            aria-label={`快退 ${snapshot.seekStepSec} 秒`}
          >
            <RewindIcon size={19} />
            <span class="deck__btn-badge">{formatSeekStep(snapshot.seekStepSec)}</span>
          </button>

          <button type="button" class="deck__btn" onClick={prev} aria-label="上一句">
            <SkipBackIcon size={19} />
          </button>

          <button
            type="button"
            class="deck__play"
            onClick={() => (playing ? pause() : play())}
            aria-label={playing ? '暂停' : '播放'}
          >
            {playing ? <PauseIcon size={24} /> : <PlayIcon size={24} />}
          </button>

          <button type="button" class="deck__btn" onClick={next} aria-label="下一句">
            <SkipForwardIcon size={19} />
          </button>

          <button
            type="button"
            class="deck__btn"
            onClick={() => handleSkip(snapshot.seekStepSec)}
            aria-label={`快进 ${snapshot.seekStepSec} 秒`}
          >
            <ForwardIcon size={19} />
            <span class="deck__btn-badge">{formatSeekStep(snapshot.seekStepSec, true)}</span>
          </button>

          <button
            type="button"
            class={`deck__btn${timerLabel ? ' is-armed' : ''}`}
            onClick={() => setTimerOpen(true)}
            aria-label="定时关闭"
          >
            <AlarmIcon size={19} />
            {timerLabel ? <span class="deck__btn-badge">{timerLabel}</span> : null}
          </button>
        </div>
      </section>

      <SpeedSeekSheet
        open={speedSheetOpen}
        rate={snapshot.rate}
        seekStepSec={snapshot.seekStepSec}
        onRateChange={setRate}
        onSeekStepChange={setSeekStep}
        onClose={() => setSpeedSheetOpen(false)}
      />

      <SleepTimerModal
        open={timerOpen}
        timer={snapshot.sleepTimer}
        remainingSec={snapshot.sleepRemainingSec}
        onSelect={(mode, minutes) => setSleepTimer(mode, minutes)}
        onClose={() => setTimerOpen(false)}
      />
    </>
  );
}
