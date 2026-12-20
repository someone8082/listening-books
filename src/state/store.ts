/**
 * 轻量响应式状态：极简 store（订阅 + Preact hook），不引入状态管理框架。
 */

import { useEffect, useState } from 'preact/hooks';
import type {
  AppSettings,
  Book,
  BookPendingReparse,
  Chapter,
  CharacterProfile,
  ClonedVoice,
} from '../types/models';
import { NARRATOR_ID } from '../types/models';
import { buildBookFromBuffer, streamImportBookFromBlob, type ImportResult } from '../core/bookImporter';
import { runV2DataMigration } from '../core/v2Migration';
import type { RestoreBackupSummary } from '../core/backup';
import type { AnnotatedCharacter, AnnotationResult, CharacterVoiceMatch } from '../core/aiService';
import { applyAnnotationToLines, isUnknownSpeakerLabel, sanitizeChapterInlineTags } from '../core/aiService';
import { guardChapterLineSpeakers } from '../core/speakerGuard';
import {
  computeSentenceCounts,
  makeCharacterProfile,
  makeNarratorCharacter,
  remapSpeakerId,
  resolveVoiceForLine,
} from '../core/characterBinding';
import {
  clearAudioCache as clearAudioCacheDb,
  commitChapterAnnotationIfBookExists,
  commitCharacterMerge,
  commitStreamedBook,
  deleteBook as deleteBookRecord,
  deleteCharacter as deleteCharacterRecord,
  deleteClonedVoice as deleteClonedVoiceRecord,
  deleteOrphanBookChapters,
  getBook,
  listBooks,
  listChapters,
  listCharacters,
  listClonedVoices,
  updateChapterLine,
  putChapter,
  putChaptersBatch,
  putCharacter,
  putClonedVoice,
  saveBookWithChapters,
  updateBookCastMode,
  updateBookDefaultClonedVoice,
  updateBookPendingReparse,
  updateReadingProgress,
} from '../storage/db';
import {
  DEFAULT_SETTINGS,
  applyAppearance,
  installSystemThemeWatcher,
  initializeSettings,
  patchSettings,
  resolveThemeMode,
} from '../storage/settings';
import { SAMPLE_BOOK_TEXT, SAMPLE_BOOK_TITLE } from '../core/txtParser';
import {
  isChapterLoaded,
  loadChapter,
  play,
  playerEngine,
  releasePlaybackResources,
  setChapterAdvanceHandler,
  setPlayerNotifier,
  setProgressSink,
  setVoiceResolver,
} from './player';

import { createStore, type WritableStore } from './signal';
import { stopIdleCache, syncIdleCacheFromNative } from './idleCache';
import { clearAllNativeAudioCache, clearNativeBookAudioCache } from '../core/nativeIdleCache';
import { notifyAudioCacheChanged } from '../core/audioCache';
import { getNativeBackupBridge } from '../core/nativeBackup';
import {
  checkStartupRecovery,
  getRestoreEpoch,
  notifyAiChapterAnnotated,
  notifyBookChaptersChanged,
  notifyBookImported,
  notifyBookMetaOrCharsOnly,
  notifyReadingProgressChanged,
  notifyVoiceChanged,
  registerBackupRuntimeHooks,
  runEncryptedBackupNow,
  runTrackedBookDeletion,
  runTrackedVoiceDeletion,
} from './backupManager';

export type { WritableStore };

export type Unsubscribe = () => void;
export type ToastKind = 'info' | 'success' | 'error';

export interface Toast {
  id: number;
  text: string;
  kind: ToastKind;
}

/** 备份恢复中「书库已导入、设置写入失败」的待重试快照（仅驻留应用级内存，不落盘） */
export interface PendingSettingsRetry {
  settings: AppSettings;
  summary: RestoreBackupSummary;
}

export const pendingSettingsRetryStore = createStore<PendingSettingsRetry | null>(null);

export function setPendingSettingsRetry(payload: PendingSettingsRetry | null): void {
  pendingSettingsRetryStore.set(payload);
}

export function clearPendingSettingsRetry(): void {
  pendingSettingsRetryStore.set(null);
}

export interface AppState {
  theme: 'dark' | 'light';
  settings: AppSettings;
  books: Book[];
  booksLoading: boolean;
  clonedVoices: ClonedVoice[];
  voicesLoading: boolean;
  toast: Toast | null;
  /** 当前打开的书籍与章节（书 → 本书 → 播放三个 Tab 共用） */
  activeBookId: string | null;
  activeBook: Book | null;
  activeChapters: Chapter[];
  activeChapterIndex: number;
  chaptersLoading: boolean;
  /** 当前书的角色与配音绑定 */
  characters: CharacterProfile[];
  charactersLoading: boolean;
}

export interface ReadableStore<T> {
  get(): T;
  subscribe(listener: () => void): Unsubscribe;
}

export const appStore = createStore<AppState>({
  theme: 'dark',
  settings: DEFAULT_SETTINGS,
  books: [],
  booksLoading: true,
  clonedVoices: [],
  voicesLoading: true,
  toast: null,
  activeBookId: null,
  activeBook: null,
  activeChapters: [],
  activeChapterIndex: 0,
  chaptersLoading: false,
  characters: [],
  charactersLoading: false,
});

