/**
 * 本书页（阶段 2A）：章节目录 + 从当前章开始朗读
 * 角色与音色绑定（阶段 2B）会在本页顶部补上「多人配音 / 单音色通读」切换。
 */

import { useState } from 'preact/hooks';
import type { Chapter } from '../types/models';
import { ChapterPreviewDialog } from '../components/ChapterPreviewDialog';
import { BookOpenIcon, ChevronRightIcon, PlayIcon, SoundWaveIcon } from '../components/icons';
import type { TabKey } from '../components/TabBar';
import { play } from '../state/player';
import { selectChapter, resumeFromProgress, useAppStore } from '../state/store';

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

  const [previewChapter, setPreviewChapter] = useState<Chapter | null>(null);
  const [starting, setStarting] = useState(false);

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
                多人配音
              </span>
              <span class="chip">
                <span class="chip__dot" style={{ background: 'var(--warning)' }} />
                角色待解析
              </span>
            </div>
          </div>
        </section>

        <div class="engine-note">
          <SoundWaveIcon size={15} />
          <span>当前使用系统离线音色，零 Key 即可试听；克隆音色将在阶段 2B 接入。</span>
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

      <ChapterPreviewDialog chapter={previewChapter} onClose={() => setPreviewChapter(null)} />
    </>
  );
}
