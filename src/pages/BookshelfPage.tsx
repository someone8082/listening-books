import { requestOpenSettingsRoute } from '../state/settingsRouter';
/**
 * 书架页：导入 TXT → 解析 → 本地存储 → 书单展示（模块一）
 */

import { useState } from 'preact/hooks';
import type { Book } from '../types/models';
import { findMimoPresetVoice } from '../core/mimoTts';
import {
  importBookFile,
  importSampleBook,
  openBook,
  removeBook,
  showToast,
  useAppStore,
} from '../state/store';
import type { TabKey } from '../components/TabBar';
import { ConfirmDialog } from '../components/Overlay';
import {
  ChevronRightIcon,
  LanternArt,
  PlayIcon,
  PlusIcon,
  SoundWaveIcon,
  TrashIcon,
  UploadIcon,
} from '../components/icons';

const numberFormat = new Intl.NumberFormat('zh-CN');

function formatChars(chars: number): string {
  if (chars >= 10000) return `${(chars / 10000).toFixed(1)} 万字`;
  return `${numberFormat.format(chars)} 字`;
}

function progressOf(book: Book): { percent: number; label: string } {
  if (book.chapterCount === 0) return { percent: 0, label: '空书' };
  if (book.lastChapterIndex === 0 && book.lastLineIndex === 0) {
    return { percent: 0, label: '未开始' };
  }
  // 章节级粗进度：只把已读完的章节计入，避免「听了第 1 句就 50%」的虚高。
  // 阶段 3 接入播放器后改为按 totalLines 折算句级进度。
  const percent = Math.min(
    100,
    Math.round((book.lastChapterIndex / book.chapterCount) * 100),
  );
  const linePart = book.lastLineIndex > 0 ? ` · 第 ${book.lastLineIndex + 1} 句` : '';
  return { percent, label: `第 ${book.lastChapterIndex + 1}/${book.chapterCount} 章${linePart}` };
}

interface BookshelfPageProps {
  onNavigate: (tab: TabKey) => void;
}