/** Preact 侧订阅 hook */
export function useAppStore<T>(selector: (state: AppState) => T): T {
  const [selected, setSelected] = useState<T>(() => selector(appStore.get()));

  useEffect(() => {
    const sync = (): void => {
      const next = selector(appStore.get());
      setSelected(() => next);
    };
    sync();
    return appStore.subscribe(sync);
    // selector 由调用方以稳定函数传入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return selected;
}

let toastSeq = 0;

export function showToast(text: string, kind: ToastKind = 'info'): void {
  const toast: Toast = { id: (toastSeq += 1), text, kind };
  appStore.set((prev) => ({ ...prev, toast }));
  const currentId = toast.id;
  setTimeout(() => {
    appStore.set((prev) => (prev.toast?.id === currentId ? { ...prev, toast: null } : prev));
  }, 3200);
}

export function dismissToast(): void {
  appStore.set((prev) => ({ ...prev, toast: null }));
}

export async function refreshBooks(): Promise<void> {
  appStore.set((prev) => ({ ...prev, booksLoading: true }));
  try {
    const books = await listBooks();
    appStore.set((prev) => ({ ...prev, books, booksLoading: false }));
  } catch (error) {
    appStore.set((prev) => ({ ...prev, booksLoading: false }));
    showToast(error instanceof Error ? error.message : '读取书架失败', 'error');
  }
}

async function persistImport(result: ImportResult): Promise<void> {
  await saveBookWithChapters(result.book, result.chapters, result.characters ?? []);
  await refreshBooks();
  notifyBookImported(result.book.id);
}

export async function importBookFile(file: File): Promise<Book> {
  const name = file.name ?? '';
  if (!/\.txt$/i.test(name)) {
    throw new Error('目前仅支持 .txt 文本文件');
  }
  if (file.size === 0) {
    throw new Error('文件为空，请换一个有效的 TXT 文件');
  }

  const state = appStore.get();
  const result = await streamImportBookFromBlob(file, name, {
    clonedVoices: state.clonedVoices,
    globalDefaultClonedVoiceId: state.settings.globalDefaultClonedVoiceId,
    onChapterBatch: (batch) => putChaptersBatch(batch),
    onAbortCleanup: (bookId) => deleteOrphanBookChapters(bookId).catch(() => {}),
  });
  try {
    await commitStreamedBook(result.book, result.characters ?? []);
  } catch (error) {
    await deleteOrphanBookChapters(result.book.id).catch(() => {});
    throw error;
  }
  await refreshBooks();
  notifyBookImported(result.book.id);
  showToast(
    `已导入《${result.book.title}》· ${result.book.chapterCount} 章 · ${result.book.totalChars} 字`,
    'success',
  );
  return result.book;
}

export async function importSampleBook(): Promise<Book> {
  const buffer = new TextEncoder().encode(SAMPLE_BOOK_TEXT).buffer as ArrayBuffer;
  const result = buildBookFromBuffer(
    buffer,
    `${SAMPLE_BOOK_TITLE}.txt`,
    undefined,
    appStore.get().clonedVoices,
    appStore.get().settings.globalDefaultClonedVoiceId,
  );
  await persistImport(result);
  showToast(`示例小说已加入书架 · ${result.book.chapterCount} 章`, 'success');
  return result.book;
}

const beforeRemoveBookHooks = new Set<(bookId: string) => Promise<void>>();
const beforeRestoreHooks = new Set<() => Promise<void>>();

/** 注册删书前清理钩子（如取消并等待该书正在运行的 AI 解析任务，避免循环依赖与竞态回写） */
export function registerBeforeRemoveBookHook(hook: (bookId: string) => Promise<void>): Unsubscribe {
  beforeRemoveBookHooks.add(hook);
  return () => {
    beforeRemoveBookHooks.delete(hook);
  };
}

/** 注册备份恢复前停写钩子（如取消并等待前台/后台 AI 解析任务退出） */
export function registerBeforeRestoreHook(hook: () => Promise<void>): Unsubscribe {
  beforeRestoreHooks.add(hook);
  return () => {
    beforeRestoreHooks.delete(hook);
  };
}

export async function removeBook(bookId: string): Promise<void> {
  await stopIdleCache(bookId);
  for (const hook of [...beforeRemoveBookHooks]) {
    await hook(bookId);
  }
  await runTrackedBookDeletion(bookId, () => deleteBookRecord(bookId));
  await clearNativeBookAudioCache(bookId);
  notifyAudioCacheChanged();
  if (appStore.get().activeBookId === bookId) {
    clearActiveBook();
    releasePlaybackResources();
  }
  await refreshBooks();
  showToast('已从书架移除', 'success');
}

// ---------------------------------------------------------------------------
// 当前书籍 / 章节
// ---------------------------------------------------------------------------

export function clearActiveBook(): void {
  appStore.set((prev) => ({
    ...prev,
    activeBookId: null,
    activeBook: null,
    activeChapters: [],
    activeChapterIndex: 0,
    characters: [],
  }));
}

/** 打开一本书：读取章节列表，并把句游标同步给播放引擎 */
export async function openBook(bookId: string, chapterIndex?: number): Promise<void> {
  appStore.set((prev) => ({ ...prev, chaptersLoading: true }));
  try {
    const book = await getBook(bookId);
    if (!book) throw new Error('这本书已不在书架中');
    const chapters = (await listChapters(bookId)).map(sanitizeChapterInlineTags);
    if (chapters.length === 0) throw new Error('这本书没有可朗读的章节');

    const targetIndex = Math.min(
      Math.max(0, chapterIndex ?? book.lastChapterIndex),
      chapters.length - 1,
    );
    const target = chapters[targetIndex];
    if (!target) throw new Error('章节索引超出范围');

    loadChapter(target, chapterIndex == null ? book.lastLineIndex : 0);

    // 每本书首次打开时自动创建旁白角色：优先全局默认克隆音色，其次全局默认 MiMo 预置音色，
    // 已填 MiMo Key 时默认使用 MiMo 预置音色（零 Key 时仍用系统离线 TTS 保底）
    let characters = await listCharacters(bookId);
    if (!characters.some((character) => character.isNarrator)) {
      const currentSettings = appStore.get().settings;
      const defaultPreset =
        currentSettings.globalDefaultPresetVoice?.trim() ||
        (currentSettings.mimo.apiKey.trim() ? currentSettings.mimo.defaultPresetVoice.trim() || 'mimo_default' : undefined);
      const narrator = makeNarratorCharacter(bookId, {
        clonedVoiceId: currentSettings.globalDefaultClonedVoiceId,
        presetVoice: currentSettings.globalDefaultClonedVoiceId ? undefined : defaultPreset,
      });
      await putCharacter(narrator);
      characters = [narrator, ...characters];
    }

    appStore.set((prev) => ({
      ...prev,
      activeBookId: bookId,
      activeBook: book,
      activeChapters: chapters,
      activeChapterIndex: targetIndex,
      chaptersLoading: false,
      characters,
      charactersLoading: false,
    }));
  } catch (error) {
    appStore.set((prev) => ({ ...prev, chaptersLoading: false }));
    showToast(error instanceof Error ? error.message : '打开书籍失败', 'error');
  }
}

/** 串行化阅读进度落库，防止切章与节流落盘并发覆盖 */
let progressWriteChain: Promise<void> = Promise.resolve();

function enqueueProgressWrite(task: () => Promise<void>): Promise<void> {
  const next = progressWriteChain.then(task, task);
  progressWriteChain = next.catch(() => {});
  return next;
}

/** 切换到指定章节：从头开始朗读，并记住阅读进度 */
export async function selectChapter(index: number): Promise<void> {
  const { activeChapters, activeBookId } = appStore.get();
  const chapter = activeChapters[index];
  if (!chapter) return;

  // 主动切章跳过旧章 flush，避免旧章异步写库与下面 (index, 0) 写入竞态
  loadChapter(chapter, 0, { skipFlush: true });
  appStore.set((prev) => ({ ...prev, activeChapterIndex: index }));

  if (!activeBookId) return;
  try {
    await enqueueProgressWrite(async () => {
      await updateReadingProgress(activeBookId, index, 0);
      appStore.set((prev) => {
        const book = prev.activeBook;
        if (!book || book.id !== activeBookId) return prev;
        if (book.lastChapterIndex === index && book.lastLineIndex === 0) return prev;
        return {
          ...prev,
          activeBook: { ...book, lastChapterIndex: index, lastLineIndex: 0 },
        };
      });
    });
    await refreshBooks();
    notifyReadingProgressChanged();
  } catch {
    // 进度落库失败不影响朗读
  }
}

/**
 * 继续上次的位置朗读：保留 lastLineIndex，不重置到第 1 句。
 * 若播放器当前已加载同一章（例如后台正在播放），不重载以免打断或倒退回旧节流位置。
 */
export function resumeFromProgress(): void {
  const { activeBook, activeChapters, activeChapterIndex } = appStore.get();
  if (!activeBook || activeChapters.length === 0) return;

  const index = Math.min(Math.max(0, activeBook.lastChapterIndex), activeChapters.length - 1);
  const chapter = activeChapters[index];
  if (!chapter) return;

  if (index !== activeChapterIndex) {
    appStore.set((prev) => ({ ...prev, activeChapterIndex: index }));
  }
  if (isChapterLoaded(chapter.id)) return;
  loadChapter(chapter, activeBook.lastLineIndex);
}

// ---------------------------------------------------------------------------
// 角色与配音绑定
// ---------------------------------------------------------------------------

export async function refreshCharacters(): Promise<void> {
  const bookId = appStore.get().activeBookId;
  if (!bookId) return;
  const characters = await listCharacters(bookId);
  appStore.set((prev) => ({ ...prev, characters }));
}

/** 重算每个角色的台词句数并落库（旁白 / unknown / 失效 id 归并到旁白） */
async function recalcSentenceCounts(): Promise<void> {
  const state = appStore.get();
  if (state.characters.length === 0) return;
  const counts = computeSentenceCounts(state.activeChapters, state.characters);
  const next = state.characters.map((character) => ({
    ...character,
    sentenceCount: counts.get(character.id) ?? 0,
  }));
  appStore.set((prev) => ({ ...prev, characters: next }));
  await Promise.all(next.map((character) => putCharacter(character)));
}

export async function saveCharacterProfile(profile: CharacterProfile): Promise<void> {
  await putCharacter(profile);
  await refreshCharacters();
  await recalcSentenceCounts();
  notifyBookMetaOrCharsOnly(profile.bookId);
}

export async function addCharacter(name: string): Promise<CharacterProfile | null> {
  const { activeBookId, characters } = appStore.get();
  if (!activeBookId) return null;
  const trimmed = name.trim();
  if (!trimmed) {
    showToast('请填写角色名', 'error');
    return null;
  }
  const profile = makeCharacterProfile(activeBookId, trimmed, characters.length);
  await putCharacter(profile);
  await refreshCharacters();
  notifyBookMetaOrCharsOnly(activeBookId);
  return profile;
}

/** 删除角色：其台词统一归回旁白，避免出现「哑句」 */
export async function deleteCharacterProfile(
  characterId: string,
  options: { markManual?: boolean } = {},
): Promise<number> {
  const { activeChapters, characters, activeBookId } = appStore.get();
  if (!activeBookId) return 0;
  const target = characters.find((character) => character.id === characterId);
  if (!target || target.isNarrator) return 0;

  const narratorId = characters.find((character) => character.isNarrator)?.id ?? NARRATOR_ID;
  let moved = 0;
  const changedChapters: Chapter[] = [];
  const chapters = activeChapters.map((chapter) => {
    let changed = false;
    const lines = chapter.lines.map((line) => {
      if (line.speakerId !== characterId) return line;
      changed = true;
      moved += 1;
      return options.markManual
        ? { ...line, speakerId: narratorId, manualSpeaker: true }
        : { ...line, speakerId: narratorId };
    });
    if (!changed) return chapter;
    const nextChapter = { ...chapter, lines };
    changedChapters.push(nextChapter);
    return nextChapter;
  });

  // 清理其他角色 independentFrom 中对已删角色的引用
  const cleanedPeers = characters
    .filter(
      (c) =>
        c.id !== characterId &&
        c.independentFrom?.some((entry) => entry === characterId || entry === target.name),
    )
    .map((c) => ({
      ...c,
      independentFrom: (c.independentFrom ?? []).filter(
        (entry) => entry !== characterId && entry !== target.name,
      ),
    }));

  appStore.set((prev) => ({ ...prev, activeChapters: chapters }));
  await Promise.all(changedChapters.map((chapter) => putChapter(chapter)));
  await Promise.all(cleanedPeers.map((peer) => putCharacter(peer)));
  await deleteCharacterRecord(characterId);
  await refreshCharacters();
  await recalcSentenceCounts();
  for (const ch of changedChapters) {
    if (isChapterLoaded(ch.id)) {
      const snap = playerEngine.getSnapshot();
      const wasPlaying = snap.status === 'playing';
      loadChapter(ch, snap.lineIndex, { skipFlush: true });
      if (wasPlaying) play();
    }
  }
  if (changedChapters.length > 0) {
    notifyBookChaptersChanged(activeBookId, changedChapters.map((c) => c.id));
  } else {
    notifyBookMetaOrCharsOnly(activeBookId);
  }
  return moved;
}

/** 消歧归入旁白：复用角色删除并锁定改派句的 manualSpeaker，确保后续重跑不覆盖 */
export async function reassignCharacterToNarrator(characterId: string): Promise<number> {
  return deleteCharacterProfile(characterId, { markManual: true });
}

/** 消歧确认保持独立：持久化独立标记与互不合并关系，重启及后续重跑均保持 */
export async function confirmCharacterIndependent(
  primaryId: string,
  relatedId?: string,
): Promise<void> {
  const { characters, activeBookId } = appStore.get();
  if (!activeBookId) return;
  const primary = characters.find((c) => c.id === primaryId);
  if (!primary || primary.isNarrator) return;

  const updates: CharacterProfile[] = [];
  if (relatedId && relatedId !== primaryId) {
    const related = characters.find((c) => c.id === relatedId);
    if (related && !related.isNarrator) {
      const nextPrimaryIndep = [
        ...new Set([...(primary.independentFrom ?? []), related.id, related.name.trim()].filter(Boolean)),
      ];
      const nextRelatedIndep = [
        ...new Set([...(related.independentFrom ?? []), primary.id, primary.name.trim()].filter(Boolean)),
      ];
      updates.push({ ...primary, disambiguationConfirmed: true, independentFrom: nextPrimaryIndep });
      updates.push({ ...related, independentFrom: nextRelatedIndep });
    } else {
      updates.push({ ...primary, disambiguationConfirmed: true });
    }
  } else {
    updates.push({ ...primary, disambiguationConfirmed: true });
  }

  await Promise.all(updates.map((u) => putCharacter(u)));
  await refreshCharacters();
  notifyBookMetaOrCharsOnly(activeBookId);
}

/** 合并角色：sourceIds 的台词跨章改派到 targetId（锁定 manualSpeaker）、并入别名、保留目标音色绑定并删除源角色 */
export async function mergeCharacters(targetId: string, sourceIds: readonly string[]): Promise<number> {
  const { activeChapters, activeBookId, characters } = appStore.get();
  const sources = new Set(sourceIds.filter((id) => id && id !== targetId));
  if (sources.size === 0) return 0;

  const target = characters.find((c) => c.id === targetId);
  if (!target || target.isNarrator) return 0;
  const sourceProfiles = characters.filter((c) => sources.has(c.id));

  let moved = 0;
  const changedChapters: Chapter[] = [];
  const chapters = activeChapters.map((chapter) => {
    let changed = false;
    const lines = chapter.lines.map((line) => {
      const nextSpeaker = remapSpeakerId(line.speakerId, targetId, sources);
      if (nextSpeaker === line.speakerId) return line;
      changed = true;
      moved += 1;
      return { ...line, speakerId: nextSpeaker, manualSpeaker: true };
    });
    if (!changed) return chapter;
    const nextChapter = { ...chapter, lines };
    changedChapters.push(nextChapter);
    return nextChapter;
  });

  // 将被合并角色的主名与别名并入目标角色，后续重跑 AI 解析可直接归并到目标角色
  let mergedTarget: CharacterProfile | null = target && !target.isNarrator ? target : null;
  if (mergedTarget && sourceProfiles.length > 0) {
    const mergedAliases = [
      ...new Set(
        [
          ...(mergedTarget.aliases ?? []),
          ...sourceProfiles.flatMap((sp) => [sp.name.trim(), ...(sp.aliases ?? []).map((a) => a.trim())]),
        ].filter((alias) => alias && alias !== mergedTarget?.name.trim() && alias !== '旁白'),
      ),
    ];
    const sourceTokens = new Set(sourceProfiles.flatMap((sp) => [sp.id, sp.name.trim()]));
    const nextIndependent = mergedTarget.independentFrom?.filter((entry) => !sourceTokens.has(entry));
    const updatedTarget: CharacterProfile = {
      ...mergedTarget,
      aliases: mergedAliases,
      ...(nextIndependent && nextIndependent.length > 0 ? { independentFrom: nextIndependent } : {}),
    };
    if (!nextIndependent || nextIndependent.length === 0) {
      delete updatedTarget.independentFrom;
    }
    mergedTarget = updatedTarget;
  }

  await commitCharacterMerge(mergedTarget, changedChapters, [...sources]);
  appStore.set((prev) => ({ ...prev, activeChapters: chapters }));
  await refreshCharacters();
  await recalcSentenceCounts();
  for (const ch of changedChapters) {
    if (isChapterLoaded(ch.id)) {
      const snap = playerEngine.getSnapshot();
      const wasPlaying = snap.status === 'playing';
      loadChapter(ch, snap.lineIndex, { skipFlush: true });
      if (wasPlaying) play();
    }
  }
  if (activeBookId) {
    if (changedChapters.length > 0) {
      notifyBookChaptersChanged(activeBookId, changedChapters.map((c) => c.id));
    } else {
      notifyBookMetaOrCharsOnly(activeBookId);
    }
  }
  return moved;
}

/** 原子写入或清理单本书的「重跑全书」断点，仅合并 pendingReparse 字段到当前视图避免覆盖并发进度 */
export async function setBookPendingReparse(
  bookId: string,
  pendingReparse: BookPendingReparse | null,
): Promise<Book | null> {
  const updated = await updateBookPendingReparse(bookId, pendingReparse);
  if (!updated) return null;
  if (appStore.get().activeBookId === bookId) {
    appStore.set((prev) => {
      if (!prev.activeBook || prev.activeBook.id !== bookId) {
        return { ...prev, activeBook: updated };
      }
      const nextBook: Book = { ...prev.activeBook };
      if (updated.pendingReparse) nextBook.pendingReparse = updated.pendingReparse;
      else delete nextBook.pendingReparse;
      return { ...prev, activeBook: nextBook };
    });
  }
  await refreshBooks();
  return updated;
}

/** 随单章落盘同步推进的重跑断点上下文（仅当本章完整解析且非 partial 时才从待办移除） */
export interface ReparseChapterCommit {
  currentPending: BookPendingReparse;
  chapterId: string;
}

/**
 * 应用一章的 AI 标注：在内存中完成角色补建/合并与行号回填，
 * 随后在同一 IndexedDB 事务内原子校验书籍仍存在并一次性提交章节、角色、已解析章数与可选的重跑断点。
 * 若本章仍为部分解析（partial），部分结果照常落盘供播放，但本章会保留在重跑待办队列中供下次续跑。
 */
export async function applyAnnotation(
  bookId: string,
  chapterId: string,
  result: AnnotationResult,
  reparseCommit?: ReparseChapterCommit,
): Promise<{
  partial: boolean;
  omittedDialogueCount: number;
  omittedDetailedCount: number;
  incompleteDetailed?: boolean;
  bookDeleted?: boolean;
}> {
  const existingBook = await getBook(bookId);
  if (!existingBook) {
    return { partial: false, omittedDialogueCount: 0, omittedDetailedCount: 0, bookDeleted: true };
  }

  const state = appStore.get();
  const isSameActive = state.activeBookId === bookId;
  const bookChapters = isSameActive ? state.activeChapters : await listChapters(bookId);
  const chapter = bookChapters.find((c) => c.id === chapterId);
  if (!chapter) {
    return {
      partial: false,
      omittedDialogueCount: 0,
      omittedDetailedCount: 0,
      bookDeleted: !(await getBook(bookId)),
    };
  }

  const characters = isSameActive ? [...state.characters] : await listCharacters(bookId);
  // 名称和别名是一对多索引：同名角色必须保留全部候选，不能由最后写入的 ID 覆盖前者。
  const nameToId = new Map<string, string[]>();
  const addNameIndex = (name: string, id: string): void => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const ids = nameToId.get(trimmed) ?? [];
    if (!ids.includes(id)) ids.push(id);
    nameToId.set(trimmed, ids);
  };
  for (const c of characters) {
    addNameIndex(c.name, c.id);
    for (const alias of c.aliases) addNameIndex(alias, c.id);
  }
  const narratorId = characters.find((c) => c.isNarrator)?.id ?? NARRATOR_ID;
  addNameIndex('旁白', narratorId);

  const registerAliases = (id: string, aliases?: readonly string[]): void => {
    for (const alias of aliases ?? []) {
      const trimmed = alias.trim();
      if (trimmed) addNameIndex(trimmed, id);
    }
  };

  const knownNamesList = characters.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
  const guardedAnnotation = guardChapterLineSpeakers({
    chapterLines: chapter.lines.map((line, index) => ({
      index,
      text: line.text,
      isDialogue: line.isDialogue,
      manualSpeaker: line.manualSpeaker,
    })),
    annotatedLines: result.lines,
    annotatedCharacters: result.characters,
    knownNames: knownNamesList,
  });
  const effectiveResult: AnnotationResult = {
    ...result,
    characters: guardedAnnotation.characters,
    lines: guardedAnnotation.lines,
    guardDecisions: guardedAnnotation.decisions,
  };

  const ensureCharacter = (name: string, hint?: AnnotatedCharacter): string | undefined => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === '旁白' || isUnknownSpeakerLabel(trimmed, knownNamesList)) return narratorId;
    const found = nameToId.get(trimmed) ?? [];
    if (found.length > 0) return found.length === 1 ? found[0] : undefined;
    const profile = makeCharacterProfile(bookId, trimmed, characters.length + 1);
    if (hint?.gender) profile.gender = hint.gender;
    if (hint?.ageGroup) profile.ageGroup = hint.ageGroup;
    if (hint?.voiceDescription) profile.voiceDescription = hint.voiceDescription;
    if (hint?.aliases?.length) {
      profile.aliases = [...new Set(hint.aliases.map((a) => a.trim()).filter(Boolean))];
    }
    characters.push(profile);
    addNameIndex(trimmed, profile.id);
    registerAliases(profile.id, profile.aliases);
    return profile.id;
  };

  const hasNonManualLineReference = (name: string): boolean => {
    const trimmed = name.trim();
    return effectiveResult.lines.some((ann) => {
      if (ann.speaker?.trim() !== trimmed) return false;
      const line = chapter.lines[ann.i];
      return Boolean(line && !line.manualSpeaker);
    });
  };

  // 1) characters 数组：纯内存新建或合并（避免在最终事务前向 IndexedDB 写半成品角色）
  const isBlockedAliasMerge = (existing: CharacterProfile, candidate: AnnotatedCharacter): boolean => {
    const candidateName = candidate.name.trim();
    if (existing.name.trim() === candidateName) return false;
    if (existing.independentFrom?.includes(candidateName)) return true;
    const candidateTerms = new Set([
      candidateName,
      ...(candidate.aliases ?? []).map((a) => a.trim()).filter(Boolean),
    ]);
    if (existing.independentFrom?.some((entry) => candidateTerms.has(entry))) return true;
    // 明确性别冲突（男 vs 女）绝不因别名重叠被自动归并（保护同姓不同性别人物）
    if (
      existing.gender &&
      candidate.gender &&
      existing.gender !== 'neutral' &&
      candidate.gender !== 'neutral' &&
      ((existing.gender === 'male' && candidate.gender === 'female') ||
        (existing.gender === 'female' && candidate.gender === 'male'))
    ) {
      return true;
    }
    return false;
  };

  // 本次返回里被多个候选角色共同声称的名称/别名是歧义线索：不能作为「唯一别名」把
  // 另一个正式角色并进已有角色（否则结果会随模型返回顺序变化，谁先被处理谁吞并对方）。
  const incomingTermCount = new Map<string, number>();
  for (const ac of effectiveResult.characters) {
    const terms = new Set(
      [ac.name.trim(), ...(ac.aliases ?? []).map((a) => a.trim())].filter(Boolean),
    );
    for (const term of terms) incomingTermCount.set(term, (incomingTermCount.get(term) ?? 0) + 1);
  }

  for (const ac of effectiveResult.characters) {
    const name = ac.name.trim();
    if (!name || isUnknownSpeakerLabel(name, knownNamesList)) continue;
    const exactIds = nameToId.get(name) ?? [];
    let existingId = exactIds.length === 1 ? exactIds[0] : undefined;
    if (exactIds.length > 1) {
      // 同名候选没有上下文可供消歧时，保留现有角色，不创建第三个同名角色。
      continue;
    }
    if (!existingId) {
      for (const alias of ac.aliases ?? []) {
        const aliasText = alias.trim();
        if (incomingTermCount.get(aliasText) !== 1) continue;
        const hitIds = nameToId.get(aliasText) ?? [];
        if (hitIds.length !== 1) continue;
        const hitId = hitIds[0];
        const candidateExisting = characters.find((c) => c.id === hitId);
        if (candidateExisting && isBlockedAliasMerge(candidateExisting, ac)) continue;
        existingId = hitId;
        break;
      }
    }
    if (!existingId) {
      const referencedAlias = (ac.aliases ?? []).some((alias) => hasNonManualLineReference(alias));
      if (hasNonManualLineReference(name) || referencedAlias) ensureCharacter(name, ac);
      continue;
    }
    const idx = characters.findIndex((c) => c.id === existingId);
    if (idx < 0) continue;
    const existing = characters[idx];
    if (isBlockedAliasMerge(existing, ac)) {
      const profile = makeCharacterProfile(bookId, name, characters.length + 1);
      if (ac.gender) profile.gender = ac.gender;
      if (ac.ageGroup) profile.ageGroup = ac.ageGroup;
      if (ac.voiceDescription) profile.voiceDescription = ac.voiceDescription;
      if (ac.aliases?.length) {
        profile.aliases = [...new Set(ac.aliases.map((a) => a.trim()).filter(Boolean))];
      }
      characters.push(profile);
      addNameIndex(name, profile.id);
      registerAliases(profile.id, profile.aliases);
      continue;
    }
    const blockedTerms = new Set(existing.independentFrom ?? []);
    const incomingAliases = (ac.aliases ?? [])
      .map((a) => a.trim())
      .filter((a) => a && a !== existing.name.trim() && !blockedTerms.has(a));
    if (name !== existing.name.trim() && !blockedTerms.has(name)) {
      incomingAliases.push(name);
    }
    const mergedAliases = [
      ...new Set([...(existing.aliases ?? []), ...incomingAliases]),
    ];
    const keepGender =
      existing.manualProfile || (existing.gender && existing.gender !== 'neutral');
    const keepAge = existing.manualProfile || Boolean(existing.ageGroup);
    const updated: CharacterProfile = {
      ...existing,
      gender: keepGender ? existing.gender : (ac.gender ?? existing.gender),
      ageGroup: keepAge ? existing.ageGroup : (ac.ageGroup ?? existing.ageGroup),
      // 声音描述参与整本书的合成与缓存键。只在建角时采纳 AI 建议，已有空值也保留。
      aliases: mergedAliases,
    };
    characters[idx] = updated;
    if (!blockedTerms.has(name)) addNameIndex(name, existingId);
    registerAliases(existingId, mergedAliases);
  }

  // 2) lines 中出现但未入表的非旁白说话人兜底建角（纯内存）
  for (const ann of effectiveResult.lines) {
    const name = ann.speaker?.trim();
    if (!name || name === '旁白' || isUnknownSpeakerLabel(name, knownNamesList)) continue;
    const line = chapter.lines[ann.i];
    // 人工锁定的句子拥有唯一归属；模型返回的旧碎片名不能借此复活角色。
    if (line?.manualSpeaker) continue;
    if ((nameToId.get(name) ?? []).length === 0) ensureCharacter(name);
  }

  // 3) 按行号回填（区分手动指定、有意省略普通旁白、精标逐行漏标与模型漏对白）；
  // 精标模式漏标任意非手改行时保留漏标行的原有数据并标为未完成（aiAnnotated: false），防止续跑误跳过。
  const { lines, omittedDialogueCount } = applyAnnotationToLines(
    chapter.lines,
    effectiveResult,
    nameToId,
    narratorId,
  );
  const returnedIndices = new Set(effectiveResult.lines.map((l) => l.i));
  let omittedDetailedCount = 0;
  if (effectiveResult.incompleteDetailed) {
    for (let pos = 0; pos < chapter.lines.length; pos += 1) {
      if (!chapter.lines[pos].manualSpeaker && !returnedIndices.has(pos)) {
        omittedDetailedCount += 1;
      }
    }
  }
  const incompleteDetailed = omittedDetailedCount > 0;
  const partial = omittedDialogueCount > 0 || incompleteDetailed;
  const preserveOriginalLines = incompleteDetailed && effectiveResult.lines.length === 0;

  const nextChapter: Chapter = {
    ...chapter,
    lines: preserveOriginalLines ? chapter.lines : lines,
    aiAnnotated: !partial,
    aiAnnotationStatus: partial ? 'partial' : 'complete',
    aiOmittedDialogues: omittedDialogueCount,
    aiOmittedDetailed: omittedDetailedCount,
  };
  const updatedChapters = bookChapters.map((c) => (c.id === chapterId ? nextChapter : c));
  const counts = computeSentenceCounts(updatedChapters, characters);
  const recountedCharacters = characters.map((character) => ({
    ...character,
    sentenceCount: counts.get(character.id) ?? 0,
  }));
  const parsedCount = updatedChapters.filter((c) => c.aiAnnotated).length;

  // 重跑队列仅移除「完整解析」的章节；部分结果允许落盘供播放，但保留在待办队列中供下次续跑沿用原模式
  let pendingReparseUpdate: BookPendingReparse | null | undefined = undefined;
  if (reparseCommit) {
    if (!partial) {
      const nextRemaining = reparseCommit.currentPending.remainingChapterIds.filter(
        (id) => id !== reparseCommit.chapterId,
      );
      pendingReparseUpdate =
        nextRemaining.length > 0
          ? {
              ...reparseCommit.currentPending,
              remainingChapterIds: nextRemaining,
              completedChapters: reparseCommit.currentPending.completedChapters + 1,
              updatedAt: Date.now(),
            }
          : null;
    } else {
      pendingReparseUpdate = {
        ...reparseCommit.currentPending,
        updatedAt: Date.now(),
      };
    }
  }

  // 单事务原子校验书仍存在并同步提交章节/角色/书架计数/本轮重跑断点：
  // 若期间发生过数据恢复（restoreEpoch 变更或恢复进行中），直接丢弃旧任务迟到结果，绝不污染恢复后的数据库。
  const bridge = getNativeBackupBridge();
  const startEpoch = getRestoreEpoch();
  if (bridge) {
    const rs = await bridge.getRestoreState().catch(() => ({ restoreInProgress: false, restoreEpoch: 0 }));
    if (rs.restoreInProgress) {
      return { partial: false, omittedDialogueCount: 0, omittedDetailedCount: 0, bookDeleted: false };
    }
  }
  if (getRestoreEpoch() !== startEpoch) {
    return { partial: false, omittedDialogueCount: 0, omittedDetailedCount: 0, bookDeleted: false };
  }
  const committedBook = await commitChapterAnnotationIfBookExists(
    bookId,
    nextChapter,
    recountedCharacters,
    parsedCount,
    pendingReparseUpdate,
  );
  if (!committedBook) {
    return { partial: false, omittedDialogueCount: 0, omittedDetailedCount: 0, bookDeleted: true };
  }
  notifyAiChapterAnnotated(bookId, chapterId);

  if (appStore.get().activeBookId === bookId) {
    appStore.set((prev) => {
      const nextActiveBook: Book =
        prev.activeBook && prev.activeBook.id === bookId
          ? {
              ...prev.activeBook,
              aiParsedChapters: committedBook.aiParsedChapters,
            }
          : { ...committedBook };
      if (committedBook.pendingReparse) nextActiveBook.pendingReparse = committedBook.pendingReparse;
      else delete nextActiveBook.pendingReparse;
      return {
        ...prev,
        activeBook: nextActiveBook,
        activeChapters: updatedChapters,
        characters: recountedCharacters,
      };
    });
  }
  await refreshBooks();

  // 4) 热重载：播放器正加载该章时同步替换（保留当前句与播放态）
  if (isChapterLoaded(chapterId)) {
    const snap = playerEngine.getSnapshot();
    const wasPlaying = snap.status === 'playing';
    const lineIdx = snap.lineIndex;
    loadChapter(nextChapter, lineIdx, { skipFlush: true });
    if (wasPlaying) play();
  }
  return {
    partial,
    omittedDialogueCount,
    omittedDetailedCount,
    incompleteDetailed,
    bookDeleted: false,
  };
}

