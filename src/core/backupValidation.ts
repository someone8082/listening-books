/**
 * 自动备份数据结构校验、SHA-256 摘要计算、分片键归一化与完整快照比对。
 *
 * 约束：
 * - 纯 TypeScript 实现，不依赖 Preact 或 DOM；
 * - 严格校验业务对象结构与关系一致性（章节数严格相等、序号唯一连续、章节/角色归属、
 *   台词说话人归属、克隆音色绑定有效、阅读进度合法、AI 已解析数与 pendingReparse 一致、不含 API Key）；
 * - 确定性排序后计算 contentDigest，确保同内容两次恢复/导出摘要完全一致。
 */

import type { AiHistoryRecord, BackupDbSnapshot } from '../storage/db';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID, type Book, type Chapter, type CharacterProfile, type ClonedVoice } from '../types/models';
import { digestBase64 } from './contentDigest';
import type { BackupSummary } from './nativeBackup';

/** 计算 UTF-8 文本的 64 位小写十六进制 SHA-256 */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 将任意 ID（如 bookId / chapterId 中的冒号）映射为安全路径段（^[a-zA-Z0-9._-]{1,64}$） */
export function toSafePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 40);
  const suffix = digestBase64(raw).slice(0, 12);
  const prefix = cleaned && !cleaned.startsWith('.') ? cleaned : 'id';
  return `${prefix}-${suffix}`;
}

export interface ProgressEntry {
  bookId: string;
  lastChapterIndex: number;
  lastLineIndex: number;
}

export interface BackupVoiceMeta {
  id: string;
  name: string;
  gender: ClonedVoice['gender'];
  ageGroup: ClonedVoice['ageGroup'];
  tags: string[];
  styleMode?: ClonedVoice['styleMode'];
  defaultStyle: string;
  mimeType: ClonedVoice['mimeType'];
  durationSec: number;
  sizeBytes: number;
  audioDigest?: string;
  audioChunkKey: string;
  createdAt: number;
}

/** 构造规范化后的快照统计摘要（按稳定顺序） */
export function buildBackupSummary(snapshot: BackupDbSnapshot): BackupSummary {
  let totalLines = 0;
  let totalChars = 0;
  for (const ch of snapshot.chapters) {
    totalLines += Array.isArray(ch.lines) ? ch.lines.length : 0;
    totalChars += typeof ch.charCount === 'number' ? ch.charCount : 0;
  }
  const bookTitles = [...snapshot.books]
    .sort((a, b) => b.importedAt - a.importedAt || a.id.localeCompare(b.id))
    .slice(0, 20)
    .map((b) => b.title);
  return {
    bookCount: snapshot.books.length,
    chapterCount: snapshot.chapters.length,
    characterCount: snapshot.characters.length,
    clonedVoiceCount: snapshot.clonedVoices.length,
    aiHistoryCount: snapshot.aiHistory.length,
    totalLines,
    totalChars,
    bookTitles,
  };
}

const stableChapterCache = new WeakMap<object, string>();

/** 递归按键名排序序列化，确保同内容快照得到确定性 SHA-256 摘要 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = new Array<string>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      parts[i] = stableStringify(value[i]);
    }
    return `[${parts.join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const parts = new Array<string>(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    parts[i] = `${JSON.stringify(k)}:${stableStringify(obj[k])}`;
  }
  return `{${parts.join(',')}}`;
}

function stableStringifyCachedChapter(chapter: Chapter): string {
  const cached = stableChapterCache.get(chapter);
  if (cached !== undefined) return cached;
  const serialized = stableStringify(chapter);
  stableChapterCache.set(chapter, serialized);
  return serialized;
}

/** 对完整受保护快照计算确定性 SHA-256 内容摘要（未变 Chapter 复用 WeakMap 序列化结果，100% 保持原摘要兼容） */
export async function computeSnapshotContentDigest(snapshot: BackupDbSnapshot): Promise<string> {
  const booksStr = stableStringify([...snapshot.books].sort((a, b) => a.id.localeCompare(b.id)));
  const sortedChapters = [...snapshot.chapters].sort((a, b) => a.id.localeCompare(b.id));
  const chaptersStr = `[${sortedChapters.map((c) => stableStringifyCachedChapter(c)).join(',')}]`;
  const charactersStr = stableStringify([...snapshot.characters].sort((a, b) => a.id.localeCompare(b.id)));
  const voicesStr = stableStringify([...snapshot.clonedVoices].sort((a, b) => a.id.localeCompare(b.id)));
  const historyStr = stableStringify([...snapshot.aiHistory].sort((a, b) => a.bookId.localeCompare(b.bookId)));
  // 与原 canonical 对象键字母序完全一致：aiHistory, books, chapters, characters, clonedVoices
  const payload = `{"aiHistory":${historyStr},"books":${booksStr},"chapters":${chaptersStr},"characters":${charactersStr},"clonedVoices":${voicesStr}}`;
  return sha256Hex(payload);
}

export interface SnapshotValidationResult {
  valid: boolean;
  errors: string[];
}

