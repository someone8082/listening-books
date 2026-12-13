/**
 * 播放页（阶段 2A）：剧本句子流 + 增强播放甲板
 * 规格依据 §3.3.1：剧本式句子列表、0.5–3.0x 倍速、自定义秒数快进/快退、
 * 定时关闭、系统离线 TTS 兜底。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { CharacterProfile, ScriptLine } from '../types/models';
import { findSpeakerCharacter, speakerColorVar } from '../core/characterBinding';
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
import { ExportDialog } from '../components/ExportDialog';
import { SpeedSeekSheet } from '../components/SpeedSeekSheet';
import { CharacterSheet } from '../components/CharacterSheet';
import { AiReaderModal } from '../components/AiReaderModal';
import { annotateChapter } from '../core/aiService';
import type { TabKey } from '../components/TabBar';
import {
  jumpToLine,
  loadChapter,
  next,
  pause,
  play,
  prev,
  resumeWithSystemTts,
  setRate,
  setSeekStep,
  setSleepTimer,
  skipBy,
  seekWithinLine,
  usePlaybackProgress,
  usePlayerSnapshot,
  useRealtimeCooldown,
} from '../state/player';
import {
  addCharacter,
  applyAnnotation,
  assignLineSpeaker,
  selectChapter,
  showToast,
  useAppStore,
} from '../state/store';
interface PlayerPageProps {
  onNavigate: (tab: TabKey) => void;
}

export function PlayerPage({ onNavigate }: PlayerPageProps) {
  const snapshot = usePlayerSnapshot();
  const playback = usePlaybackProgress();
  const cooldown = useRealtimeCooldown();
  const book = useAppStore((state) => state.activeBook);
  const chapters = useAppStore((state) => state.activeChapters);
  const chapterIndex = useAppStore((state) => state.activeChapterIndex);
  const characters = useAppStore((state) => state.characters);
  const clonedVoices = useAppStore((state) => state.clonedVoices);
  const settings = useAppStore((state) => state.settings);
  const chapterForExport = chapters[chapterIndex] ?? null;

  const [speedSheetOpen, setSpeedSheetOpen] = useState(false);
  const [timerOpen, setTimerOpen] = useState(false);
  const [assignTarget, setAssignTarget] = useState<ScriptLine | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [newAssignName, setNewAssignName] = useState('');
  const [editingCharacter, setEditingCharacter] = useState<CharacterProfile | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const speakerLabel = (speakerId: string): string => {
    const character = findSpeakerCharacter(characters, speakerId);
    if (!character || character.isNarrator) return '旁白';
    return character.name;
  };

  const speakerColor = (speakerId: string): string => {
    const character = findSpeakerCharacter(characters, speakerId);
    return speakerColorVar(character?.colorIndex ?? 0);
  };

  const voiceLabel = (character: CharacterProfile): string => {
    if (character.engine === 'mimo_clone') {
      const voice = clonedVoices.find((item) => item.id === character.clonedVoiceId);
      return `克隆 · ${voice?.name ?? '未绑定'}`;
    }
    if (character.engine === 'mimo_preset') return `预置 · ${character.presetVoice ?? '默认'}`;
    if (character.engine === 'mimo_design') return '捏声';
    if (character.engine === 'custom_tts') return '自定义';
    return '离线';
  };

  const applyAssignment = async (speakerId: string, labelOverride?: string): Promise<void> => {
    const target = assignTarget;
    setAssignTarget(null);
    if (!target) return;
    const wasPlaying = snapshot.status === 'playing';
    const updated = await assignLineSpeaker(snapshot.chapterId, target.id, speakerId);
    if (!updated) return;
    loadChapter(updated, snapshot.lineIndex);
    if (wasPlaying) play();
    showToast(`已改派给「${labelOverride ?? speakerLabel(speakerId)}」`, 'success');
  };

  const createAndAssign = async (): Promise<void> => {
    if (!newAssignName.trim()) {
      showToast('请填写角色名', 'error');
      return;
    }
    const created = await addCharacter(newAssignName.trim());
    if (!created) return;
    setNewAssignName('');
    await applyAssignment(created.id, created.name);
  };

  const runAnnotateChapter = async (): Promise<void> => {
    const chapter = chapters[chapterIndex];
    if (!book || !chapter) return;
    if (!settings.llm.apiKey.trim() || !settings.llm.baseUrl.trim() || !settings.llm.model.trim()) {
      showToast('请先在设置页填写 AI 解析模型（LLM）', 'error');
      return;
    }
    setAiBusy(true);
    try {
      const result = await annotateChapter(settings.llm, {
        lines: chapter.lines.map((l) => l.text),
        lineIsDialogue: chapter.lines.map((l) => l.isDialogue),
        manualSpeakerFlags: chapter.lines.map((l) => Boolean(l.manualSpeaker)),
        knownNames: characters.map((c) => c.name),
        knownCharacters: characters
          .filter((c) => !c.isNarrator)
          .map((c) => ({
            name: c.name,
            aliases: c.aliases,
            gender: c.gender,
            ageGroup: c.ageGroup,
          })),
        detailedDirecting: false,
      });
      const outcome = await applyAnnotation(book.id, chapter.id, result);
      if (outcome.partial) {
        showToast(
          `本章部分解析（仍有 ${outcome.omittedDialogueCount} 句对白未归属，已保留原说话人，可点击重试）`,
          'info',
        );
      } else {
        showToast('已 AI 解析本章', 'success');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'AI 解析失败', 'error');
    } finally {
      setAiBusy(false);
    }
  };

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
  const hasAudioProgress = (playback.durationSec ?? 0) > 0;
  const barPercent = hasAudioProgress
    ? Math.min(100, ((playback.positionSec || 0) / (playback.durationSec ?? 1)) * 100)
    : progressPercent;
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

        <div class="player-tools">
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            disabled={aiBusy}
            onClick={() => void runAnnotateChapter()}
          >
            {aiBusy
              ? 'AI 解析中…'
              : chapterForExport?.aiAnnotationStatus === 'partial'
                ? `重试 AI 解析（漏 ${chapterForExport.aiOmittedDialogues ?? 0} 句）`
                : 'AI 解析本章'}
          </button>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => setReaderOpen(true)}>
            AI 阅读
          </button>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => setExportOpen(true)}>
            导出本章音频
          </button>
        </div>

        <div class="script-list" ref={listRef}>
          {lines.map((line, index) => {
            const active = index === lineIndex;
            return (
              <div
                key={line.id}
                data-line-index={index}
                class={`script-line${active ? ' is-active' : ''}${line.skip ? ' is-skip' : ''}`}
                aria-current={active ? 'true' : undefined}
                title={line.skip ? '音效/跳过行，不朗读' : undefined}
              >
                <span class="script-line__no">{index + 1}</span>
                <button
                  type="button"
                  class="speaker-chip speaker-chip--button"
                  style={{ color: speakerColor(line.speakerId) }}
                  title="点击改派说话人"
                  onClick={() => setAssignTarget(line)}
                >
                  {speakerLabel(line.speakerId)}
                </button>
                <button
                  type="button"
                  class="script-line__text-btn"
                  onClick={() => jumpToLine(index)}
                >
                  <span class="script-line__text">{line.text}</span>
                </button>
                {active && playing ? <span class="script-line__pulse" aria-hidden="true" /> : null}
              </div>
            );
          })}
          <p class="script-end">本章已排到末尾</p>
        </div>
      </div>

      <section class="deck" aria-label="播放控制">
        {cooldown.active ? (
          <div class="cooldown-inline" role="status">
            <span class="cooldown-inline__text">
              MiMo 限流冷却 <strong>{cooldown.remainingSec}s</strong> 后自动续播
              {cooldown.attempt > 1 ? `（第 ${cooldown.attempt} 次重试）` : ''}
            </span>
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              onClick={() => resumeWithSystemTts()}
            >
              改用离线音色继续
            </button>
          </div>
        ) : null}
        <div class="deck__progress">
          <div
            class={`progress${hasAudioProgress ? ' progress--seek' : ''}`}
            role="slider"
            aria-label="句内播放进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(barPercent)}
            onClick={(event) => {
              if (!hasAudioProgress) return;
              const rect = event.currentTarget.getBoundingClientRect();
              if (rect.width <= 0) return;
              seekWithinLine((event.clientX - rect.left) / rect.width);
            }}
          >
            <span class="progress__fill" style={{ width: `${barPercent}%` }} />
          </div>
          <span class="deck__count">
            {hasAudioProgress
              ? `${formatRemaining(playback.positionSec)} / ${formatRemaining(
                  playback.durationSec ?? 0,
                )}`
              : `${lineIndex + 1} / ${lines.length} 句`}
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

      {assignTarget ? (
        <div class="scrim" role="presentation" onClick={() => setAssignTarget(null)}>
          <div
            class="modal"
            role="dialog"
            aria-modal="true"
            aria-label="改派说话人"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 class="modal__title">这句由谁读？</h2>
            <p class="modal__body">
              「{assignTarget.text.slice(0, 36)}
              {assignTarget.text.length > 36 ? '…' : ''}」
            </p>
            <div class="assign-list">
              {characters.map((character) => {
                const current =
                  findSpeakerCharacter(characters, assignTarget.speakerId)?.id === character.id;
                return (
                  <div key={character.id} class={`assign-item${current ? ' is-current' : ''}`}>
                    <button
                      type="button"
                      class="assign-item__main"
                      onClick={() => void applyAssignment(character.id)}
                    >
                      <span
                        class="assign-item__name"
                        style={{ color: speakerColorVar(character.colorIndex) }}
                      >
                        {character.name}
                      </span>
                      <span class="assign-item__voice">{voiceLabel(character)}</span>
                      {current ? <span class="chip chip--accent">当前</span> : null}
                    </button>
                    <button
                      type="button"
                      class="icon-btn"
                      aria-label={`编辑「${character.name}」音色`}
                      title="换音色"
                      onClick={() => {
                        setAssignTarget(null);
                        setEditingCharacter(character);
                      }}
                    >
                      <SoundWaveIcon size={16} />
                    </button>
                  </div>
                );
              })}
            </div>

            <div class="assign-new">
              <input
                type="text"
                class="text-input"
                placeholder="新建角色名，如：阿棠"
                value={newAssignName}
                onInput={(event) => setNewAssignName(event.currentTarget.value)}
              />
              <button
                type="button"
                class="btn btn--primary btn--sm"
                onClick={() => void createAndAssign()}
              >
                + 新建并指派
              </button>
            </div>

            <div class="modal__actions">
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                onClick={() => setAssignTarget(null)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <ExportDialog
        open={exportOpen}
        chapter={chapterForExport}
        bookTitle={book?.title ?? '未命名'}
        onClose={() => setExportOpen(false)}
      />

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

      <CharacterSheet
        open={editingCharacter !== null}
        character={editingCharacter}
        onClose={() => setEditingCharacter(null)}
      />

      <AiReaderModal
        open={readerOpen}
        book={book}
        chapters={chapters}
        llm={settings.llm}
        currentChapterIndex={chapterIndex}
        onClose={() => setReaderOpen(false)}
      />
    </>
  );
}