/** 应用「一键智能匹配音色」结果，返回改动角色数 */
export async function applyVoiceMatches(matches: readonly CharacterVoiceMatch[]): Promise<number> {
  const state = appStore.get();
  const byId = new Map(matches.map((m) => [m.characterId, m]));
  let changed = 0;
  const next = state.characters.map((c) => {
    const m = byId.get(c.id);
    if (!m) return c;
    changed += 1;
    return {
      ...c,
      engine: m.engine,
      clonedVoiceId: m.clonedVoiceId,
      presetVoice: m.presetVoice,
    };
  });
  if (changed === 0) return 0;
  appStore.set((prev) => ({ ...prev, characters: next }));
  await Promise.all(next.map((c) => putCharacter(c)));
  if (state.activeBookId) notifyBookMetaOrCharsOnly(state.activeBookId);
  return changed;
}

/** 播放页即时改派单句说话人；返回更新后的章节供播放器重载 */
export async function assignLineSpeaker(
  chapterId: string,
  lineId: string,
  speakerId: string,
): Promise<Chapter | null> {
  const { activeChapters } = appStore.get();
  const index = activeChapters.findIndex((chapter) => chapter.id === chapterId);
  const chapter = activeChapters[index];
  if (!chapter) return null;

  let changed = false;
  const lines = chapter.lines.map((line) => {
    if (line.id !== lineId || (line.speakerId === speakerId && line.manualSpeaker)) return line;
    changed = true;
    return { ...line, speakerId, manualSpeaker: true };
  });
  if (!changed) return chapter;

  const next = { ...chapter, lines };
  const chapters = [...activeChapters];
  chapters[index] = next;
  appStore.set((prev) => ({ ...prev, activeChapters: chapters }));

  await putChapter(next);
  await recalcSentenceCounts();
  notifyBookChaptersChanged(chapter.bookId, [chapterId]);
  return next;
}