const MAX_BOOKS = 2000;
const MAX_CHAPTERS = 100_000;
const MAX_VOICES = 500;

/**
 * 严格校验完整业务快照的结构、类型、边界与关系一致性（P1-4）。
 * 同步用于：备份前预检、恢复前预检、以及数据库启动完整性核验。
 */
export function validateBackupDbSnapshot(raw: unknown): SnapshotValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['快照不是有效对象'] };
  }
  const snap = raw as Partial<BackupDbSnapshot> & Record<string, unknown>;
  if ('apiKey' in snap || 'settings' in snap || 'authorization' in snap) {
    errors.push('自动备份快照禁止包含设置或 API Key 字段');
  }
  if (!Array.isArray(snap.books)) errors.push('缺少 books 数组');
  if (!Array.isArray(snap.chapters)) errors.push('缺少 chapters 数组');
  if (!Array.isArray(snap.characters)) errors.push('缺少 characters 数组');
  if (!Array.isArray(snap.clonedVoices)) errors.push('缺少 clonedVoices 数组');
  if (!Array.isArray(snap.aiHistory)) errors.push('缺少 aiHistory 数组');
  if (errors.length > 0) return { valid: false, errors };

  const books = snap.books as Book[];
  const chapters = snap.chapters as Chapter[];
  const characters = snap.characters as CharacterProfile[];
  const clonedVoices = snap.clonedVoices as ClonedVoice[];
  const aiHistory = snap.aiHistory as AiHistoryRecord[];

  if (books.length > MAX_BOOKS) errors.push(`书籍数量超过上限 (${MAX_BOOKS})`);
  if (chapters.length > MAX_CHAPTERS) errors.push(`章节数量超过上限 (${MAX_CHAPTERS})`);
  if (clonedVoices.length > MAX_VOICES) errors.push(`克隆音色数量超过上限 (${MAX_VOICES})`);

  const voiceIds = new Set<string>();
  for (const v of clonedVoices) {
    if (!v || typeof v.id !== 'string' || !v.id.trim()) {
      errors.push('存在缺少 id 的克隆音色');
      continue;
    }
    if (voiceIds.has(v.id)) errors.push(`重复的克隆音色 id: ${v.id}`);
    voiceIds.add(v.id);
    if (typeof v.name !== 'string' || !v.name.trim()) {
      errors.push(`克隆音色 ${v.id} 缺少名称`);
    }
    if (typeof v.base64Data !== 'string' || v.base64Data.length === 0) {
      errors.push(`克隆音色 ${v.id} 缺少参考音频 base64Data`);
    }
  }

  const bookIds = new Set<string>();
  const chaptersByBook = new Map<string, Chapter[]>();
  const charsByBook = new Map<string, Set<string>>();

  for (const b of books) {
    if (!b || typeof b.id !== 'string' || !b.id.trim()) {
      errors.push('存在缺少合法 id 的书籍记录');
      continue;
    }
    if (bookIds.has(b.id)) errors.push(`重复的书籍 id: ${b.id}`);
    bookIds.add(b.id);
    chaptersByBook.set(b.id, []);
    charsByBook.set(b.id, new Set());
    if (typeof b.title !== 'string') errors.push(`书籍 ${b.id} 缺少标题`);
    if (!Number.isInteger(b.chapterCount) || b.chapterCount < 0) {
      errors.push(`书籍 ${b.id} chapterCount 非法`);
    }
    if (!Number.isInteger(b.lastChapterIndex) || b.lastChapterIndex < 0) {
      errors.push(`书籍 ${b.id} lastChapterIndex 非法`);
    } else if (b.chapterCount > 0 && b.lastChapterIndex >= b.chapterCount) {
      errors.push(`书籍 ${b.id} 阅读进度章节号越界 (${b.lastChapterIndex}/${b.chapterCount})`);
    }
    if (!Number.isInteger(b.lastLineIndex) || b.lastLineIndex < 0) {
      errors.push(`书籍 ${b.id} lastLineIndex 非法`);
    }
    if (!Number.isInteger(b.aiParsedChapters) || b.aiParsedChapters < 0 || b.aiParsedChapters > b.chapterCount) {
      errors.push(`书籍 ${b.id} aiParsedChapters 越界 (${b.aiParsedChapters}/${b.chapterCount})`);
    }
  }

  const charIds = new Set<string>();
  for (const c of characters) {
    if (!c || typeof c.id !== 'string' || !c.id.trim() || typeof c.bookId !== 'string') {
      errors.push('存在缺少 id/bookId 的角色记录');
      continue;
    }
    if (charIds.has(c.id)) errors.push(`重复的角色 id: ${c.id}`);
    charIds.add(c.id);
    if (!bookIds.has(c.bookId)) {
      errors.push(`孤儿角色 ${c.id} 引用了不存在的书籍 ${c.bookId}`);
      continue;
    }
    charsByBook.get(c.bookId)!.add(c.id);
    if (c.engine === 'mimo_clone' && c.clonedVoiceId && !voiceIds.has(c.clonedVoiceId)) {
      errors.push(`角色 ${c.name || c.id} 绑定的克隆音色 ${c.clonedVoiceId} 不存在`);
    }
  }

  const chapterIds = new Set<string>();
  for (const ch of chapters) {
    if (!ch || typeof ch.id !== 'string' || !ch.id.trim() || typeof ch.bookId !== 'string') {
      errors.push('存在缺少 id/bookId 的章节记录');
      continue;
    }
    if (chapterIds.has(ch.id)) errors.push(`重复的章节 id: ${ch.id}`);
    chapterIds.add(ch.id);
    if (!bookIds.has(ch.bookId)) {
      errors.push(`孤儿章节 ${ch.id} 引用了不存在的书籍 ${ch.bookId}`);
      continue;
    }
    if (!Array.isArray(ch.lines)) {
      errors.push(`章节 ${ch.id} 缺少 lines 数组`);
      continue;
    }
    if (!Number.isInteger(ch.index) || ch.index < 0) {
      errors.push(`章节 ${ch.id} 序号非法: ${ch.index}`);
    }
    chaptersByBook.get(ch.bookId)!.push(ch);

    const bookChars = charsByBook.get(ch.bookId)!;
    for (const line of ch.lines) {
      const sp = line?.speakerId;
      if (
        typeof sp === 'string' &&
        sp.length > 0 &&
        sp !== NARRATOR_ID &&
        sp !== UNKNOWN_SPEAKER_ID &&
        !bookChars.has(sp)
      ) {
        errors.push(`章节 ${ch.id} 存在无效说话人归属 ${sp}`);
        break;
      }
    }
  }

  // 逐书严格校验：章节数严格相等、序号唯一连续 0..N-1、AI 已解析数一致、重跑断点合法
  for (const b of books) {
    const bookChapters = chaptersByBook.get(b.id) ?? [];
    if (bookChapters.length !== b.chapterCount) {
      errors.push(
        `书籍《${b.title}》(${b.id}) 实际章节数 (${bookChapters.length}) 与声明章节数 (${b.chapterCount}) 不一致`,
      );
    }
    const indexSet = new Set<number>();
    const bookChapterIdSet = new Set<string>();
    let actualAnnotated = 0;
    for (const ch of bookChapters) {
      if (indexSet.has(ch.index)) {
        errors.push(`书籍 ${b.id} 存在重复章节序号 ${ch.index}`);
      }
      indexSet.add(ch.index);
      bookChapterIdSet.add(ch.id);
      if (ch.aiAnnotated) actualAnnotated += 1;
    }
    if (bookChapters.length === b.chapterCount) {
      for (let i = 0; i < b.chapterCount; i += 1) {
        if (!indexSet.has(i)) {
          errors.push(`书籍 ${b.id} 章节序号不连续，缺少第 ${i} 章`);
          break;
        }
      }
    }
    if (b.aiParsedChapters !== actualAnnotated) {
      errors.push(
        `书籍 ${b.id} aiParsedChapters (${b.aiParsedChapters}) 与实际已解析章节数 (${actualAnnotated}) 不一致`,
      );
    }
    if (b.pendingReparse) {
      const seenPending = new Set<string>();
      for (const cid of b.pendingReparse.remainingChapterIds) {
        if (seenPending.has(cid)) {
          errors.push(`书籍 ${b.id} 重跑断点包含重复章节 ${cid}`);
          break;
        }
        seenPending.add(cid);
        if (!bookChapterIdSet.has(cid)) {
          errors.push(`书籍 ${b.id} 重跑断点引用了不存在或跨书的章节 ${cid}`);
          break;
        }
      }
    }
  }

  for (const h of aiHistory) {
    if (!h || typeof h.bookId !== 'string' || !Array.isArray(h.messages)) {
      errors.push('存在结构非法的 aiHistory 记录');
    } else if (!bookIds.has(h.bookId)) {
      errors.push(`孤儿 aiHistory 引用了不存在的书籍 ${h.bookId}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/** 从完整 ClonedVoice 拆分为「元数据 + 去重音频分片键」 */
export function splitClonedVoiceForBackup(voice: ClonedVoice): {
  meta: BackupVoiceMeta;
  audioDigest: string;
  audioChunkKey: string;
  base64Data: string;
} {
  const audioDigest = voice.audioDigest?.trim() || digestBase64(voice.base64Data);
  const audioChunkKey = `audio-${toSafePathSegment(audioDigest)}`;
  const meta: BackupVoiceMeta = {
    id: voice.id,
    name: voice.name,
    gender: voice.gender,
    ageGroup: voice.ageGroup,
    tags: [...voice.tags],
    ...(voice.styleMode !== undefined ? { styleMode: voice.styleMode } : {}),
    defaultStyle: voice.defaultStyle,
    mimeType: voice.mimeType,
    durationSec: voice.durationSec,
    sizeBytes: voice.sizeBytes,
    ...(voice.audioDigest !== undefined ? { audioDigest: voice.audioDigest } : {}),
    audioChunkKey,
    createdAt: voice.createdAt,
  };
  return { meta, audioDigest, audioChunkKey, base64Data: voice.base64Data };
}
