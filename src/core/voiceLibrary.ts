/**
 * V2.0 M3 全局独立音色管理库（VoiceAsset）与 V1.0 历史投影
 *
 * 关键约束：
 * - 纯展示字段（name/notes/tags/favorite/gender/ageGroup）绝不进入音频缓存键
 * - 既有角色的旧字段（engine/clonedVoiceId/presetVoice/voiceDescription）保持原样，
 *   仅补充确定性 voiceId 指针；绝不重新随机分配已有角色声音
 */

import type {
  AppSettings,
  Book,
  CharacterProfile,
  ClonedVoice,
  VoiceAsset,
  VoiceCategory,
} from '../types/models';
import { MIMO_PRESET_VOICES } from './mimoTts';
import { openDb } from '../storage/db';
import { hashKey } from './audioCache';

export const SYSTEM_DEFAULT_VOICE_ID = 'voice:system:default';
export const MIMO_DEFAULT_PROVIDER_ID = 'provider-mimo-default';
export const CUSTOM_TTS_PROVIDER_ID = 'provider-custom-tts-default';

/** 32 位 FNV-1a（8 位十六进制）：确定性文案哈希，用于 design 音色 ID */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function voiceIdForMimoPreset(presetId: string): string {
  return `voice:mimo:preset:${presetId}`;
}

export function voiceIdForMimoClone(clonedVoiceId: string): string {
  return `voice:mimo:clone:${clonedVoiceId}`;
}

export function voiceIdForMimoDesign(prompt: string): string {
  return `voice:mimo:design:${fnv1aHex(prompt)}`;
}

export function voiceIdForCustomTts(voiceName: string): string {
  return `voice:custom:${CUSTOM_TTS_PROVIDER_ID}:${voiceName}`;
}

/**
 * 单个角色的确定性 voiceId（与 V1.0 解析出的引擎/音色完全一致，不含随机性）。
 * 注意 mimo_design 的历史事实：读取 character.voiceDescription.trim() || character.name（不是 designPrompt）
 */
export function voiceIdForCharacter(character: CharacterProfile, settings: AppSettings): string | undefined {
  switch (character.engine) {
    case 'mimo_clone':
      return character.clonedVoiceId
        ? voiceIdForMimoClone(character.clonedVoiceId)
        : undefined;
    case 'mimo_design': {
      const prompt = character.voiceDescription.trim() || character.name;
      return voiceIdForMimoDesign(prompt);
    }
    case 'mimo_preset':
      return voiceIdForMimoPreset(
        character.presetVoice?.trim() || settings.mimo.defaultPresetVoice,
      );
    case 'custom_tts':
      return settings.customTts.voice.trim()
        ? voiceIdForCustomTts(settings.customTts.voice.trim())
        : undefined;
    case 'system_tts':
      return SYSTEM_DEFAULT_VOICE_ID;
    default:
      return undefined;
  }
}

export interface BuildVoiceLibraryInput {
  clonedVoices: readonly ClonedVoice[];
  characters: readonly CharacterProfile[];
  settings: AppSettings;
  now?: number;
}

const PRESET_GENDER: Record<string, VoiceAsset['gender']> = {
  female: 'female',
  male: 'male',
  neutral: 'neutral',
};

