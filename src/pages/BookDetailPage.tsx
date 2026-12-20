/**
 * 本书页（阶段 2A）：章节目录 + 从当前章开始朗读
 * 角色与音色绑定（阶段 2B）会在本页顶部补上「多人配音 / 单音色通读」切换。
 */

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Chapter, CharacterProfile, ClonedVoice } from '../types/models';
import { ChapterPreviewDialog } from '../components/ChapterPreviewDialog';
import { CharacterDisambiguationModal } from '../components/CharacterDisambiguationModal';
import { CharacterSheet } from '../components/CharacterSheet';
import { VoiceCloneSheet } from '../components/VoiceCloneSheet';
import { IdleCacheDialog } from '../components/IdleCacheDialog';
import { speakerColorVar } from '../core/characterBinding';
import {
  detectDisambiguationCandidates,
  type DisambiguationCandidate,
} from '../core/characterDisambiguation';
import { matchVoicesToCharacters } from '../core/aiService';
import { MimoRateLimitError } from '../core/mimoTts';
import { synthesizeThroughGateway } from '../core/synthesisGateway';
import { createAudioBlob, playAudioBlob, type AudioPlaybackHandle } from '../core/voiceRecorder';
import { BookOpenIcon, ChevronRightIcon, PlayIcon, PlusIcon, SoundWaveIcon, SparklesIcon } from '../components/icons';
import type { TabKey } from '../components/TabBar';
import {
  type AiAnnotationProgress,
  aiAnnotationProgress,
  aiDetailedDirectingStore,
  cancelAiAnnotation,
  isAiAnnotationRunning,
  stopAiAnnotationAndWait,
  switchAnnotation,
  discardPendingBookReparse,
  resumeBookReparse,
  setAiDetailedDirecting,
  shouldRetryChapterDetailed,
  startAnnotateBook,
  startAnnotateChapter,
} from '../state/aiAnnotation';
import { idleCacheProgress, pendingOpenIdleCacheDialogBookId } from '../state/idleCache';
import { play } from '../state/player';
import { ExternalAnnotationPage } from './settings/ExternalAnnotationPage';
import { registerAndroidBackHandler } from '../state/androidBack';
import {
  addCharacter,
  appStore,
  openBook,
  applyVoiceMatches,
  mergeCharacters,
  resumeFromProgress,
  selectChapter,
  setCastMode,
  setBookDefaultClonedVoice,
  showToast,
  useAppStore,
} from '../state/store';

export function annotationHint(
  currentId: string,
  task: Pick<AiAnnotationProgress, 'bookId' | 'bookTitle' | 'status' | 'message'> | null,
  remaining: number,
): string {
  if (!task) return '';
  if (task.bookId === currentId) return task.message;
  if (task.status !== 'running') return '';
  const action = remaining > 0
    ? `本书进度已保留，剩 ${remaining} 章。请等该任务结束，或切回该书暂停后，再继续本书解析。`
    : '请等该任务结束，或切回该书暂停后，再解析本书。';
  return `《${task.bookTitle}》正在后台解析。${action}`;
}

export function resolveBookDefaultVoiceId(
  book: { defaultClonedVoiceId?: string },
  voices: readonly ClonedVoice[],
  globalDefaultVoiceId?: string,
): string | undefined {
  const validIds = new Set(voices.map((voice) => voice.id));
  if (book.defaultClonedVoiceId && validIds.has(book.defaultClonedVoiceId)) return book.defaultClonedVoiceId;
  return globalDefaultVoiceId && validIds.has(globalDefaultVoiceId) ? globalDefaultVoiceId : undefined;
}

export interface BookDefaultVoiceState {
  selectedValue: string;
  effectiveId?: string;
  source: 'book' | 'global' | 'none';
  staleBookVoiceId?: string;
  fallbackNote?: string;
}

/** 选择框绑定本书自己的 override（空串=跟随全局），不把有效全局值冒充成本书设置。 */
export function getBookDefaultVoiceState(
  book: { defaultClonedVoiceId?: string },
  voices: readonly ClonedVoice[],
  globalDefaultVoiceId?: string,
): BookDefaultVoiceState {
  const byId = new Map(voices.map((voice) => [voice.id, voice]));
  const overrideId = book.defaultClonedVoiceId?.trim() || undefined;
  const bookVoice = overrideId ? byId.get(overrideId) : undefined;
  const globalVoice = globalDefaultVoiceId ? byId.get(globalDefaultVoiceId) : undefined;
  const effectiveVoice = bookVoice ?? globalVoice;
  const staleBookVoiceId = overrideId && !bookVoice ? overrideId : undefined;
  return {
    selectedValue: bookVoice?.id ?? '',
    effectiveId: effectiveVoice?.id,
    source: bookVoice ? 'book' : globalVoice ? 'global' : 'none',
    staleBookVoiceId,
    fallbackNote: staleBookVoiceId
      ? globalVoice
        ? `原选定音色已删除，当前回退到全局默认「${globalVoice.name}」。`
        : '原选定音色已删除，当前没有可用默认克隆音色，将按预置或系统音色回退。'
      : undefined,
  };
}

