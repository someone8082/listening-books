/**
 * 角色 ↔ 音色解析（纯逻辑）
 *
 * 核心原则：
 * - 声纹资产（ClonedVoice）与演出身份（CharacterProfile）解耦，同一音色可绑多个角色
 * - 未指派 / 未知角色一律归旁白，不做猜测
 * - 绑定的克隆音色被删除时按「书籍默认 → 全局默认 → 预设 → 离线」逐级回退
 */

import type {
  AppSettings,
  Book,
  CharacterProfile,
  Chapter,
  CloneSceneMode,
  ClonedVoice,
  ScriptLine,
  TtsEngine,
} from '../types/models';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../types/models';

export interface ResolvedVoice {
  engine: TtsEngine;
  bookId: string;
  clonedVoice?: ClonedVoice;
  presetVoice?: string;
  designPrompt?: string;
  sceneMode?: CloneSceneMode;
  voiceKey: string;
  styleKey: string;
}

export const NARRATOR_NAME = '旁白';

/** 旁白角色 id 按书区分，避免多本书共用同一条记录 */
export function narratorCharacterId(bookId: string): string {
  return `${bookId}:narrator`;
}

export function makeNarratorCharacter(
  bookId: string,
  options: { clonedVoiceId?: string; presetVoice?: string; colorIndex?: number } = {},
): CharacterProfile {
  const hasClone = Boolean(options.clonedVoiceId);
  return {
    id: narratorCharacterId(bookId),
    bookId,
    name: NARRATOR_NAME,
    aliases: [],
    isNarrator: true,
    colorIndex: options.colorIndex ?? 0,
    engine: hasClone ? 'mimo_clone' : 'system_tts',
    clonedVoiceId: options.clonedVoiceId,
    presetVoice: options.presetVoice,
    voiceDescription: '',
    sentenceCount: 0,
  };
}

