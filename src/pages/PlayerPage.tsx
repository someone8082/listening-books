/**
 * 播放页（阶段 2A）：剧本句子流 + 增强播放甲板
 * 规格依据 §3.3.1：剧本式句子列表、0.5–3.0x 倍速、自定义秒数快进/快退、
 * 定时关闭、系统离线 TTS 兜底。
 */

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { CharacterProfile, ScriptLine } from '../types/models';
import { findSpeakerCharacter, speakerColorVar } from '../core/characterBinding';
import { getCachedAudioPresenceBatch, subscribeAudioCacheChanged } from '../core/audioCache';
import { playAudioBlob, type AudioPlaybackHandle } from '../core/voiceRecorder';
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
import {
  aiAnnotationProgress,
  shouldRetryChapterDetailed,
  startAnnotateChapter,
} from '../state/aiAnnotation';
import type { TabKey } from '../components/TabBar';
import {
  jumpToLine,
  loadChapter,
  next,
  pause,
  play,
  playFromOffset,
  prev,
  resumeWithSystemTts,
  setRate,
  setSeekStep,
  setSleepTimer,
  skipBy,
  seekWithinLine,
  syncLoadedChapter,
  usePlaybackProgress,
  usePlayerSnapshot,
  useRealtimeCooldown,
  computeSegmentCacheKey,
  forceSynthesizeLineAudio,
  planChapterSegments,
  playerEngine,
} from '../state/player';
import { idleCacheProgress } from '../state/idleCache';
import {
  appStore,
  addCharacter,
  assignLineSpeaker,
  saveLineCorrection,
  selectChapter,
  showToast,
  useAppStore,
} from '../state/store';
import { LineCorrectionSheet, type LineCorrectionDraft } from '../components/LineCorrectionSheet';
interface PlayerPageProps {
  onNavigate: (tab: TabKey) => void;
}

export function isLineCorrectionContextCurrent(input: {
  signalAborted: boolean;
  sequence: number;
  currentSequence: number;
  activeBookId: string | null;
  expectedBookId: string | undefined;
  playerChapterId: string | undefined;
  expectedChapterId: string;
  chapterHasLine: boolean;
}): boolean {
  return (
    !input.signalAborted &&
    input.sequence === input.currentSequence &&
    input.activeBookId === input.expectedBookId &&
    input.playerChapterId === input.expectedChapterId &&
    input.chapterHasLine
  );
}

/**
 * 试听/重合成结束后是否还允许「恢复原来的句子和播放态」。
 * 只在上下文未变、用户没挪到别的句、也没开始新播放时才恢复，避免旧操作把新播放拉回旧进度。
 */
export function isCorrectionRestoreContextCurrent(input: {
  activeBookId: string | null;
  expectedBookId: string | undefined;
  playerChapterId: string | undefined;
  restoreChapterId: string;
  playerLineIndex: number;
  restoreLineIndex: number;
  playerStatus: string;
}): boolean {
  return (
    input.activeBookId === input.expectedBookId &&
    input.playerChapterId === input.restoreChapterId &&
    input.playerLineIndex === input.restoreLineIndex &&
    input.playerStatus !== 'playing'
  );
}