const ENGINE_LABEL: Record<CharacterProfile['engine'], string> = {
  mimo_clone: '克隆',
  mimo_design: '捏声',
  mimo_preset: '预置',
  custom_tts: '自定义',
  system_tts: '离线',
};

const numberFormat = new Intl.NumberFormat('zh-CN');

function formatChars(chars: number): string {
  if (chars >= 10000) return `${(chars / 10000).toFixed(1)} 万字`;
  return `${numberFormat.format(chars)} 字`;
}

interface BookDetailPageProps {
  onNavigate: (tab: TabKey) => void;
}

export function BookDetailPage({ onNavigate }: BookDetailPageProps) {
  const book = useAppStore((state) => state.activeBook);
  const chapters = useAppStore((state) => state.activeChapters);
  const activeIndex = useAppStore((state) => state.activeChapterIndex);
  const loading = useAppStore((state) => state.chaptersLoading);
  const characters = useAppStore((state) => state.characters);
  const clonedVoices = useAppStore((state) => state.clonedVoices);
  const settings = useAppStore((state) => state.settings);
  const forceSingleVoice = useAppStore((state) => state.settings.playback.forceSingleVoice);
  // 设置页的全局单音色开关会覆盖书籍级设置，角标必须跟着显示真实生效的模式
  const singleVoice = book ? book.castMode === 'single' || forceSingleVoice : false;

  const [view, setView] = useState<'chapters' | 'cast'>('chapters');
  const [externalBookId, setExternalBookId] = useState<string | null>(null);
  useEffect(() => {
    if (!externalBookId) return;
    return registerAndroidBackHandler(() => {
      setExternalBookId(null);
      return true;
    });
  }, [externalBookId]);
  const [previewChapter, setPreviewChapter] = useState<Chapter | null>(null);
  const [idleCacheOpen, setIdleCacheOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [voiceSheetOpen, setVoiceSheetOpen] = useState(false);
  const [voicePreviewing, setVoicePreviewing] = useState(false);
  const voicePreviewRef = useRef<AudioPlaybackHandle | null>(null);
  const [disambiguationOpen, setDisambiguationOpen] = useState(false);
  const [editingCharacter, setEditingCharacter] = useState<CharacterProfile | null>(null);
  const [newCharacterName, setNewCharacterName] = useState('');
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mergeTarget, setMergeTarget] = useState('');
  const [detailedDirecting, setDetailedDirectingView] = useState(aiDetailedDirectingStore.get);
  const [pendingSwitch, setPendingSwitch] = useState<{ from: string; to: string } | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [matchBusy, setMatchBusy] = useState(false);
  const [aiSnap, setAiSnap] = useState(aiAnnotationProgress.get);
  useEffect(() => {
    if (pendingSwitch && (aiSnap?.bookId !== pendingSwitch.from || aiSnap.status !== 'running'
      || book?.id !== pendingSwitch.to)) setPendingSwitch(null);
  }, [aiSnap?.bookId, aiSnap?.status, book?.id, pendingSwitch]);
  const [cacheSnap, setCacheSnap] = useState(idleCacheProgress.get);

  useEffect(() => {
    const syncCache = (): void => setCacheSnap(idleCacheProgress.get());
    const unsubCache = idleCacheProgress.subscribe(syncCache);
    syncCache();
    const syncAi = (): void => setAiSnap(aiAnnotationProgress.get());
    const unsubAi = aiAnnotationProgress.subscribe(syncAi);
    syncAi();
    const syncDirecting = (): void => setDetailedDirectingView(aiDetailedDirectingStore.get());
    const unsubDirecting = aiDetailedDirectingStore.subscribe(syncDirecting);
    syncDirecting();
    return () => {
      unsubCache();
      unsubAi();
      unsubDirecting();
    };
  }, []);

  useEffect(() => {
    const tryOpen = (): void => {
      const target = pendingOpenIdleCacheDialogBookId.get();
      if (target != null && (target === '' || target === book?.id)) {
        setIdleCacheOpen(true);
        pendingOpenIdleCacheDialogBookId.set(null);
      }
    };
    tryOpen();
    return pendingOpenIdleCacheDialogBookId.subscribe(tryOpen);
  }, [book?.id]);

  const disambiguationCandidates = useMemo(
    () => detectDisambiguationCandidates(characters, chapters),
    [characters, chapters],
  );
  const candidateByPrimaryId = useMemo(() => {
    const map = new Map<string, DisambiguationCandidate>();
    for (const c of disambiguationCandidates) {
      if (!map.has(c.primaryCharacterId)) map.set(c.primaryCharacterId, c);
    }
    return map;
  }, [disambiguationCandidates]);

  if (book && externalBookId === book.id) {
    return <ExternalAnnotationPage onBack={() => setExternalBookId(null)} />;
  }
  if (!book) {
    return (
      <div class="empty-state">
        <span class="empty-state__art">
          <BookOpenIcon size={44} />
        </span>
        <h3 class="empty-state__title">还没有打开任何书</h3>
        <p class="empty-state__desc">先去书架选一本，这里会列出它的章节目录。</p>
        <button type="button" class="btn btn--primary" onClick={() => onNavigate('shelf')}>
          去书架
        </button>
      </div>
    );
  }

  const totalLines = chapters.reduce((sum, chapter) => sum + chapter.lines.length, 0);
  const initial = book.title.trim().charAt(0) || '书';
  const resumeIndex = Math.min(Math.max(0, book.lastChapterIndex), Math.max(0, chapters.length - 1));
  const resumeLineIndex = Math.max(0, book.lastLineIndex);
  const hasProgress = book.lastChapterIndex > 0 || resumeLineIndex > 0;

  const unparsedCount = chapters.filter(
    (c) => !c.aiAnnotated || c.aiAnnotationStatus === 'partial',
  ).length;
  const sameBookAiSnap = aiSnap && aiSnap.bookId === book.id ? aiSnap : null;
  const aiRunning = sameBookAiSnap?.status === 'running';
  const otherTask = aiSnap?.status === 'running' && aiSnap.bookId !== book.id ? aiSnap : null;
  const aiBusy = aiSnap?.status === 'running' || matchBusy || switchBusy;
  const bookPendingReparse =
    book.pendingReparse && book.pendingReparse.remainingChapterIds.length > 0
      ? book.pendingReparse
      : null;

  const aiHint = annotationHint(book.id, aiSnap, bookPendingReparse?.remainingChapterIds.length ?? 0);
  const effectiveDetailed = bookPendingReparse
    ? bookPendingReparse.detailedDirecting
    : detailedDirecting;

  const runAnnotateChapter = (): void => {
    void startAnnotateChapter({
      bookId: book.id,
      bookTitle: book.title,
      chapterIndex: activeIndex,
      detailedDirecting:
        shouldRetryChapterDetailed(chapters[activeIndex], bookPendingReparse) || effectiveDetailed,
    });
  };

  const runAnnotateAll = (forceReparseAll = false): void => {
    if (forceReparseAll && !window.confirm('确认重新解析全书？将保留人工校正，重新请求全部章节。')) return;
    void startAnnotateBook({
      bookId: book.id,
      bookTitle: book.title,
      detailedDirecting,
      forceReparseAll,
    });
  };

  const runResumeReparse = (): void => {
    void resumeBookReparse({
      bookId: book.id,
      bookTitle: book.title,
    });
  };

  const switchToHere = async (): Promise<void> => {
    if (!otherTask || switchBusy || aiAnnotationProgress.get()?.bookId !== otherTask.bookId) return;
    if (pendingSwitch?.from !== otherTask.bookId || pendingSwitch.to !== book.id) return;
    setPendingSwitch(null);
    setSwitchBusy(true);
    try {
      await switchAnnotation(
        () => stopAiAnnotationAndWait(otherTask.bookId, '切换解析任务'),
        () => appStore.get().activeBookId === book.id && !isAiAnnotationRunning(),
        () => bookPendingReparse ? runResumeReparse() : runAnnotateAll(),
      );
      if (aiAnnotationProgress.get()?.bookId === otherTask.bookId && isAiAnnotationRunning()) {
        showToast('原任务尚未停止，请稍后重试', 'info');
      }
    } catch {
      showToast('未能确认原任务已暂停，本书未启动', 'error');
    } finally {
      setSwitchBusy(false);
    }
  };

  const runMatchVoices = async (): Promise<void> => {
    setMatchBusy(true);
    try {
      const matches = matchVoicesToCharacters(characters, clonedVoices, {
        includeUnboundNarrator: Boolean(settings.mimo.apiKey.trim()),
        defaultClonedVoiceId: settings.globalDefaultClonedVoiceId,
        defaultPresetVoice: settings.globalDefaultPresetVoice ?? settings.mimo.defaultPresetVoice,
      });
      const moved = await applyVoiceMatches(matches);
      showToast(moved > 0 ? `已为 ${moved} 个角色智能匹配音色` : '没有可匹配的角色（已手改角色会保留）', 'success');
    } finally {
      setMatchBusy(false);
    }
  };

  /** 点击章节：从本章第 1 句开始 */
  const startFrom = async (index: number): Promise<void> => {
    if (starting) return;
    setStarting(true);
    try {
      await selectChapter(index);
      play();
      onNavigate('player');
    } finally {
      setStarting(false);
    }
  };

  /** 主按钮：保留已听到的句子位置继续 */
  const continuePlayback = (): void => {
    resumeFromProgress();
    play();
    onNavigate('player');
  };

  const voiceLabelFor = (character: CharacterProfile): string => {
    if (character.engine === 'mimo_clone') {
      const voice = clonedVoices.find((item) => item.id === character.clonedVoiceId);
      return voice?.name ?? '未绑定音色';
    }
    if (character.engine === 'mimo_preset') return character.presetVoice ?? '默认预置';
    if (character.engine === 'mimo_design') return '文字捏声';
    return '系统离线';
  };

  const bookDefaultVoiceState = getBookDefaultVoiceState(
    book,
    clonedVoices,
    settings.globalDefaultClonedVoiceId,
  );
  const bookDefaultVoiceId = bookDefaultVoiceState.effectiveId;
  const bookDefaultVoice = clonedVoices.find((voice) => voice.id === bookDefaultVoiceId) ?? null;

  const previewBookDefaultVoice = async (): Promise<void> => {
    if (!bookDefaultVoice || voicePreviewing) return;
    if (!settings.mimo.apiKey.trim()) {
      showToast('请先在设置中填写小米 MiMo API Key', 'error');
      return;
    }
    setVoicePreviewing(true);
    try {
      const result = await synthesizeThroughGateway(
        { engine: 'mimo_clone', clonedVoice: bookDefaultVoice },
        '风轻轻吹过长街，灯影里传来熟悉的声音。',
        { priority: 'preview', settings },
      );
      const handle = playAudioBlob(createAudioBlob(result.bytes, result.mimeType));
      voicePreviewRef.current = handle;
      await handle.finished.catch(() => undefined);
    } catch (error) {
      showToast(error instanceof MimoRateLimitError ? error.message : error instanceof Error ? error.message : '试听失败', 'error');
    } finally {
      voicePreviewRef.current?.stop();
      voicePreviewRef.current = null;
      setVoicePreviewing(false);
    }
  };

  const openCharacterSheet = (character: CharacterProfile): void => {
    setEditingCharacter(character);
    setSheetOpen(true);
  };

  const handleAddCharacter = async (): Promise<void> => {
    const created = await addCharacter(newCharacterName);
    if (!created) return;
    setNewCharacterName('');
    openCharacterSheet(created);
  };

  const confirmMerge = async (): Promise<void> => {
    if (!mergeTarget || selectedIds.length === 0) return;
    const moved = await mergeCharacters(mergeTarget, selectedIds);
    showToast(`已合并 ${selectedIds.length} 个角色，改派 ${moved} 句台词`, 'success');
    setSelectedIds([]);
    setMergeMode(false);
  };

  return (
    <>
      <div class="stack">
        {pendingSwitch && otherTask?.bookId === pendingSwitch.from && book.id === pendingSwitch.to && (
          <div class="scrim" onClick={() => setPendingSwitch(null)}>
            <div class="modal stack" role="alertdialog" aria-modal="true" aria-labelledby="switch-heading"
              onClick={e => e.stopPropagation()}>
              <h3 id="switch-heading">切换解析任务？</h3>
              <p>暂停《{otherTask.bookTitle}》，继续解析《{book.title}》。已完成章节会保留，当前未完成章节可能需要重新请求。</p>
              <div class="pill-row">
                <button type="button" class="btn btn--ghost" onClick={() => setPendingSwitch(null)}>取消</button>
                <button type="button" class="btn btn--primary" onClick={() => void switchToHere()}>确认切换</button>
              </div>
            </div>
          </div>
        )}
        <section class="book-hero">
          <div class="book-hero__cover" aria-hidden="true">
            {initial}
          </div>
          <div class="book-hero__info">
            <h1 class="book-hero__title">{book.title}</h1>
            <p class="book-hero__meta">
              {book.chapterCount} 章 · {formatChars(book.totalChars)} · {totalLines} 句
            </p>
            <div class="book-hero__chips">
              <span class="chip chip--accent">
                <span class="chip__dot" />
                {singleVoice ? '单音色通读' : '多人配音'}
              </span>
              <span class={`chip${book.aiParsedChapters > 0 ? ' chip--accent' : ''}`}>
                <span
                  class="chip__dot"
                  style={{ background: book.aiParsedChapters > 0 ? 'var(--success)' : 'var(--warning)' }}
                />
                {book.aiParsedChapters > 0
                  ? `已解析 ${book.aiParsedChapters}/${book.chapterCount} 章`
                  : '角色待解析'}
              </span>
            </div>
          </div>
        </section>

        <div class="segmented detail-toggle" role="tablist" aria-label="本书视图">
          <button
            type="button"
            role="tab"
            class={`segmented__item${view === 'chapters' ? ' is-active' : ''}`}
            aria-selected={view === 'chapters'}
            onClick={() => setView('chapters')}
          >
            章节目录
          </button>
          <button
            type="button"
            role="tab"
            class={`segmented__item${view === 'cast' ? ' is-active' : ''}`}
            aria-selected={view === 'cast'}
            onClick={() => setView('cast')}
          >
            角色与音色
          </button>
        </div>

        <div class="detail-grid">
          <div
            class={`detail-col detail-col--chapters${view === 'chapters' ? ' is-mobile-active' : ''}`}
          >
          <div class="stack">
        <div class="engine-note">
          <SoundWaveIcon size={15} />
          <span>
            旁白与角色共用同一份克隆录音，绑定后可在此试听；未填 MiMo Key 时自动回退系统离线音色。
          </span>
        </div>

        <button
          type="button"
          class="btn btn--primary btn--block"
          disabled={chapters.length === 0}
          onClick={continuePlayback}
        >
          <PlayIcon size={16} />
          {chapters.length === 0
            ? '没有可朗读的章节'
            : hasProgress
              ? `继续朗读 · 第 ${resumeIndex + 1} 章第 ${resumeLineIndex + 1} 句`
              : '从第 1 章开始朗读'}
        </button>

        <div class="section-head">
          <h2 class="section-head__title">章节目录</h2>
          <span class="section-head__meta">{chapters.length} 章</span>
        </div>

        <button
          type="button"
          class="btn btn--ghost btn--block"
          disabled={loading || chapters.length === 0}
          onClick={() => setIdleCacheOpen(true)}
        >
          {cacheSnap?.bookId === book.id && cacheSnap.status === 'running'
            ? `闲时缓存中 · ${cacheSnap.ready}/${cacheSnap.cacheableTotal} 句（点击查看或追加章节）`
            : cacheSnap?.bookId === book.id &&
                (cacheSnap.status === 'paused' || (cacheSnap.status === 'error' && cacheSnap.recoverable))
              ? `闲时缓存${cacheSnap.status === 'error' ? '等待重试' : '已暂停'} · 待办 ${cacheSnap.chapters.filter((c) => c.state !== 'done').length} 章`
              : '闲时缓存'}
        </button>

        {loading && chapters.length === 0 ? <div class="skeleton" style={{ height: '220px' }} /> : null}

        <ul class="chapter-list">
          {chapters.map((chapter, index) => {
            const active = index === activeIndex;
            return (
              <li key={chapter.id} class={`chapter-item${active ? ' is-active' : ''}`}>
                <button
                  type="button"
                  class="chapter-item__main"
                  onClick={() => void startFrom(index)}
                >
                  <span class="chapter-no">{String(index + 1).padStart(2, '0')}</span>
                  <span class="chapter-item__text">
                    <span class="chapter-title">{chapter.title}</span>
                    <span class="chapter-meta">
                      {formatChars(chapter.charCount)} · {chapter.lines.length} 句
                      {active && resumeLineIndex > 0 ? ` · 已听到第 ${resumeLineIndex + 1} 句` : ''}
                    </span>
                  </span>
                  {chapter.aiAnnotationStatus === 'partial' ? (
                    <span class="chip" title="本章解析未完整，可重试解析本章">
                      {(chapter.aiOmittedDialogues ?? 0) > 0
                        ? `部分解析 · 漏 ${chapter.aiOmittedDialogues} 句`
                        : (chapter.aiOmittedDetailed ?? 0) > 0
                          ? `精标漏 ${chapter.aiOmittedDetailed} 句 · 需重试`
                          : '未完成 · 需重试'}
                    </span>
                  ) : null}
                  {active ? <span class="chip chip--accent">当前</span> : null}
                  <ChevronRightIcon size={15} />
                </button>
                <button
                  type="button"
                  class="icon-btn chapter-item__preview"
                  aria-label={`预览《${chapter.title}》的拆句结果`}
                  title="预览拆句"
                  onClick={() => setPreviewChapter(chapter)}
                >
                  <BookOpenIcon size={15} />
                </button>
              </li>
            );
          })}
        </ul>
          </div>
          </div>
          <div
            class={`detail-col detail-col--cast${view === 'cast' ? ' is-mobile-active' : ''}`}
          >
          <div class="stack">
            <div class="field">
              <span class="field__label">角色解析</span>
              <button type="button" class="btn btn--ghost btn--block" onClick={() => setExternalBookId(book.id)}>
                外部解析（网页版大模型）
              </button>
              <progress aria-label="本书已解析章节" value={book.aiParsedChapters} max={Math.max(1, book.chapterCount)}
                style={{ width: '100%', accentColor: 'var(--success)' }} />
              {otherTask ? (
                <div class="stack">
                  <p class="sheet__hint" role="status">
                    {aiHint} {otherTask.currentChapterNumber > 0 ? `原书第 ${otherTask.currentChapterNumber} 章` : ''}
                  </p>
                  <div class="pill-row">
                    <button type="button" class="btn btn--ghost" disabled={switchBusy}
                      onClick={() => void openBook(otherTask.bookId).catch(() => showToast('原书无法打开', 'error'))}>
                      查看原书任务
                    </button>
                    {bookPendingReparse || unparsedCount > 0 ? (
                      <button type="button" class="btn btn--primary" disabled={switchBusy || matchBusy}
                        onClick={() => setPendingSwitch({ from: otherTask.bookId, to: book.id })}>
                        {switchBusy ? '正在暂停原书…' : '暂停原书并切换'}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
              <div class="pill-row">
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  disabled={aiBusy}
                  onClick={runAnnotateChapter}
                >
                  AI 解析本章
                </button>
                {bookPendingReparse ? (
                  <>
                    <button
                      type="button"
                      class="btn btn--primary btn--sm"
                      disabled={aiBusy}
                      onClick={runResumeReparse}
                    >
                      继续本轮{bookPendingReparse.detailedDirecting ? '精标' : '普通'}
                      {bookPendingReparse.kind === 'parse' ? '解析' : '重跑'}（剩{' '}
                      {bookPendingReparse.remainingChapterIds.length} 章）
                    </button>
                    {!aiRunning ? (
                      <button
                        type="button"
                        class="btn btn--ghost btn--sm"
                        disabled={aiBusy}
                        onClick={() => {
                          const label = bookPendingReparse.kind === 'parse' ? '本轮解析' : '本轮重跑';
                          void discardPendingBookReparse(book.id).then(() =>
                            showToast(`已放弃${label}断点`, 'info'),
                          );
                        }}
                      >
                        放弃{bookPendingReparse.kind === 'parse' ? '本轮解析' : '本轮重跑'}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      class="btn btn--ghost btn--sm"
                      disabled={aiBusy || chapters.length === 0}
                      onClick={() => runAnnotateAll(unparsedCount === 0)}
                    >
                      {unparsedCount === 0 && chapters.length > 0
                        ? '重跑全书解析'
                        : book.aiParsedChapters > 0 && unparsedCount < chapters.length
                          ? `继续解析剩余 ${unparsedCount} 章`
                          : 'AI 解析全书'}
                    </button>
                    {book.aiParsedChapters > 0 && unparsedCount > 0 && unparsedCount < chapters.length ? (
                      <button
                        type="button"
                        class="btn btn--ghost btn--sm"
                        disabled={aiBusy}
                        onClick={() => runAnnotateAll(true)}
                      >
                        重跑全书解析
                      </button>
                    ) : null}
                  </>
                )}
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  disabled={aiRunning || matchBusy}
                  onClick={() => void runMatchVoices()}
                >
                  一键智能匹配音色
                </button>
                {aiRunning ? (
                  <button
                    type="button"
                    class="btn btn--danger btn--sm"
                    onClick={() => cancelAiAnnotation(book.id)}
                  >
                    暂停解析
                  </button>
                ) : null}
              </div>
              <label class="check-row">
                <input
                  type="checkbox"
                  disabled={aiRunning || Boolean(bookPendingReparse)}
                  checked={
                    aiRunning && sameBookAiSnap
                      ? sameBookAiSnap.detailedDirecting
                      : bookPendingReparse
                        ? bookPendingReparse.detailedDirecting
                        : detailedDirecting
                  }
                  onChange={(event) => setAiDetailedDirecting(event.currentTarget.checked)}
                />
                <span>
                  精标导演模式（逐句填语气/动作，会打散旁白合并省流
                  {bookPendingReparse
                    ? `；本轮${bookPendingReparse.kind === 'parse' ? '解析' : '重跑'}已锁定为${bookPendingReparse.detailedDirecting ? '精标' : '普通'}模式，放弃本轮后可切换`
                    : ''}
                  ）
                </span>
              </label>
              {!otherTask && aiHint ? (
                <p class="sheet__hint" role="status">
                  {aiHint}
                </p>
              ) : null}
              <p class="sheet__hint">
                解析只回填说话人与情绪标签，不改写原文；每章完成即自动落盘，切页不中断，下次点击可续跑剩余章节。
              </p>
            </div>

            <div class="field">
              <span class="field__label">配音模式</span>
              <div class="segmented">
                <button
                  type="button"
                  class={`segmented__item${book.castMode === 'multi' ? ' is-active' : ''}`}
                  onClick={() => void setCastMode('multi')}
                >
                  多人配音
                </button>
                <button
                  type="button"
                  class={`segmented__item${book.castMode === 'single' ? ' is-active' : ''}`}
                  onClick={() => void setCastMode('single')}
                >
                  单音色通读
                </button>
              </div>
              <p class="sheet__hint">
                {forceSingleVoice
                  ? '设置页已开启「全书单音色通读」，此处的多人配音开关暂不生效。'
                  : book.castMode === 'single'
                    ? '全书统一使用默认音色（克隆或 MiMo 预置），角色绑定暂不生效。'
                    : '旁白与各角色分别绑定音色；未指派的台词自动归旁白。'}
              </p>
            </div>

            <div class="field book-default-voice">
              <span class="field__label">本书默认音色</span>
              <select
                class="select-input"
                value={bookDefaultVoiceState.selectedValue}
                onChange={(event) => void setBookDefaultClonedVoice(event.currentTarget.value || undefined)}
              >
                <option value="">
                  跟随全局默认
                  {bookDefaultVoiceState.source === 'global' && bookDefaultVoice
                    ? `（${bookDefaultVoice.name}）`
                    : settings.globalDefaultClonedVoiceId
                      ? '（当前无有效音色）'
                      : '（未设置）'}
                </option>
                {clonedVoices.map((voice) => (
                  <option key={voice.id} value={voice.id}>
                    {voice.name} · {voice.gender === 'female' ? '女声' : voice.gender === 'male' ? '男声' : '中性'}
                  </option>
                ))}
              </select>
              <div class="book-default-voice__actions">
                <button type="button" class="btn btn--ghost btn--sm" disabled={!bookDefaultVoice || voicePreviewing} onClick={() => void previewBookDefaultVoice()}>
                  {voicePreviewing ? '试听中…' : '试听'}
                </button>
                <button type="button" class="btn btn--ghost btn--sm" onClick={() => setVoiceSheetOpen(true)}>
                  ＋ 新建音色
                </button>
                {bookDefaultVoiceState.fallbackNote ? (
                  <span class="field__hint">{bookDefaultVoiceState.fallbackNote}</span>
                ) : null}
              </div>
              <p class="field__hint">音色试听会请求 MiMo 生成语音，可能消耗 API 额度；未填写 Key 时不会发起请求。</p>
            </div>

            <div class="section-head">
              <h2 class="section-head__title">角色与音色</h2>
              <span class="section-head__meta">{characters.length} 个</span>
            </div>
            <button
              type="button"
              class={`disambig-entry${disambiguationCandidates.length > 0 ? ' has-pending' : ''}`}
              onClick={() => setDisambiguationOpen(true)}
            >
              <span class="disambig-entry__main">
                <SparklesIcon size={15} />
                <span class="disambig-entry__text">
                  <span class="disambig-entry__title">模糊人物消歧</span>
                  <span class="disambig-entry__desc">
                    {disambiguationCandidates.length > 0
                      ? '集中处理疑似重复、别名冲突与低频碎片'
                      : '当前无待处理角色，可随时复查'}
                  </span>
                </span>
              </span>
              <span class={`chip${disambiguationCandidates.length > 0 ? ' chip--warn' : ''}`}>
                {disambiguationCandidates.length > 0
                  ? `待处理 ${disambiguationCandidates.length} 项`
                  : '已核对'}
              </span>
              <ChevronRightIcon size={15} />
            </button>

            <ul class="character-list">
              {characters.map((character) => {
                const selected = selectedIds.includes(character.id);
                const candidate = candidateByPrimaryId.get(character.id);
                return (
                  <li
                    key={character.id}
                    class={`character-item${character.isNarrator ? ' is-narrator' : ''}`}
                    style={{ '--char-color': speakerColorVar(character.colorIndex) }}
                  >
                    {mergeMode && !character.isNarrator ? (
                      <input
                        type="checkbox"
                        class="character-item__check"
                        aria-label={`选择合并 ${character.name}`}
                        checked={selected}
                        onChange={(event) => {
                          setSelectedIds((prev) =>
                            event.currentTarget.checked
                              ? [...prev, character.id]
                              : prev.filter((id) => id !== character.id),
                          );
                          if (!mergeTarget) setMergeTarget(character.id);
                        }}
                      />
                    ) : null}
                    <button
                      type="button"
                      class="character-item__main"
                      onClick={() => openCharacterSheet(character)}
                    >
                      <span class="character-avatar">{character.name.charAt(0)}</span>
                      <span class="character-item__text">
                        <span class="character-name">
                          {character.name}
                          {character.isNarrator && character.name !== '旁白' ? '（旁白）' : ''}
                          {candidate ? (
                            <span
                              class={`chip character-flag${candidate.kind === 'alias_conflict' ? ' chip--warn' : ''}`}
                            >
                              {candidate.kindLabel}
                            </span>
                          ) : null}
                        </span>
                        <span class="character-meta">
                          {ENGINE_LABEL[character.engine]} · {voiceLabelFor(character)} ·{' '}
                          {character.sentenceCount} 句
                          {character.sceneMode ? ' · 已覆盖场景' : ''}
                        </span>
                      </span>
                      <ChevronRightIcon size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>

            <div class="cast-actions">
              <input
                type="text"
                class="text-input"
                placeholder="新角色名，如：阿棠 / 老陶"
                value={newCharacterName}
                onInput={(event) => setNewCharacterName(event.currentTarget.value)}
              />
              <button type="button" class="btn btn--primary" onClick={() => void handleAddCharacter()}>
                <PlusIcon size={14} />
                角色
              </button>
            </div>

            <button
              type="button"
              class="btn btn--ghost btn--block"
              onClick={() => {
                setMergeMode((prev) => !prev);
                setSelectedIds([]);
              }}
            >
              {mergeMode ? '退出合并模式' : '合并角色（别名归并）'}
            </button>

            {mergeMode && selectedIds.length > 0 ? (
              <div class="merge-bar">
                <select
                  class="select-input"
                  value={mergeTarget}
                  onChange={(event) => setMergeTarget(event.currentTarget.value)}
                >
                  {characters
                    .filter((character) => selectedIds.includes(character.id))
                    .map((character) => (
                      <option key={character.id} value={character.id}>
                        合并到：{character.name}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  class="btn btn--danger"
                  disabled={selectedIds.length < 2}
                  onClick={() => void confirmMerge()}
                >
                  合并 {selectedIds.length} 个
                </button>
              </div>
            ) : null}

            <p class="shelf-footnote">
              <SoundWaveIcon size={12} /> 一份克隆录音可绑给多个角色，各自覆盖场景互不影响
            </p>
          </div>
          </div>
        </div>
      </div>

      <CharacterSheet
        open={sheetOpen}
        character={editingCharacter}
        onClose={() => {
          setSheetOpen(false);
          setEditingCharacter(null);
        }}
      />

      <VoiceCloneSheet
        open={voiceSheetOpen}
        hasGlobalDefault={Boolean(settings.globalDefaultClonedVoiceId)}
        setAsGlobalDefaultByDefault={false}
        allowSetAsGlobalDefault={false}
        onSaved={(voice: ClonedVoice) => {
          setVoiceSheetOpen(false);
          void setBookDefaultClonedVoice(voice.id);
        }}
        onClose={() => setVoiceSheetOpen(false)}
      />

      {disambiguationOpen ? (
        <CharacterDisambiguationModal
          open={disambiguationOpen}
          candidates={disambiguationCandidates}
          onClose={() => setDisambiguationOpen(false)}
        />
      ) : null}

      <ChapterPreviewDialog chapter={previewChapter} onClose={() => setPreviewChapter(null)} />
      {idleCacheOpen ? (
        <IdleCacheDialog
          key={book.id}
          book={book}
          chapters={chapters}
          activeIndex={activeIndex}
          characters={characters}
          clonedVoices={clonedVoices}
          settings={settings}
          onClose={() => setIdleCacheOpen(false)}
        />
      ) : null}
    </>
  );
}