/** 保存播放页单句校正；说话人和语气分别写入人工保护状态，空字符串表示显式清空。 */
export async function saveLineCorrection(
  chapterId: string,
  lineId: string,
  patch: {
    speakerId?: string;
    styleTag?: string;
    inlineTag?: string;
    directingHint?: string;
    audioVersion?: number;
  },
): Promise<Chapter | null> {
  const state = appStore.get();
  const chapter = state.activeChapters.find((item) => item.id === chapterId);
  if (!chapter || chapter.bookId !== state.activeBookId) return null;

  const hasSpeakerChange = Object.prototype.hasOwnProperty.call(patch, 'speakerId');
  const hasDirectingChange = ['styleTag', 'inlineTag', 'directingHint'].some((key) =>
    Object.prototype.hasOwnProperty.call(patch, key),
  );
  const hasAudioVersionChange = Object.prototype.hasOwnProperty.call(patch, 'audioVersion');
  if (!hasSpeakerChange && !hasDirectingChange && !hasAudioVersionChange) return chapter;

  const linePatch: Parameters<typeof updateChapterLine>[2] = {};
  if (hasSpeakerChange) {
    const speakerId = patch.speakerId?.trim();
    if (speakerId) {
      linePatch.speakerId = speakerId;
      linePatch.manualSpeaker = true;
    }
  }
  if (hasDirectingChange) {
    linePatch.manualDirecting = true;
    for (const key of ['styleTag', 'inlineTag', 'directingHint'] as const) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const value = patch[key]?.trim();
      linePatch[key] = value || undefined;
    }
  }
  if (hasAudioVersionChange) {
    linePatch.audioVersion = patch.audioVersion;
  }

  const updatedChapter = await updateChapterLine(chapterId, lineId, linePatch);
  if (!updatedChapter) return null;

  const current = appStore.get();
  if (current.activeBookId === updatedChapter.bookId) {
    appStore.set((prev) => ({
      ...prev,
      activeChapters: prev.activeChapters.map((item) =>
        item.id === updatedChapter.id ? updatedChapter : item,
      ),
    }));
    if (hasSpeakerChange) await recalcSentenceCounts();
    notifyBookChaptersChanged(updatedChapter.bookId, [updatedChapter.id]);
  }
  return updatedChapter;
}

