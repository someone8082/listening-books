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
import { isCustomTtsReady } from './customTts';

export interface ResolvedVoice {
  engine: TtsEngine;
  bookId: string;
  clonedVoice?: ClonedVoice;
  presetVoice?: string;
  designPrompt?: string;
  /** 角色声音设定（透传 MiMo user role） */
  roleStyle?: string;
  /** 单句指导语（剧本层给的单句语气） */
  directingHint?: string;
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
  const hasPreset = !hasClone && Boolean(options.presetVoice?.trim());
  return {
    id: narratorCharacterId(bookId),
    bookId,
    name: NARRATOR_NAME,
    aliases: [],
    isNarrator: true,
    colorIndex: options.colorIndex ?? 0,
    engine: hasClone ? 'mimo_clone' : hasPreset ? 'mimo_preset' : 'system_tts',
    clonedVoiceId: options.clonedVoiceId,
    presetVoice: options.presetVoice?.trim() || undefined,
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

/**
 * 缓存键里的「风格」维度。
 *
 * 必须把**所有会改变音频字节**的因素都放进来，否则用户改设置后会命中旧缓存：
 * 实际生效的场景（角色覆盖 > 音色默认）、音色默认文案、角色声音设定、
 * 单句语气标签、单句指导语、全局兜底风格、输出格式（MP3 ↔ WAV）。
 */
function buildStyleKey(input: {
  engine: TtsEngine;
  sceneMode?: CloneSceneMode;
  character: CharacterProfile | null;
  voice?: ClonedVoice;
  settings: AppSettings;
  line: ScriptLine;
}): string {
  const { engine, sceneMode, character, voice, settings, line } = input;
  const parts = [
    sceneMode ?? voice?.styleMode ?? 'inherit',
    voice?.defaultStyle ?? '',
    character?.voiceDescription ?? '',
    character?.id ?? 'narrator',
    line.styleTag ?? '',
    line.directingHint ?? '',
    settings.mimo.globalStyle ?? '',
    settings.mimo.outputFormat ?? '',
  ];
  // 句内音频标签会改变音频字节，必须进缓存键；
  // 但只在非空时追加，否则无标签台词的既有缓存会全部失效。
  const inlineTag = line.inlineTag?.trim();
  if (inlineTag) parts.push(inlineTag);
  // 换模型 / 换端点会改变音频字节；默认配置不追加，保证既有缓存继续命中
  const modelVariant = modelVariantKey(engine, settings);
  if (modelVariant) parts.push(modelVariant);
  if (line.audioVersion && line.audioVersion > 0) {
    parts.push(`line-version:${line.id}:${line.audioVersion}`);
  }
  return parts.join('|');
}

/** 各引擎的出厂模型名（与 DEFAULT_SETTINGS 保持一致） */
const DEFAULT_ENGINE_MODELS: Partial<Record<TtsEngine, string>> = {
  mimo_clone: 'mimo-v2.5-tts-voiceclone',
  mimo_design: 'mimo-v2.5-tts-voicedesign',
  mimo_preset: 'mimo-v2.5-tts',
};

const DEFAULT_MIMO_ENDPOINT = 'https://api.xiaomimimo.com/v1';

/** 归一化端点：去掉尾部斜杠、主机小写，其余（含路径）保留 */
function normalizeEndpoint(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

/** 非默认模型或端点时返回缓存键片段；默认配置返回空串 */
function modelVariantKey(engine: TtsEngine, settings: AppSettings): string {
  const defaults = DEFAULT_ENGINE_MODELS[engine];
  if (!defaults) return '';
  const model =
    engine === 'mimo_clone'
      ? settings.mimo.cloneModel
      : engine === 'mimo_design'
        ? settings.mimo.designModel
        : settings.mimo.presetModel;
  const parts: string[] = [];
  const trimmedModel = model.trim();
  if (trimmedModel && trimmedModel !== defaults) parts.push(`model=${trimmedModel}`);
  const endpoint = normalizeEndpoint(settings.mimo.baseUrl);
  if (endpoint && endpoint !== DEFAULT_MIMO_ENDPOINT) parts.push(`endpoint=${endpoint}`);
  return parts.join(',');
}

/**
 * 参考音频指纹：替换录音后缓存键必须变化，否则会命中旧音色的音频。
 * 新数据用完整内容摘要；旧数据没有摘要时保留原弱指纹，避免升级即全量失效。
 */
function voiceFingerprint(voice: ClonedVoice): string {
  if (voice.audioDigest) return `${voice.id}:${voice.audioDigest}`;
  return `${voice.id}:${voice.sizeBytes}:${voice.base64Data.slice(0, 24)}`;
}

function systemVoice(bookId: string, styleKey: string): ResolvedVoice {
  return { engine: 'system_tts', bookId, voiceKey: 'system', styleKey };
}

export function resolveVoiceForLine(input: ResolveVoiceInput): ResolvedVoice {
  const { line, book, characters, clonedVoices, settings } = input;
  const narrator = characters.find((character) => character.isNarrator) ?? null;
  const mimoReady = Boolean(settings.mimo.apiKey.trim());
  const singleVoice = book.castMode === 'single' || settings.playback.forceSingleVoice;
  const directingHint = line.directingHint;

  // 单音色通读（书籍开关 或 设置页全局开关）：优先默认克隆音色，其次全局/旁白绑定的 MiMo 预置音色
  if (singleVoice) {
    const preferred = mimoReady
      ? (pickClonedVoice(book.defaultClonedVoiceId, clonedVoices) ??
        pickClonedVoice(settings.globalDefaultClonedVoiceId, clonedVoices) ??
        pickClonedVoice(narrator?.clonedVoiceId, clonedVoices))
      : undefined;

    if (preferred) {
      return {
        engine: 'mimo_clone',
        bookId: book.id,
        clonedVoice: preferred,
        roleStyle: narrator?.voiceDescription.trim() || undefined,
        directingHint,
        voiceKey: voiceFingerprint(preferred),
        styleKey: buildStyleKey({ engine: 'mimo_clone', character: narrator, voice: preferred, settings, line }),
      };
    }

    const preferredPreset = mimoReady
      ? (settings.globalDefaultPresetVoice?.trim() ||
        (narrator?.engine === 'mimo_preset' ? narrator.presetVoice?.trim() : undefined))
      : undefined;

    if (preferredPreset) {
      return {
        engine: 'mimo_preset',
        bookId: book.id,
        presetVoice: preferredPreset,
        sceneMode: narrator?.sceneMode,
        roleStyle: narrator?.voiceDescription.trim() || undefined,
        directingHint,
        voiceKey: `preset:${preferredPreset}`,
        styleKey: buildStyleKey({
          engine: 'mimo_preset',
          sceneMode: narrator?.sceneMode,
          character: narrator,
          settings,
          line,
        }),
      };
    }

    return systemVoice(book.id, 'single-fallback');
  }

  const character = findSpeakerCharacter(characters, line.speakerId);
  const sceneMode = character?.sceneMode;
  const roleStyle = character?.voiceDescription?.trim() || undefined;

  // 未绑定任何角色（角色表为空）时走旁白设置，再回退预置或系统音色
  if (!character) {
    const fallback = mimoReady
      ? (pickClonedVoice(book.defaultClonedVoiceId, clonedVoices) ??
        pickClonedVoice(settings.globalDefaultClonedVoiceId, clonedVoices))
      : undefined;
    if (fallback) {
      return {
        engine: 'mimo_clone',
        bookId: book.id,
        clonedVoice: fallback,
        directingHint,
        voiceKey: voiceFingerprint(fallback),
        styleKey: buildStyleKey({ engine: 'mimo_clone', character: null, voice: fallback, settings, line }),
      };
    }
    const fallbackPreset = mimoReady ? settings.globalDefaultPresetVoice?.trim() : undefined;
    if (fallbackPreset) {
      return {
        engine: 'mimo_preset',
        bookId: book.id,
        presetVoice: fallbackPreset,
        directingHint,
        voiceKey: `preset:${fallbackPreset}`,
        styleKey: buildStyleKey({ engine: 'mimo_preset', character: null, settings, line }),
      };
    }
    return systemVoice(book.id, 'fallback');
  }

  // 自定义 OpenAI 兼容 TTS（独立凭据与缓存键，不依赖 MiMo Key）
  if (character.engine === 'custom_tts') {
    if (!isCustomTtsReady(settings.customTts)) {
      return systemVoice(book.id, 'custom-tts-not-ready');
    }
    const voice = settings.customTts.voice.trim();
    const model = settings.customTts.model.trim();
    const endpoint = normalizeEndpoint(settings.customTts.baseUrl);
    return {
      engine: 'custom_tts',
      bookId: book.id,
      presetVoice: voice,
      roleStyle,
      directingHint,
      voiceKey: `custom:${voice}`,
      styleKey: [
        'custom_tts',
        endpoint,
        model,
        voice,
        line.styleTag ?? '',
        line.inlineTag ?? '',
        line.directingHint ?? '',
        line.audioVersion ? `v=${line.audioVersion}` : '',
      ]
        .filter(Boolean)
        .join('|'),
    };
  }

  // 没填 Key 时所有 MiMo 引擎都回退离线音色，而不是播放时报错暂停
  if (!mimoReady) return systemVoice(book.id, 'no-key');

  // 多人模式下未明确绑定在线音色的旁白，按本书默认 → 全局默认 → 预置 → 系统语音回退。
  // `UNKNOWN_SPEAKER_ID` 也会映射到旁白，因此未知说话人沿用同一条兜底规则。
  if (character.isNarrator && character.engine === 'system_tts' && !character.manualVoice) {
    const fallbackClone =
      pickClonedVoice(book.defaultClonedVoiceId, clonedVoices) ??
      pickClonedVoice(settings.globalDefaultClonedVoiceId, clonedVoices);
    if (fallbackClone) {
      return {
        engine: 'mimo_clone',
        bookId: book.id,
        clonedVoice: fallbackClone,
        roleStyle,
        directingHint,
        voiceKey: voiceFingerprint(fallbackClone),
        styleKey: buildStyleKey({ engine: 'mimo_clone', character, voice: fallbackClone, settings, line }),
      };
    }
    const fallbackPreset = settings.globalDefaultPresetVoice?.trim();
    if (fallbackPreset) {
      return {
        engine: 'mimo_preset',
        bookId: book.id,
        presetVoice: fallbackPreset,
        roleStyle,
        directingHint,
        voiceKey: `preset:${fallbackPreset}`,
        styleKey: buildStyleKey({ engine: 'mimo_preset', character, settings, line }),
      };
    }
    return systemVoice(book.id, 'narrator-fallback');
  }

  if (character.engine === 'mimo_design') {
    const designPrompt = character.voiceDescription.trim() || character.name;
    return {
      engine: 'mimo_design',
      bookId: book.id,
      designPrompt,
      sceneMode,
      roleStyle,
      directingHint,
      voiceKey: `design:${designPrompt}`,
      styleKey: buildStyleKey({ engine: 'mimo_design', sceneMode, character, settings, line }),
    };
  }

  if (character.engine === 'mimo_preset') {
    const preset = character.presetVoice?.trim() || settings.mimo.defaultPresetVoice;
    return {
      engine: 'mimo_preset',
      bookId: book.id,
      presetVoice: preset,
      sceneMode,
      roleStyle,
      directingHint,
      voiceKey: `preset:${preset}`,
      styleKey: buildStyleKey({ engine: 'mimo_preset', sceneMode, character, settings, line }),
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
        roleStyle,
        directingHint,
        voiceKey: voiceFingerprint(cloned),
        styleKey: buildStyleKey({ engine: 'mimo_clone', sceneMode, character, voice: cloned, settings, line }),
      };
    }
    // 克隆音色被删除：再退到预置音色，最后系统离线
    return {
      engine: 'mimo_preset',
      bookId: book.id,
      presetVoice: settings.mimo.defaultPresetVoice,
      sceneMode,
      roleStyle,
      directingHint,
      voiceKey: `preset:${settings.mimo.defaultPresetVoice}`,
      styleKey: buildStyleKey({ engine: 'mimo_preset', sceneMode, character, settings, line }),
    };
  }

  return systemVoice(book.id, 'character-offline');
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