export function BookshelfPage({ onNavigate }: BookshelfPageProps) {
  const books = useAppStore((state) => state.books);
  const booksLoading = useAppStore((state) => state.booksLoading);
  const clonedVoices = useAppStore((state) => state.clonedVoices);
  const defaultVoiceId = useAppStore((state) => state.settings.globalDefaultClonedVoiceId);
  const defaultPresetId = useAppStore((state) => state.settings.globalDefaultPresetVoice);
  const forceSingleVoice = useAppStore((state) => state.settings.playback.forceSingleVoice);

  const defaultVoice = clonedVoices.find((v) => v.id === defaultVoiceId) ?? null;
  const defaultPreset = !defaultVoice ? findMimoPresetVoice(defaultPresetId) ?? null : null;

  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<Book | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  const runImport = async (file: File | undefined): Promise<void> => {
    if (!file || busy) return;
    setBusy(true);
    try {
      await importBookFile(file);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导入失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const runSampleImport = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await importSampleBook();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '示例导入失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const openBookFromShelf = async (book: Book): Promise<void> => {
    if (openingId) return;
    setOpeningId(book.id);
    try {
      await openBook(book.id);
      onNavigate('book');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开书籍失败', 'error');
    } finally {
      setOpeningId(null);
    }
  };

  const confirmRemoval = async (): Promise<void> => {
    const target = pendingRemoval;
    setPendingRemoval(null);
    if (!target) return;
    try {
      await removeBook(target.id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除失败', 'error');
    }
  };

  return (
    <>
      <div class="stack">
        <button type="button" class="voice-strip" onClick={() => requestOpenSettingsRoute({ id: 'voices' })}>
          <span class="voice-strip__icon">
            <SoundWaveIcon size={20} />
          </span>
          <span class="voice-strip__body">
            <span class="voice-strip__label">全局默认音色</span>
            <span class="voice-strip__value">
              {defaultVoice
                ? `克隆 · ${defaultVoice.name}`
                : defaultPreset
                  ? `MiMo 预置 · ${defaultPreset.label}`
                  : clonedVoices.length > 0
                    ? `已有 ${clonedVoices.length} 个克隆音色 · 未设默认`
                    : '未设默认（可用 9 个 MiMo 预置或新建克隆）'}
            </span>
            <span class="voice-strip__hint">
              {defaultVoice
                ? `${defaultVoice.tags.slice(0, 3).join(' · ') || '点击管理音色库与 MiMo 试听'}`
                : defaultPreset
                  ? defaultPreset.desc
                  : '试听预置音色或录制专属人声'}
            </span>
          </span>
          <ChevronRightIcon size={17} />
        </button>

        <div
          class={`import-card${dragging ? ' dragging' : ''}`}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            void runImport(event.dataTransfer?.files?.[0]);
          }}
        >
          <input
            type="file"
            accept=".txt,text/plain"
            aria-label="导入 TXT 小说"
            disabled={busy}
            onChange={(event) => {
              const input = event.currentTarget;
              const file = input.files?.[0];
              input.value = '';
              void runImport(file);
            }}
          />
          <span class="import-card__icon">
            {busy ? <SoundWaveIcon size={20} /> : <UploadIcon size={20} />}
          </span>
          <span class="import-card__title">{busy ? '正在解析与写入…' : '导入本地 TXT 小说'}</span>
          <span class="import-card__desc">
            自动识别 UTF-8 / GBK · 自动分章
            <br />
            旁白与对白自动拆分
          </span>
        </div>

        <button type="button" class="sample-row" disabled={busy} onClick={() => void runSampleImport()}>
          <PlayIcon size={13} />
          <span>
            没有书？先试试 <strong>两章示例小说</strong>
          </span>
        </button>

        <div class="section-head">
          <h2 class="section-head__title">我的书架</h2>
          <span class="section-head__meta">{books.length} 本</span>
        </div>

        {booksLoading && books.length === 0 ? (
          <>
            <div class="skeleton" />
            <div class="skeleton" style={{ height: '88px' }} />
          </>
        ) : null}

        {!booksLoading && books.length === 0 ? (
          <div class="empty-state">
            <span class="empty-state__art">
              <LanternArt />
            </span>
            <h3 class="empty-state__title">书架还空着</h3>
            <p class="empty-state__desc">
              导入一本 TXT 小说，或者先听听内置的两章示例——旁白与三位角色的对白已经被自动拆成句子了。
            </p>
          </div>
        ) : null}

        <div class="book-grid">
        {books.map((book) => {
          const { percent, label } = progressOf(book);
          const initial = book.title.trim().charAt(0) || '书';
          return (
            <article key={book.id} class="book-card">
              <div class="book-cover" aria-hidden="true">
                {initial}
              </div>
              <div class="book-body">
                <div class="book-title-row">
                  <h3 class="book-title">{book.title}</h3>
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label={`移除《${book.title}》`}
                    onClick={() => setPendingRemoval(book)}
                  >
                    <TrashIcon size={16} />
                  </button>
                </div>

                <div class="book-meta">
                  <span>{book.chapterCount} 章</span>
                  <span class="dot-sep">{formatChars(book.totalChars)}</span>
                  <span class="chip chip--accent">
                    <span class="chip__dot" />
                    {book.castMode === 'single' || forceSingleVoice ? '单音色通读' : '多人配音'}
                  </span>
                </div>

                <div class="progress-row">
                  <div class="progress">
                    <span class="progress__fill" style={{ width: `${percent}%` }} />
                  </div>
                  <span class="progress__label">{label}</span>
                </div>

                <div class="book-actions">
                  <button
                    type="button"
                    class="btn btn--primary"
                    disabled={openingId === book.id}
                    onClick={() => void openBookFromShelf(book)}
                  >
                    <PlayIcon size={14} />
                    {openingId === book.id ? '正在打开…' : '打开本书'}
                  </button>
                  {book.aiParsedChapters > 0 ? (
                    <span class="chip">已解析 {book.aiParsedChapters}/{book.chapterCount} 章</span>
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}
        </div>
      </div>

      {pendingRemoval ? (
        <ConfirmDialog
          title={`移除《${pendingRemoval.title}》？`}
          confirmText="移除"
          danger
          onConfirm={() => void confirmRemoval()}
          onCancel={() => setPendingRemoval(null)}
        >
          该书的章节、角色绑定与已缓存音频都会一并从本机删除，且无法撤销。
        </ConfirmDialog>
      ) : null}

      {books.length > 0 && !booksLoading ? (
        <p class="shelf-footnote">
          <PlusIcon size={12} /> 解析与存储均在本机完成，不联网、不上传
        </p>
      ) : null}
    </>
  );
}