/** 多人配音 / 单音色通读（单事务仅更新 castMode，避免旧快照覆写并发进度或断点） */
export async function setCastMode(mode: 'multi' | 'single'): Promise<void> {
  const { activeBookId, activeBook } = appStore.get();
  if (!activeBookId || !activeBook || activeBook.castMode === mode) return;

  const updated = await updateBookCastMode(activeBookId, mode);
  if (!updated) return;
  appStore.set((prev) =>
    prev.activeBook && prev.activeBook.id === activeBookId
      ? { ...prev, activeBook: { ...prev.activeBook, castMode: updated.castMode } }
      : prev,
  );
  await refreshBooks();
  notifyBookMetaOrCharsOnly(activeBookId);
}

/** 设置本书级默认克隆音色（不修改全局设置或其他书籍）。 */
export async function setBookDefaultClonedVoice(voiceId: string | undefined): Promise<void> {
  const { activeBookId } = appStore.get();
  if (!activeBookId) return;
  const updated = await updateBookDefaultClonedVoice(activeBookId, voiceId);
  if (!updated) return;
  appStore.set((prev) =>
    prev.activeBook?.id === activeBookId ? { ...prev, activeBook: updated } : prev,
  );
  await refreshBooks();
  notifyBookMetaOrCharsOnly(activeBookId);
}