export interface CorrectionRestorePoint {
  sequence: number;
  wasPlaying: boolean;
  chapterId: string;
  lineIndex: number;
  positionSec?: number;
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
  const [correctionTarget, setCorrectionTarget] = useState<ScriptLine | null>(null);
  const [correctionBusy, setCorrectionBusy] = useState<'preview' | 'save' | null>(null);
  const [cacheStates, setCacheStates] = useState<Record<string, 'querying' | 'cached-indexeddb' | 'cached-native' | 'missing'>>({});
  const [cacheRefreshTick, setCacheRefreshTick] = useState(0);
  const correctionAbortRef = useRef<AbortController | null>(null);
  const correctionSeqRef = useRef(0);
  const previewHandleRef = useRef<AudioPlaybackHandle | null>(null);
  const correctionRestoreRef = useRef<CorrectionRestorePoint | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);
  const [aiSnap, setAiSnap] = useState(aiAnnotationProgress.get);
  const listRef = useRef<HTMLDivElement>(null);
  const plannedChapter = useMemo(
    () => planChapterSegments(chapters[chapterIndex]?.lines ?? []),
    [chapters, chapterIndex, characters, settings, book?.castMode, book?.defaultClonedVoiceId],
  );

  useEffect(() => {
    const sync = (): void => setAiSnap(aiAnnotationProgress.get());
    const unsub = aiAnnotationProgress.subscribe(sync);
    sync();
    return unsub;
  }, []);

  useEffect(() => {
    // 换书/换章只清理本页的逐句校正状态；不能 stop 共享 audioBackend——
    // 那会把切章后刚开始的新播放停掉（旧校正操作不得影响新播放）。
    correctionAbortRef.current?.abort();
    previewHandleRef.current?.stop();
    previewHandleRef.current = null;
    correctionRestoreRef.current = null;
    correctionAbortRef.current = null;
    correctionSeqRef.current += 1;
    setCorrectionBusy(null);
    setCorrectionTarget(null);
  }, [book?.id, snapshot.chapterId]);

  useEffect(() => {
    const chapter = chapters[chapterIndex];
    if (!chapter) {
      setCacheStates({});
      return;
    }
    const bookId = book?.id;
    const chapterId = chapter.id;
    let cancelled = false;
    const next: Record<string, 'querying' | 'cached-indexeddb' | 'cached-native' | 'missing'> = {};
    const keys = new Set<string>();
    for (const segment of plannedChapter.segments) {
      const key = computeSegmentCacheKey(plannedChapter.plans[segment.startIndex], segment);
      keys.add(key);
      next[key] = 'querying';
    }
    setCacheStates(next);
    void getCachedAudioPresenceBatch([...keys]).then((presence) => {
      if (cancelled) return;
      if (appStore.get().activeBookId !== bookId || playerEngine.getSnapshot().chapterId !== chapterId) return;
      setCacheStates((current) => ({ ...current, ...presence }));
    });
    return () => {
      cancelled = true;
    };
  }, [chapters, chapterIndex, characters, settings, book?.id, book?.castMode, book?.defaultClonedVoiceId, plannedChapter, cacheRefreshTick]);

  useEffect(() => {
    const bump = (): void => setCacheRefreshTick((tick) => tick + 1);
    const unsubCache = subscribeAudioCacheChanged(bump);
    const unsubIdle = idleCacheProgress.subscribe(bump);
    return () => {
      unsubCache();
      unsubIdle();
    };
  }, []);

  const lineCacheKeys = useMemo(() => {
    const keys: (string | undefined)[] = [];
    for (const segment of plannedChapter.segments) {
      const key = computeSegmentCacheKey(plannedChapter.plans[segment.startIndex], segment);
      for (let i = segment.startIndex; i <= segment.endIndex; i += 1) keys[i] = key;
    }
    return keys;
  }, [plannedChapter]);

  useEffect(() => () => correctionAbortRef.current?.abort(), []);
  const aiBusy = aiSnap?.status === 'running';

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

  const runAnnotateChapter = (): void => {
    const chapter = chapters[chapterIndex];
    if (!book || !chapter) return;
    void startAnnotateChapter({
      bookId: book.id,
      bookTitle: book.title,
      chapterIndex,
      detailedDirecting: shouldRetryChapterDetailed(chapter, book.pendingReparse),
    });
  };

  const cacheStatusForLine = (lineIndex: number): 'querying' | 'cached-indexeddb' | 'cached-native' | 'missing' => {
    const key = lineCacheKeys[lineIndex];
    return key ? (cacheStates[key] ?? 'querying') : 'missing';
  };

  const correctionContextIsCurrent = (line: ScriptLine, sequence: number, signal: AbortSignal): boolean => {
    const current = appStore.get();
    const player = playerEngine.getSnapshot();
    return isLineCorrectionContextCurrent({
      signalAborted: signal.aborted,
      sequence,
      currentSequence: correctionSeqRef.current,
      activeBookId: current.activeBookId,
      expectedBookId: book?.id,
      playerChapterId: player.chapterId,
      expectedChapterId: snapshot.chapterId,
      chapterHasLine: current.activeChapters.some(
        (chapter) => chapter.id === snapshot.chapterId && chapter.lines.some((item) => item.id === line.id),
      ),
    });
  };

  const restoreAfterCorrection = (
    wasPlaying: boolean,
    chapterId: string,
    lineIndex: number,
    positionSec = 0,
  ): void => {
    const currentState = appStore.get();
    const chapter = currentState.activeChapters.find((item) => item.id === chapterId);
    if (!chapter || lineIndex < 0 || lineIndex >= chapter.lines.length) return;
    loadChapter(chapter, lineIndex, { skipFlush: true });
    if (wasPlaying) {
      if (positionSec > 0) playFromOffset(positionSec);
      else play();
    }
  };

  const restoreAfterPreview = (restore: CorrectionRestorePoint): void => {
    const currentState = appStore.get();
    const snap = playerEngine.getSnapshot();
    if (
      !isCorrectionRestoreContextCurrent({
        activeBookId: currentState.activeBookId,
        expectedBookId: book?.id,
        playerChapterId: snap.chapterId,
        restoreChapterId: restore.chapterId,
        playerLineIndex: snap.lineIndex,
        restoreLineIndex: restore.lineIndex,
        playerStatus: snap.status,
      })
    ) {
      return;
    }
    restoreAfterCorrection(restore.wasPlaying, restore.chapterId, restore.lineIndex, restore.positionSec ?? 0);
  };

  const closeCorrection = (): void => {
    correctionSeqRef.current += 1;
    correctionAbortRef.current?.abort();
    correctionAbortRef.current = null;
    previewHandleRef.current?.stop();
    previewHandleRef.current = null;
    setCorrectionBusy(null);
    setCorrectionTarget(null);
    const restore = correctionRestoreRef.current;
    correctionRestoreRef.current = null;
    if (restore) restoreAfterPreview(restore);
  };

  const previewCorrection = async (line: ScriptLine, draft: LineCorrectionDraft): Promise<void> => {
    correctionAbortRef.current?.abort();
    const controller = new AbortController();
    correctionAbortRef.current = controller;
    const sequence = correctionSeqRef.current + 1;
    correctionSeqRef.current = sequence;
    const wasPlaying = snapshot.status === 'playing';
    const chapterId = snapshot.chapterId;
    const playbackLineIndex = snapshot.lineIndex;
    correctionRestoreRef.current = wasPlaying
      ? { sequence, wasPlaying, chapterId, lineIndex: playbackLineIndex, positionSec: playback.positionSec }
      : null;
    if (wasPlaying) pause();
    setCorrectionBusy('preview');
    try {
      const previewLine: ScriptLine = {
        ...line,
        speakerId: draft.speakerId,
        styleTag: draft.styleTag,
        inlineTag: draft.inlineTag,
        directingHint: draft.directingHint,
        manualDirecting: draft.directingTouched || line.manualDirecting,
      };
      const result = await forceSynthesizeLineAudio(previewLine, {
        cacheMode: 'preview',
        signal: controller.signal,
      });
      if (!correctionContextIsCurrent(line, sequence, controller.signal)) return;
      const previewBytes = new Uint8Array(result.bytes);
      const handle = playAudioBlob(new Blob([previewBytes.buffer], { type: result.mimeType }), {
        rate: snapshot.rate,
      });
      previewHandleRef.current = handle;
      const onAbort = (): void => handle.stop();
      controller.signal.addEventListener('abort', onAbort, { once: true });
      await handle.finished.catch(() => undefined);
      controller.signal.removeEventListener('abort', onAbort);
      if (previewHandleRef.current === handle) previewHandleRef.current = null;
      if (!correctionContextIsCurrent(line, sequence, controller.signal)) return;
    } catch (error) {
      if (!controller.signal.aborted) showToast(error instanceof Error ? error.message : '试听失败', 'error');
    } finally {
      if (correctionSeqRef.current === sequence) {
        setCorrectionBusy(null);
        correctionAbortRef.current = null;
      }
      const restore = correctionRestoreRef.current;
      if (restore && restore.sequence === sequence) {
        correctionRestoreRef.current = null;
        restoreAfterPreview(restore);
      }
    }
  };

  const saveCorrection = async (line: ScriptLine, draft: LineCorrectionDraft): Promise<void> => {
    correctionAbortRef.current?.abort();
    const controller = new AbortController();
    correctionAbortRef.current = controller;
    const sequence = correctionSeqRef.current + 1;
    correctionSeqRef.current = sequence;
    const wasPlaying = snapshot.status === 'playing';
    const chapterId = snapshot.chapterId;
    const playbackLineIndex = snapshot.lineIndex;
    correctionRestoreRef.current = wasPlaying
      ? { sequence, wasPlaying, chapterId, lineIndex: playbackLineIndex, positionSec: playback.positionSec }
      : null;
    pause();
    setCorrectionBusy('save');
    try {
      showToast('正在重新合成，将消耗 TTS API 额度', 'info');
      const correctedLine: ScriptLine = {
        ...line,
        speakerId: draft.speakerId,
        styleTag: draft.styleTag,
        inlineTag: draft.inlineTag,
        directingHint: draft.directingHint,
        manualDirecting: draft.directingTouched || line.manualDirecting,
        audioVersion: (line.audioVersion ?? 0) + 1,
      };
      const result = await forceSynthesizeLineAudio(correctedLine, {
        cacheMode: 'replace',
        signal: controller.signal,
      });
      if (!correctionContextIsCurrent(line, sequence, controller.signal)) return;
      const updated = await saveLineCorrection(chapterId, line.id, {
        ...(draft.speakerId !== line.speakerId ? { speakerId: draft.speakerId } : {}),
        ...(draft.directingTouched
          ? {
              styleTag: draft.styleTag,
              inlineTag: draft.inlineTag,
              directingHint: draft.directingHint,
            }
          : {}),
        audioVersion: correctedLine.audioVersion,
      });
      if (!correctionContextIsCurrent(line, sequence, controller.signal) || !updated) return;
      correctionRestoreRef.current = null;
      loadChapter(updated, updated.lines.findIndex((item) => item.id === line.id), { skipFlush: true });
      setCorrectionTarget(null);
      showToast(result.cacheUpdated ? '已保存并替换这一句音频' : '已保存这一句修正', 'success');
      if (wasPlaying) play();
    } catch (error) {
      if (!controller.signal.aborted) showToast(error instanceof Error ? error.message : '重新合成失败，已保留原音频', 'error');
      const snap = playerEngine.getSnapshot();
      if (
        correctionSeqRef.current === sequence &&
        isCorrectionRestoreContextCurrent({
          activeBookId: appStore.get().activeBookId,
          expectedBookId: book?.id,
          playerChapterId: snap.chapterId,
          restoreChapterId: chapterId,
          playerLineIndex: snap.lineIndex,
          restoreLineIndex: playbackLineIndex,
          playerStatus: snap.status,
        })
      ) {
        correctionRestoreRef.current = null;
        restoreAfterCorrection(wasPlaying, chapterId, playbackLineIndex);
      }
    } finally {
      if (correctionSeqRef.current === sequence) {
        setCorrectionBusy(null);
        correctionAbortRef.current = null;
      }
    }
  };

  const saveCorrectionOnly = async (line: ScriptLine, draft: LineCorrectionDraft): Promise<void> => {
    const chapterId = snapshot.chapterId;
    const updated = await saveLineCorrection(chapterId, line.id, {
      ...(draft.speakerId !== line.speakerId ? { speakerId: draft.speakerId } : {}),
      ...(draft.directingTouched
        ? { styleTag: draft.styleTag, inlineTag: draft.inlineTag, directingHint: draft.directingHint }
        : {}),
    });
    if (!updated) return;
    if (appStore.get().activeBookId !== book?.id) return;
    // 仅保存：把修改后的章节数据同步给已加载的播放器，不重载章节、不改当前句索引、
    // 不重设播放态，也不发起任何合成请求（在线播放中更不得跳回被修改的句子）。
    syncLoadedChapter(updated);
    setCorrectionTarget(null);
    showToast('已保存逐句修改（未发起合成）', 'success');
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
            {aiBusy && aiSnap?.bookId !== book?.id
              ? '其他书籍解析中'
              : aiBusy
              ? 'AI 解析中…'
              : chapterForExport?.aiAnnotationStatus === 'partial'
                ? (chapterForExport.aiOmittedDialogues ?? 0) > 0
                  ? `重试 AI 解析（漏 ${chapterForExport.aiOmittedDialogues} 句）`
                  : (chapterForExport.aiOmittedDetailed ?? 0) > 0
                    ? `重试精标（漏 ${chapterForExport.aiOmittedDetailed} 句）`
                    : '重试 AI 解析（未完成）'
                : 'AI 解析本章'}
          </button>
          <button type="button" class="btn btn--ghost btn--sm" onClick={() => setReaderOpen(true)}>
            AI 阅读
          </button>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            aria-label="导出本章音频"
            data-testid="export-chapter-btn"
            onClick={() => setExportOpen(true)}
          >
            导出本章音频
          </button>
        </div>

        <div class="script-list" ref={listRef}>
          {lines.map((line, index) => {
            const active = index === lineIndex;
            const cacheStatus = cacheStatusForLine(index);
            const cacheLabel =
              cacheStatus === 'querying'
                ? '查询缓存…'
                : cacheStatus === 'cached-indexeddb'
                  ? '已缓存 · 本地'
                  : cacheStatus === 'cached-native'
                    ? '已缓存 · 设备'
                    : '未缓存';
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
                <div class="script-line__meta">
                  {line.styleTag ? <span class="script-line__tag">{line.styleTag}</span> : null}
                  {line.inlineTag ? <span class="script-line__tag">{line.inlineTag}</span> : null}
                  <span class={`script-line__cache script-line__cache--${cacheStatus}`}>
                    {cacheLabel}
                  </span>
                </div>
                <button
                  type="button"
                  class="script-line__text-btn"
                  onClick={() => jumpToLine(index)}
                >
                  <span class="script-line__text">{line.text}</span>
                </button>
                <button
                  type="button"
                  class="script-line__more"
                  aria-label={`编辑第 ${index + 1} 句`}
                  title="编辑本句"
                  onClick={() => setCorrectionTarget(line)}
                >
                  ···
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
            tabIndex={hasAudioProgress ? 0 : -1}
            aria-label="句内播放进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(barPercent)}
            onPointerDown={(event) => {
              if (!hasAudioProgress) return;
              const el = event.currentTarget;
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0) return;
              try {
                el.setPointerCapture(event.pointerId);
              } catch {
                // ignore
              }
              seekWithinLine((event.clientX - rect.left) / rect.width);
            }}
            onPointerMove={(event) => {
              if (!hasAudioProgress || (event.buttons & 1) === 0) return;
              const rect = event.currentTarget.getBoundingClientRect();
              if (rect.width <= 0) return;
              seekWithinLine((event.clientX - rect.left) / rect.width);
            }}
            onKeyDown={(event) => {
              if (!hasAudioProgress) return;
              if (event.key === 'ArrowLeft') {
                event.preventDefault();
                handleSkip(-snapshot.seekStepSec);
              } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                handleSkip(snapshot.seekStepSec);
              }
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

      <LineCorrectionSheet
        open={correctionTarget !== null}
        line={correctionTarget}
        characters={characters}
        busy={correctionBusy}
        onPreview={(draft) => {
          if (correctionTarget) void previewCorrection(correctionTarget, draft);
        }}
        onSave={(draft) => {
          if (correctionTarget) void saveCorrection(correctionTarget, draft);
        }}
        onSaveOnly={(draft) => {
          if (correctionTarget) void saveCorrectionOnly(correctionTarget, draft);
        }}
        onClose={closeCorrection}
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