/** 按角色名 + 引擎生成新角色（颜色在 1..5 之间循环，旁白固定 0） */
export function makeCharacterProfile(
  bookId: string,
  name: string,
  colorIndex: number,
): CharacterProfile {
  return {
    id: `${bookId}:char:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    bookId,
    name,
    aliases: [],
    isNarrator: false,
    colorIndex: ((colorIndex - 1) % 5) + 1,
    engine: 'system_tts',
    voiceDescription: '',
    sentenceCount: 0,
  };
}

/** 找到说话人对应的角色；未知 / 已删除角色统一回退到旁白 */
export function findSpeakerCharacter(
  characters: readonly CharacterProfile[],
  speakerId: string,
): CharacterProfile | null {
  const narrator = characters.find((character) => character.isNarrator) ?? null;

  if (speakerId === NARRATOR_ID || speakerId === UNKNOWN_SPEAKER_ID || !speakerId) {
    return narrator;
  }

  const matched = characters.find((character) => character.id === speakerId);
  // 角色被删除或台词残留旧 id 时，宁可归旁白也不要让这句变哑
  return matched ?? narrator;
}

export interface ResolveVoiceInput {
  line: ScriptLine;
  book: Book;
  characters: readonly CharacterProfile[];
  clonedVoices: readonly ClonedVoice[];
  settings: AppSettings;
}

function pickClonedVoice(
  preferredId: string | undefined,
  voices: readonly ClonedVoice[],
): ClonedVoice | undefined {
  if (!preferredId) return undefined;
  return voices.find((voice) => voice.id === preferredId);
}

function buildStyleKey(sceneMode: CloneSceneMode | undefined, character: CharacterProfile | null): string {
  return [sceneMode ?? 'voice-default', character?.voiceDescription ?? '', character?.id ?? 'narrator'].join('|');
}

export function resolveVoiceForLine(input: ResolveVoiceInput): ResolvedVoice {
  const { line, book, characters, clonedVoices, settings } = input;
  const narrator =
    characters.find((character) => character.isNarrator) ?? null;

  // 单音色通读：全书统一使用书籍默认 / 全局默认克隆音色
  if (book.castMode === 'single') {
    const preferred =
      pickClonedVoice(book.defaultClonedVoiceId, clonedVoices) ??
      pickClonedVoice(settings.globalDefaultClonedVoiceId, clonedVoices);

    if (preferred) {
      return {
        engine: 'mimo_clone',
        bookId: book.id,
        clonedVoice: preferred,
        voiceKey: preferred.id,
        styleKey: buildStyleKey(undefined, narrator),
      };
    }

    return {
      engine: 'system_tts',
      bookId: book.id,
      voiceKey: 'system',
      styleKey: 'single-fallback',
    };
  }

  const character = findSpeakerCharacter(characters, line.speakerId);
  const sceneMode = character?.sceneMode;

  // 未绑定任何角色（角色表为空）时走旁白设置，再回退系统音色
  if (!character) {
    const fallback = pickClonedVoice(
      book.defaultClonedVoiceId ?? settings.globalDefaultClonedVoiceId,
      clonedVoices,
    );
    return fallback
      ? {
          engine: 'mimo_clone',
          bookId: book.id,
          clonedVoice: fallback,
          voiceKey: fallback.id,
          styleKey: `fallback|${line.styleTag ?? ''}`,
        }
      : { engine: 'system_tts', bookId: book.id, voiceKey: 'system', styleKey: 'fallback' };
  }

  const styleKey = `${buildStyleKey(sceneMode, character)}|${line.styleTag ?? ''}`;

  if (character.engine === 'mimo_design') {
    const designPrompt = character.voiceDescription.trim() || character.name;
    return {
      engine: 'mimo_design',
      bookId: book.id,
      designPrompt,
      sceneMode,
      voiceKey: `design:${designPrompt}`,
      styleKey,
    };
  }

  if (character.engine === 'mimo_preset') {
    const preset = character.presetVoice?.trim() || settings.mimo.defaultPresetVoice;
    return {
      engine: 'mimo_preset',
      bookId: book.id,
      presetVoice: preset,
      sceneMode,
      voiceKey: `preset:${preset}`,
      styleKey,
    };
  }

  if (character.engine === 'mimo_clone') {
    const cloned =
      pickClonedVoice(character.clonedVoiceId, clonedVoices) ??
      pickClonedVoice(book.defaultClonedVoiceId, clonedVoices) ??
      pickClonedVoice(settings.globalDefaultClonedVoiceId, clonedVoices);

    if (cloned) {
      return {
        engine: 'mimo_clone',
        bookId: book.id,
        clonedVoice: cloned,
        sceneMode,
        voiceKey: cloned.id,
        styleKey,
      };
    }
    // 克隆音色被删除：再退到预置音色，最后系统离线
    return {
      engine: 'mimo_preset',
      bookId: book.id,
      presetVoice: settings.mimo.defaultPresetVoice,
      sceneMode,
      voiceKey: `preset:${settings.mimo.defaultPresetVoice}`,
      styleKey,
    };
  }

  return { engine: 'system_tts', bookId: book.id, voiceKey: 'system', styleKey };
}

/** 统计每个角色在给定章节集合中的台词句数（旁白按 isNarrator 归并） */
export function computeSentenceCounts(
  chapters: readonly Chapter[],
  characters: readonly CharacterProfile[],
): Map<string, number> {
  const narrator = characters.find((character) => character.isNarrator);
  const counts = new Map<string, number>();

  for (const chapter of chapters) {
    for (const line of chapter.lines) {
      const knownSpeaker = characters.some((character) => character.id === line.speakerId);
      const isNarratorLine =
        line.speakerId === NARRATOR_ID ||
        line.speakerId === UNKNOWN_SPEAKER_ID ||
        !knownSpeaker;
      const speakerId = isNarratorLine ? (narrator?.id ?? NARRATOR_ID) : line.speakerId;
      counts.set(speakerId, (counts.get(speakerId) ?? 0) + 1);
    }
  }
  return counts;
}

/** 合并角色：把 sourceIds 的台词统一改到 targetId，并清空别名以外的统计 */
export function remapSpeakerId(speakerId: string, targetId: string, sourceIds: ReadonlySet<string>): string {
  if (speakerId === targetId) return speakerId;
  if (sourceIds.has(speakerId)) return targetId;
  return speakerId;
}

/** 角色色标（0 = 旁白鼠尾草绿，1..5 = 角色莫兰迪色） */
export function speakerColorVar(colorIndex: number): string {
  return `var(--speaker-${Math.min(6, Math.max(0, colorIndex))})`;
}