/** 播放器回调：把「当前章节 + 句号」落盘，并同步内存中的 Book 进度 */
async function persistPlaybackProgress(chapterId: string, lineIndex: number): Promise<void> {
  const state = appStore.get();
  const bookId = state.activeBookId;
  if (!bookId) return;

  const chapter = state.activeChapters.find((item) => item.id === chapterId);
  const chapterIndex = chapter?.index ?? state.activeChapterIndex;

  try {
    await enqueueProgressWrite(async () => {
      await updateReadingProgress(bookId, chapterIndex, lineIndex);
      appStore.set((prev) => {
        const book = prev.activeBook;
        if (!book || book.id !== bookId) return prev;
        if (book.lastChapterIndex === chapterIndex && book.lastLineIndex === lineIndex) return prev;
        return {
          ...prev,
          activeBook: { ...book, lastChapterIndex: chapterIndex, lastLineIndex: lineIndex },
        };
      });
      notifyReadingProgressChanged();
    });
  } catch {
    // 存储失败不打断播放
  }
}

// ---------------------------------------------------------------------------
// 克隆音色库 & 全局设置
// ---------------------------------------------------------------------------

export async function refreshClonedVoices(): Promise<void> {
  appStore.set((prev) => ({ ...prev, voicesLoading: true }));
  try {
    const clonedVoices = await listClonedVoices();
    appStore.set((prev) => ({ ...prev, clonedVoices, voicesLoading: false }));
  } catch (error) {
    appStore.set((prev) => ({ ...prev, voicesLoading: false }));
    showToast(error instanceof Error ? error.message : '读取克隆音色库失败', 'error');
  }
}