/** 把 V1.0 的克隆音色 / MiMo 预置 / voiceDescription / Custom TTS / 系统音色投影进 voices 表 */
export function buildVoiceLibraryProjection(input: BuildVoiceLibraryInput): VoiceAsset[] {
  const now = input.now ?? Date.now();
  const voices: VoiceAsset[] = [];

  for (const preset of MIMO_PRESET_VOICES) {
    voices.push({
      id: voiceIdForMimoPreset(preset.id),
      name: preset.label,
      notes: preset.desc,
      tags: [preset.lang === 'en' ? '英文' : preset.lang === 'zh' ? '中文' : '自适应'],
      favorite: false,
      gender: PRESET_GENDER[preset.gender ?? 'neutral'] ?? 'neutral',
      ageGroup: 'youth',
      category: 'cloud_preset',
      providerId: MIMO_DEFAULT_PROVIDER_ID,
      modelId: 'mimo-preset',
      externalVoiceId: preset.id,
      defaultStyle: '',
      version: 1,
      legacyV1: { engine: 'mimo_preset', presetVoice: preset.id },
      createdAt: now,
      updatedAt: now,
    });
  }

  for (const cloned of input.clonedVoices) {
    voices.push({
      id: voiceIdForMimoClone(cloned.id),
      name: cloned.name,
      notes: '',
      tags: [...cloned.tags],
      favorite: false,
      gender: cloned.gender,
      ageGroup: cloned.ageGroup,
      category: 'cloud_clone',
      providerId: MIMO_DEFAULT_PROVIDER_ID,
      modelId: 'mimo-clone',
      refClonedVoiceId: cloned.id,
      defaultSceneMode: cloned.styleMode,
      defaultStyle: cloned.defaultStyle,
      version: 1,
      legacyV1: { engine: 'mimo_clone', clonedVoiceId: cloned.id },
      createdAt: cloned.createdAt || now,
      updatedAt: now,
    });
  }

  const seenDesign = new Set<string>();
  for (const character of input.characters) {
    if (character.engine !== 'mimo_design') continue;
    const prompt = character.voiceDescription.trim() || character.name;
    const id = voiceIdForMimoDesign(prompt);
    if (seenDesign.has(id)) continue;
    seenDesign.add(id);
    voices.push({
      id,
      name: `设计音色 · ${character.name}`,
      notes: prompt,
      tags: ['设计'],
      favorite: false,
      gender: character.gender ?? 'neutral',
      ageGroup: character.ageGroup ?? 'youth',
      category: 'cloud_design',
      providerId: MIMO_DEFAULT_PROVIDER_ID,
      modelId: 'mimo-design',
      designSpec: { prompt },
      version: 1,
      legacyV1: { engine: 'mimo_design', designPromptSource: 'voiceDescription' },
      createdAt: now,
      updatedAt: now,
    });
  }

  if (input.settings.customTts.voice.trim()) {
    const name = input.settings.customTts.voice.trim();
    voices.push({
      id: voiceIdForCustomTts(name),
      name: `自定义 TTS · ${name}`,
      notes: '来自自定义 OpenAI 兼容 TTS 配置',
      tags: ['自定义'],
      favorite: false,
      gender: 'neutral',
      ageGroup: 'youth',
      category: 'custom_tts',
      providerId: CUSTOM_TTS_PROVIDER_ID,
      externalVoiceId: name,
      defaultStyle: '',
      version: 1,
      legacyV1: { engine: 'custom_tts', presetVoice: name },
      createdAt: now,
      updatedAt: now,
    });
  }

  voices.push({
    id: SYSTEM_DEFAULT_VOICE_ID,
    name: '系统离线语音',
    notes: '浏览器 / Android 系统 TTS，无网络请求',
    tags: ['系统'],
    favorite: false,
    gender: 'neutral',
    ageGroup: 'youth',
    category: 'system_tts',
    providerId: 'system',
    version: 1,
    legacyV1: { engine: 'system_tts' },
    createdAt: now,
    updatedAt: now,
  });

  return voices;
}

/** 为已有角色回填确定性的 voiceId 指针（绝不改 engine / clonedVoiceId / voiceDescription） */
export function withVoiceIdPointer(
  characters: readonly CharacterProfile[],
  settings: AppSettings,
): CharacterProfile[] {
  return characters.map((character) => ({
    ...character,
    voiceId: character.voiceId ?? voiceIdForCharacter(character, settings),
  }));
}

// ---------------------------------------------------------------------------
// 跨书引用审计
// ---------------------------------------------------------------------------

export interface VoiceUsageEntry {
  bookId: string;
  bookTitle: string;
  characterId: string;
  characterName: string;
}

export interface VoiceUsageSummary {
  bookCount: number;
  characterCount: number;
  isGlobalDefault: boolean;
  defaultForBooks: string[];
  usages: VoiceUsageEntry[];
}

export function getVoiceUsageSummary(
  voiceId: string,
  books: readonly Book[],
  characters: readonly CharacterProfile[],
  settings?: AppSettings,
): VoiceUsageSummary {
  const bookById = new Map(books.map((book) => [book.id, book]));
  const usages: VoiceUsageEntry[] = [];
  for (const character of characters) {
    if (character.voiceId !== voiceId) continue;
    const book = bookById.get(character.bookId);
    usages.push({
      bookId: character.bookId,
      bookTitle: book?.title ?? character.bookId,
      characterId: character.id,
      characterName: character.name,
    });
  }
  const defaultForBooks = books.filter((book) => book.defaultVoiceId === voiceId).map((book) => book.id);
  return {
    bookCount: new Set(usages.map((u) => u.bookId)).size,
    characterCount: usages.length,
    isGlobalDefault: settings
      ? Boolean(
          settings.globalDefaultClonedVoiceId &&
            (voiceId === `voice:mimo:clone:${settings.globalDefaultClonedVoiceId}` ||
              voiceId === voiceIdForMimoPreset(settings.globalDefaultPresetVoice ?? '')),
        )
      : false,
    defaultForBooks,
    usages,
  };
}

