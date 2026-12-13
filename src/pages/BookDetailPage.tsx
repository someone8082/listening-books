/**
 * 本书页（阶段 2A）：章节目录 + 从当前章开始朗读
 * 角色与音色绑定（阶段 2B）会在本页顶部补上「多人配音 / 单音色通读」切换。
 */

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Chapter, CharacterProfile } from '../types/models';
import { ChapterPreviewDialog } from '../components/ChapterPreviewDialog';
import { CharacterSheet } from '../components/CharacterSheet';
import { IdleCacheDialog } from '../components/IdleCacheDialog';
import { speakerColorVar } from '../core/characterBinding';
import { annotateChapter, matchVoicesToCharacters } from '../core/aiService';
import { BookOpenIcon, ChevronRightIcon, PlayIcon, PlusIcon, SoundWaveIcon } from '../components/icons';
import type { TabKey } from '../components/TabBar';
import { idleCacheProgress } from '../state/idleCache';
import { play } from '../state/player';
import {
  addCharacter,
  appStore,
  applyAnnotation,
  applyVoiceMatches,
  mergeCharacters,
  resumeFromProgress,
  selectChapter,
  setCastMode,
  showToast,
  useAppStore,
} from '../state/store';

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
  const [previewChapter, setPreviewChapter] = useState<Chapter | null>(null);
  const [idleCacheOpen, setIdleCacheOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingCharacter, setEditingCharacter] = useState<CharacterProfile | null>(null);
  const [newCharacterName, setNewCharacterName] = useState('');
  const [mergeMode, setMergeMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mergeTarget, setMergeTarget] = useState('');
  const [detailedDirecting, setDetailedDirecting] = useState(false);
  const [aiBusy, setAiBusy] = useState<'chapter' | 'all' | 'match' | null>(null);
  const [aiProgress, setAiProgress] = useState('');
  const [cacheSnap, setCacheSnap] = useState(idleCacheProgress.get);
  const aiAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const sync = (): void => setCacheSnap(idleCacheProgress.get());
    const unsub = idleCacheProgress.subscribe(sync);
    sync();
    return unsub;
  }, []);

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

  const ensureLlm = (): boolean => {
    if (!settings.llm.apiKey.trim() || !settings.llm.baseUrl.trim() || !settings.llm.model.trim()) {
      showToast('请先在设置页填写 AI 解析模型（LLM）', 'error');
      return false;
    }
    return true;
  };

  const annotateOne = async (
    chIndex: number,
    signal?: AbortSignal,
  ): Promise<{ partial: boolean; omittedDialogueCount: number }> => {
    const chapter = chapters[chIndex];
    if (!chapter) return { partial: false, omittedDialogueCount: 0 };
    const liveCharacters = appStore.get().characters;
    const result = await annotateChapter(settings.llm, {
      lines: chapter.lines.map((l) => l.text),
      lineIsDialogue: chapter.lines.map((l) => l.isDialogue),
      manualSpeakerFlags: chapter.lines.map((l) => Boolean(l.manualSpeaker)),
      // 读实时角色表（含别名与性别年龄），避免「解析全书」沿用旧闭包导致角色分裂或性别漂移
      knownNames: liveCharacters.map((c) => c.name),
      knownCharacters: liveCharacters
        .filter((c) => !c.isNarrator)
        .map((c) => ({
          name: c.name,
          aliases: c.aliases,
          gender: c.gender,
          ageGroup: c.ageGroup,
        })),
      detailedDirecting,
      signal,
    });
    return applyAnnotation(book.id, chapter.id, result);
  };

  const runAnnotateChapter = async (): Promise<void> => {
    if (!ensureLlm()) return;
    setAiBusy('chapter');
    setAiProgress(`AI 解析第 ${activeIndex + 1} 章…`);
    try {
      const outcome = await annotateOne(activeIndex);
      if (outcome.partial) {
        showToast(
          `第 ${activeIndex + 1} 章部分解析（仍有 ${outcome.omittedDialogueCount} 句对白未归属，已保留原说话人，可重试）`,
          'info',
        );
      } else {
        showToast(`已解析第 ${activeIndex + 1} 章`, 'success');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'AI 解析失败', 'error');
    } finally {
      setAiBusy(null);
      setAiProgress('');
    }
  };

  const runAnnotateAll = async (): Promise<void> => {
    if (!ensureLlm()) return;
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiBusy('all');
    let partialChapters = 0;
    try {
      for (let i = 0; i < chapters.length; i += 1) {
        if (controller.signal.aborted) break;
        setAiProgress(`AI 解析 ${i + 1}/${chapters.length} 章…`);
        const outcome = await annotateOne(i, controller.signal);
        if (outcome.partial) partialChapters += 1;
      }
      if (controller.signal.aborted) showToast('已取消全书解析', 'info');
      else if (partialChapters > 0) {
        showToast(`全书解析完成，其中 ${partialChapters} 章为部分解析（可在章节目录重试）`, 'info');
      } else showToast(`已解析全书 ${chapters.length} 章`, 'success');
    } catch (error) {
      if (controller.signal.aborted) showToast('已取消全书解析', 'info');
      else showToast(error instanceof Error ? error.message : 'AI 解析失败', 'error');
    } finally {
      aiAbortRef.current = null;
      setAiBusy(null);
      setAiProgress('');
    }
  };

  const runMatchVoices = async (): Promise<void> => {
    setAiBusy('match');
    try {
      const matches = matchVoicesToCharacters(characters, clonedVoices, {
        includeUnboundNarrator: Boolean(settings.mimo.apiKey.trim()),
        defaultClonedVoiceId: settings.globalDefaultClonedVoiceId,
        defaultPresetVoice: settings.globalDefaultPresetVoice ?? settings.mimo.defaultPresetVoice,
      });
      const moved = await applyVoiceMatches(matches);
      showToast(moved > 0 ? `已为 ${moved} 个角色智能匹配音色` : '没有可匹配的角色（已手改角色会保留）', 'success');
    } finally {
      setAiBusy(null);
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
                    <span class="chip" title="模型漏标部分对白，可重试解析本章">
                      部分解析 · 漏 {chapter.aiOmittedDialogues ?? 0} 句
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
              <span class="field__label">AI 角色解析（BYOK）</span>
              <div class="pill-row">
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  disabled={aiBusy !== null}
                  onClick={() => void runAnnotateChapter()}
                >
                  AI 解析本章
                </button>
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  disabled={aiBusy !== null}
                  onClick={() => void runAnnotateAll()}
                >
                  AI 解析全书
                </button>
                <button
                  type="button"
                  class="btn btn--ghost btn--sm"
                  disabled={aiBusy !== null}
                  onClick={() => void runMatchVoices()}
                >
                  一键智能匹配音色
                </button>
                {aiBusy === 'all' ? (
                  <button
                    type="button"
                    class="btn btn--danger btn--sm"
                    onClick={() => aiAbortRef.current?.abort()}
                  >
                    取消解析
                  </button>
                ) : null}
              </div>
              <label class="check-row">
                <input
                  type="checkbox"
                  checked={detailedDirecting}
                  onChange={(event) => setDetailedDirecting(event.currentTarget.checked)}
                />
                <span>精标导演模式（逐句填语气/动作，会打散旁白合并省流）</span>
              </label>
              {aiProgress ? <p class="sheet__hint">{aiProgress}</p> : null}
              <p class="sheet__hint">
                解析只回填说话人与情绪标签，不改写原文；先在设置页配置 AI 模型（BYOK）。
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

            <div class="section-head">
              <h2 class="section-head__title">角色与音色</h2>
              <span class="section-head__meta">{characters.length} 个</span>
            </div>

            <ul class="character-list">
              {characters.map((character) => {
                const selected = selectedIds.includes(character.id);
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