export async function saveClonedVoice(
  voice: ClonedVoice,
  options: { setAsGlobalDefault?: boolean } = {},
): Promise<void> {
  await putClonedVoice(voice);
  if (options.setAsGlobalDefault) {
    updateAppSettings({ globalDefaultClonedVoiceId: voice.id });
  }
  await refreshClonedVoices();
  notifyVoiceChanged();
}

export async function removeClonedVoice(voiceId: string): Promise<void> {
  await runTrackedVoiceDeletion(voiceId, () => deleteClonedVoiceRecord(voiceId));
  if (appStore.get().settings.globalDefaultClonedVoiceId === voiceId) {
    updateAppSettings({ globalDefaultClonedVoiceId: undefined });
  }
  await refreshClonedVoices();
  showToast('已删除克隆音色', 'success');
}

export function setGlobalDefaultClonedVoice(voiceId: string | undefined): void {
  updateAppSettings({
    globalDefaultClonedVoiceId: voiceId,
    ...(voiceId ? { globalDefaultPresetVoice: undefined } : {}),
  });
  showToast(voiceId ? '已设为全局默认克隆音色' : '已取消全局默认克隆音色', 'success');
}

export function setGlobalDefaultPresetVoice(voiceId: string | undefined): void {
  updateAppSettings({
    globalDefaultPresetVoice: voiceId,
    ...(voiceId ? { globalDefaultClonedVoiceId: undefined } : {}),
  });
  showToast(voiceId ? `已将「${voiceId}」设为全局默认音色` : '已取消全局默认预置音色', 'success');
}