export type VoiceDeleteStrategy = 'replace' | 'fallback' | 'cancel';

export interface VoiceDeletePlan {
  allowed: boolean;
  strategy: VoiceDeleteStrategy;
  summary: VoiceUsageSummary;
  message: string;
}

/**
 * 删除前安全决策：有引用时必须选择「替代音色原子批量替换」或「回退系统音色」或「取消」；
 * 禁止直接删除留下孤儿 clonedVoiceId（V1.0 backupValidation 报错根源）。
 */
export function planVoiceDeletion(
  voiceId: string,
  summary: VoiceUsageSummary,
  strategy: VoiceDeleteStrategy,
  replacementVoiceId?: string,
): VoiceDeletePlan {
  if (summary.characterCount === 0 && summary.defaultForBooks.length === 0 && !summary.isGlobalDefault) {
    return { allowed: true, strategy: 'fallback', summary, message: '无引用，可直接删除' };
  }
  if (strategy === 'cancel') {
    return { allowed: false, strategy, summary, message: '已取消删除' };
  }
  if (strategy === 'replace') {
    if (!replacementVoiceId || replacementVoiceId === voiceId) {
      return { allowed: false, strategy, summary, message: '请选择一个不同的替代音色' };
    }
    return { allowed: true, strategy, summary, message: `将把 ${summary.characterCount} 个角色原子替换为替代音色` };
  }
  return { allowed: true, strategy: 'fallback', summary, message: '将把受影响角色回退至系统离线音色' };
}

/**
 * 原子批量替换：单一 IndexedDB 事务（characters + books + voices）更新所有受影响绑定并删除原音色。
 * replacementVoiceId 为 null 表示回退「系统离线音色」。
 */
export async function replaceVoiceReferencesAndDelete(
  voiceId: string,
  replacementVoiceId: string | null,
): Promise<{ characters: number; books: number }> {
  const target = replacementVoiceId ?? SYSTEM_DEFAULT_VOICE_ID;
  const db = await openDb();
  const tx = db.transaction(['characters', 'books', 'voices'], 'readwrite');
  const charStore = tx.objectStore('characters');
  const bookStore = tx.objectStore('books');
  const voiceStore = tx.objectStore('voices');

  const chars = (await new Promise<CharacterProfile[]>((resolve, reject) => {
    const request = charStore.getAll();
    request.onsuccess = () => resolve(request.result as CharacterProfile[]);
    request.onerror = () => reject(request.error ?? new Error('读取角色失败'));
  })) as CharacterProfile[];
  let changedCharacters = 0;
  for (const character of chars) {
    if (character.voiceId === voiceId) {
      charStore.put({ ...character, voiceId: target });
      changedCharacters += 1;
    }
  }

  const books = (await new Promise<Book[]>((resolve, reject) => {
    const request = bookStore.getAll();
    request.onsuccess = () => resolve(request.result as Book[]);
    request.onerror = () => reject(request.error ?? new Error('读取书籍失败'));
  })) as Book[];
  let changedBooks = 0;
  for (const book of books) {
    if (book.defaultVoiceId === voiceId) {
      bookStore.put({ ...book, defaultVoiceId: target });
      changedBooks += 1;
    }
  }
  voiceStore.delete(voiceId);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('替换音色事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('替换音色事务被中止'));
  });
  return { characters: changedCharacters, books: changedBooks };
}

export const VOICE_CATEGORY_LABEL: Record<VoiceCategory, string> = {
  cloud_preset: '预置',
  cloud_clone: '克隆',
  cloud_design: '设计',
  local_preset: '本地预置',
  local_clone: '本地克隆',
  local_design: '本地设计',
  system_tts: '系统',
  custom_tts: '自定义',
  lan_tts: '局域网',
};


/** M3 统一试听机制：内置短试听句 + 独立试听缓存键（同参数复用，零重复请求） */
export const VOICE_PREVIEW_DEFAULT_TEXT = '窗外的雨渐渐停了，远处的灯火映在青石板上。';

export function buildVoicePreviewCacheKey(voiceId: string, text: string, paramsVersion = 1): string {
  return hashKey(`voice-preview|${voiceId}|${paramsVersion}|${text.trim()}`);
}
