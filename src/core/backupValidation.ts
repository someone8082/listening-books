/**
 * 自动备份数据结构校验、SHA-256 摘要计算、分片键归一化与完整快照比对。
 *
 * 约束：
 * - 纯 TypeScript 实现，不依赖 Preact 或 DOM；
 * - 严格校验业务对象结构与关系一致性（章节归属书籍、角色归属书籍、克隆音色音频完整、不含任何 API Key）；
 * - 确定性排序后计算 contentDigest，确保同内容两次恢复/导出摘要完全一致。
 */

import type { AiHistoryRecord, BackupDbSnapshot } from '../storage/db';
import type { Book, Chapter, CharacterProfile, ClonedVoice } from '../types/models';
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

/** 递归按键名排序序列化，确保同内容快照得到确定性 SHA-256 摘要 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** 对完整受保护快照计算确定性 SHA-256 内容摘要 */
export async function computeSnapshotContentDigest(snapshot: BackupDbSnapshot): Promise<string> {
  const canonical = {
    books: [...snapshot.books].sort((a, b) => a.id.localeCompare(b.id)),
    chapters: [...snapshot.chapters].sort((a, b) => a.id.localeCompare(b.id)),
    characters: [...snapshot.characters].sort((a, b) => a.id.localeCompare(b.id)),
    clonedVoices: [...snapshot.clonedVoices].sort((a, b) => a.id.localeCompare(b.id)),
    aiHistory: [...snapshot.aiHistory].sort((a, b) => a.bookId.localeCompare(b.bookId)),
  };
  return sha256Hex(stableStringify(canonical));
}

export interface SnapshotValidationResult {
  valid: boolean;
  errors: string[];
}

const MAX_BOOKS = 2000;
const MAX_CHAPTERS = 100_000;
const MAX_VOICES = 500;

/**
 * 严格校验完整恢复快照的结构、类型、边界与关系一致性。
 * 必须在触碰 IndexedDB 之前调用，任一错误均中止恢复。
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

  const bookIds = new Set<string>();
  const chaptersByBook = new Map<string, number>();

  for (const b of books) {
    if (!b || typeof b.id !== 'string' || !b.id.trim()) {
      errors.push('存在缺少合法 id 的书籍记录');
      continue;
    }
    if (bookIds.has(b.id)) errors.push(`重复的书籍 id: ${b.id}`);
    bookIds.add(b.id);
    if (typeof b.title !== 'string') errors.push(`书籍 ${b.id} 缺少标题`);
    if (typeof b.chapterCount !== 'number' || b.chapterCount < 0) {
      errors.push(`书籍 ${b.id} chapterCount 非法`);
    }
    if (typeof b.lastChapterIndex !== 'number' || b.lastChapterIndex < 0) {
      errors.push(`书籍 ${b.id} lastChapterIndex 非法`);
    }
    if (typeof b.lastLineIndex !== 'number' || b.lastLineIndex < 0) {
      errors.push(`书籍 ${b.id} lastLineIndex 非法`);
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
    }
    if (!Array.isArray(ch.lines)) {
      errors.push(`章节 ${ch.id} 缺少 lines 数组`);
    }
    chaptersByBook.set(ch.bookId, (chaptersByBook.get(ch.bookId) ?? 0) + 1);
  }

  for (const b of books) {
    if (b.chapterCount > 0 && (chaptersByBook.get(b.id) ?? 0) === 0) {
      errors.push(`书籍 ${b.id} 声明 ${b.chapterCount} 章但快照内章节数为 0`);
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
    }
  }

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

  for (const h of aiHistory) {
    if (!h || typeof h.bookId !== 'string' || !Array.isArray(h.messages)) {
      errors.push('存在结构非法的 aiHistory 记录');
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