export function updateAppSettings(
  patch: Parameters<typeof patchSettings>[0],
): AppSettings {
  const next = patchSettings(patch);
  const appearance = next.appearance;
  applyAppearance(appearance);
  const resolvedTheme = resolveThemeMode(appearance.themeMode);
  appStore.set((prev) => ({ ...prev, theme: resolvedTheme, settings: next }));
  return next;
}

export async function clearAllAudioCache(): Promise<void> {
  await stopIdleCache();
  await clearAudioCacheDb();
  await clearAllNativeAudioCache();
  notifyAudioCacheChanged();
  showToast('已清空全部音频缓存', 'success');
}

export function toggleTheme(): void {
  const current = appStore.get();
  // 跟随系统时：按当前实际明暗切到对立态（显式设置 themeMode），避免与系统偏好纠缠
  const currentResolved = current.settings.appearance?.themeMode === 'system'
    ? resolveThemeMode('system')
    : current.theme;
  const next = currentResolved === 'dark' ? 'light' : 'dark';
  updateAppSettings({ theme: next, appearance: { themeMode: next } });
}

/** 应用启动：加载设置 → 应用主题 → 载入书架与音色库 → 接线播放器 */
export async function initApp(): Promise<void> {
  setPlayerNotifier((text, kind) => showToast(text, kind ?? 'info'));
  setProgressSink((chapterId, lineIndex) => {
    void persistPlaybackProgress(chapterId, lineIndex);
  });
  setChapterAdvanceHandler(async () => {
    const { activeChapters, activeChapterIndex } = appStore.get();
    const nextIndex = activeChapterIndex + 1;
    const next = activeChapters[nextIndex];
    if (!next) return null;
    appStore.set((prev) => ({ ...prev, activeChapterIndex: nextIndex }));
    return { chapter: next, index: nextIndex };
  });

  // 每句开播前解析「该用哪个引擎 / 哪个音色 / 哪个场景」
  setVoiceResolver((line) => {
    const state = appStore.get();
    const book = state.activeBook;
    if (!book) {
      return { engine: 'system_tts', bookId: '', voiceKey: 'system', styleKey: '' };
    }
    return resolveVoiceForLine({
      line,
      book,
      characters: state.characters,
      clonedVoices: state.clonedVoices,
      settings: state.settings,
    });
  });

  registerBackupRuntimeHooks({
    pauseWriters: async () => {
      releasePlaybackResources();
      await stopIdleCache();
      for (const hook of [...beforeRestoreHooks]) {
        await hook();
      }
      await progressWriteChain;
    },
    reloadState: async () => {
      clearActiveBook();
      releasePlaybackResources();
      await Promise.all([refreshBooks(), refreshClonedVoices()]);
    },
    notify: (text, kind) => showToast(text, kind ?? 'info'),
  });

  const settings = await initializeSettings();
  applyAppearance(settings.appearance);
  appStore.set((prev) => ({
    ...prev,
    theme: resolveThemeMode(settings.appearance.themeMode),
    settings,
  }));
  // 跟随系统：监听 prefers-color-scheme 变化实时更新 <html data-theme>
  installSystemThemeWatcher(() => appStore.get().settings.appearance.themeMode);
  await Promise.all([refreshBooks(), refreshClonedVoices(), syncIdleCacheFromNative()]);
  const recovery = await checkStartupRecovery();
  if (!recovery) {
    const migration = await runV2DataMigration({
      settings,
      preSnapshot: async () => {
        if (!getNativeBackupBridge() || !appStore.get().books.length) return;
        const snapshot = await runEncryptedBackupNow('pre_v2_migration', { fullRefresh: true });
        if (!snapshot.committed || !snapshot.generation) throw new Error('迁移前备份未完成');
        return snapshot.generation.generation;
      },
    });
    if (migration.status === 'failed') showToast('书库升级未完成，将在下次启动时重试', 'error');
  }
}
