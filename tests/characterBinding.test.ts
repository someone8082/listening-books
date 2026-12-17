import { describe, expect, it } from 'vitest';
import {
  computeSentenceCounts,
  findSpeakerCharacter,
  makeCharacterProfile,
  makeNarratorCharacter,
  remapSpeakerId,
  resolveVoiceForLine,
} from '../src/core/characterBinding';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type {
  AppSettings,
  Book,
  CharacterProfile,
  Chapter,
  ClonedVoice,
  ScriptLine,
} from '../src/types/models';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../src/types/models';

function makeVoice(id: string, name = id): ClonedVoice {
  return {
    id,
    name,
    gender: 'female',
    ageGroup: 'youth',
    tags: [],
    defaultStyle: '',
    mimeType: 'audio/wav',
    base64Data: 'UklGRg==',
    durationSec: 12,
    sizeBytes: 1000,
    createdAt: 1,
  };
}

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    id: 'book-1',
    title: '灯下长街',
    importedAt: 1,
    chapterCount: 2,
    totalChars: 100,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
    ...overrides,
  };
}

function makeLine(speakerId: string, text = '夜色渐深。', styleTag?: string): ScriptLine {
  return { id: 'l1', index: 0, text, isDialogue: speakerId !== NARRATOR_ID, speakerId, styleTag };
}

function makeSettings(overrides: Partial<AppSettings['mimo']> = {}, globalDefault?: string): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    globalDefaultClonedVoiceId: globalDefault,
    mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-test', ...overrides },
  };
}

function makeCharacter(overrides: Partial<CharacterProfile>): CharacterProfile {
  return {
    id: 'book-1:char:1',
    bookId: 'book-1',
    name: '阿棠',
    aliases: [],
    isNarrator: false,
    colorIndex: 1,
    engine: 'system_tts',
    voiceDescription: '',
    sentenceCount: 0,
    ...overrides,
  };
}

describe('角色基础构造', () => {
  it('旁白角色按书生成唯一 id，默认挂全局克隆音色', () => {
    const narrator = makeNarratorCharacter('book-1', { clonedVoiceId: 'v1' });
    expect(narrator.id).toBe('book-1:narrator');
    expect(narrator.isNarrator).toBe(true);
    expect(narrator.engine).toBe('mimo_clone');
    expect(narrator.clonedVoiceId).toBe('v1');
  });

  it('旁白角色支持直接绑定具体 MiMo 预置音色 Voice ID', () => {
    const narrator = makeNarratorCharacter('book-1', { presetVoice: '白桦' });
    expect(narrator.engine).toBe('mimo_preset');
    expect(narrator.presetVoice).toBe('白桦');
  });

  it('新角色颜色在 1..5 循环，不占用旁白 0', () => {
    const colors = [1, 2, 3, 4, 5, 6].map((index) => makeCharacterProfile('b', `角色${index}`, index).colorIndex);
    expect(colors).toEqual([1, 2, 3, 4, 5, 1]);
  });
});

describe('findSpeakerCharacter', () => {
  const narrator = makeNarratorCharacter('book-1');
  const hero = makeCharacter({ id: 'c1', name: '阿棠' });

  it('narrator / unknown / 已删除角色都回退旁白', () => {
    const list = [narrator, hero];
    expect(findSpeakerCharacter(list, NARRATOR_ID)?.id).toBe(narrator.id);
    expect(findSpeakerCharacter(list, UNKNOWN_SPEAKER_ID)?.id).toBe(narrator.id);
    expect(findSpeakerCharacter(list, 'deleted-char')?.id).toBe(narrator.id);
  });

  it('已绑定角色精确命中', () => {
    expect(findSpeakerCharacter([narrator, hero], 'c1')?.name).toBe('阿棠');
  });
});

describe('resolveVoiceForLine', () => {
  const voices = [makeVoice('v1', '长街旁白'), makeVoice('v2', '阿棠')];
  const narrator = makeNarratorCharacter('book-1', { clonedVoiceId: 'v1' });

  it('单音色通读：全书统一用书籍默认音色', () => {
    const book = makeBook({ castMode: 'single', defaultClonedVoiceId: 'v2' });
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book,
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v1' })],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    expect(resolved.engine).toBe('mimo_clone');
    expect(resolved.voiceKey).toContain('v2');
  });

  it('多人模式中未单独绑定音色的旁白优先使用本书默认克隆音色', () => {
    const unboundNarrator = makeNarratorCharacter('book-1');
    const resolved = resolveVoiceForLine({
      line: makeLine(unboundNarrator.id),
      book: makeBook({ castMode: 'multi', defaultClonedVoiceId: 'v2' }),
      characters: [unboundNarrator],
      clonedVoices: voices,
      settings: makeSettings({}, 'v1'),
    });
    expect(resolved.engine).toBe('mimo_clone');
    expect(resolved.voiceKey).toContain('v2');
  });

  it('多人模式本书默认音色无效时，旁白回退有效全局克隆音色', () => {
    const unboundNarrator = makeNarratorCharacter('book-1');
    const resolved = resolveVoiceForLine({
      line: makeLine(UNKNOWN_SPEAKER_ID),
      book: makeBook({ castMode: 'multi', defaultClonedVoiceId: 'deleted' }),
      characters: [unboundNarrator],
      clonedVoices: voices,
      settings: makeSettings({}, 'v1'),
    });
    expect(resolved.engine).toBe('mimo_clone');
    expect(resolved.voiceKey).toContain('v1');
  });

  it('多人模式中用户明确把旁白设为离线音色时，不被本书默认覆盖', () => {
    const explicitlyOfflineNarrator = { ...makeNarratorCharacter('book-1'), manualVoice: true };
    const resolved = resolveVoiceForLine({
      line: makeLine(explicitlyOfflineNarrator.id),
      book: makeBook({ castMode: 'multi', defaultClonedVoiceId: 'v2' }),
      characters: [explicitlyOfflineNarrator],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    expect(resolved.engine).toBe('system_tts');
  });

  it('单音色模式无克隆音色但设置了全局默认预置音色时，使用具体预置 Voice ID', () => {
    const settings: AppSettings = {
      ...makeSettings(),
      globalDefaultPresetVoice: '白桦',
    };
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook({ castMode: 'single' }),
      characters: [narrator],
      clonedVoices: [],
      settings,
    });
    expect(resolved.engine).toBe('mimo_preset');
    expect(resolved.presetVoice).toBe('白桦');
    expect(resolved.voiceKey).toBe('preset:白桦');
  });

  it('单音色模式且无任何克隆音色时回退系统离线', () => {
    const resolved = resolveVoiceForLine({
      line: makeLine(NARRATOR_ID),
      book: makeBook({ castMode: 'single' }),
      characters: [narrator],
      clonedVoices: [],
      settings: makeSettings(),
    });
    expect(resolved.engine).toBe('system_tts');
  });

  it('未指派角色（unknown）走旁白音色，不硬猜', () => {
    const resolved = resolveVoiceForLine({
      line: makeLine(UNKNOWN_SPEAKER_ID, '你是谁？'),
      book: makeBook(),
      characters: [narrator],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    expect(resolved.engine).toBe('mimo_clone');
    expect(resolved.voiceKey).toContain('v1');
  });

  it('角色绑定的克隆音色被删除时按书籍默认 → 全局默认回退', () => {
    const book = makeBook({ defaultClonedVoiceId: 'v2' });
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book,
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'gone' })],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    expect(resolved.engine).toBe('mimo_clone');
    expect(resolved.voiceKey).toContain('v2');
  });

  it('全部音色都不可用时退到预置音色而不是崩溃', () => {
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'gone' })],
      clonedVoices: [],
      settings: makeSettings({ defaultPresetVoice: '冰糖' }),
    });
    expect(resolved.engine).toBe('mimo_preset');
    expect(resolved.presetVoice).toBe('冰糖');
  });

  it('未填 API Key 时 MiMo 引擎回退系统离线，而不是报错', () => {
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
      clonedVoices: voices,
      settings: makeSettings({ apiKey: '' }),
    });
    expect(resolved.engine).toBe('system_tts');
  });

  it('设置页 forceSingleVoice 全局开关生效', () => {
    const settings: AppSettings = {
      ...makeSettings(),
      playback: { ...DEFAULT_SETTINGS.playback, forceSingleVoice: true },
    };
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook({ castMode: 'multi' }),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
      clonedVoices: voices,
      settings,
    });
    // 单音色通读取旁白绑定的 v1，而不是角色自己的 v2
    expect(resolved.engine).toBe('mimo_clone');
    expect(resolved.voiceKey).toContain('v1');
  });

  it('替换参考音频后缓存键必须变化', () => {
    const replaced = { ...voices[1], sizeBytes: 2048, base64Data: 'AAAAAAAAAAAAAAAAAAAAAAAA' };
    const before = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    const after = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
      clonedVoices: [voices[0], replaced],
      settings: makeSettings(),
    });
    expect(after.voiceKey).not.toBe(before.voiceKey);
  });

  it('参考音频摘要不同（等长同头）时缓存键必须不同', () => {
    const baseVoice = voices[1] as ClonedVoice;
    const resolve = (digest: string) =>
      resolveVoiceForLine({
        line: makeLine('c1'),
        book: makeBook(),
        characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
        clonedVoices: [{ ...baseVoice, audioDigest: digest }, voices[0] as ClonedVoice],
        settings: makeSettings(),
      });

    const first = resolve('aaaa1111bbbb2222');
    const second = resolve('cccc3333dddd4444');
    expect(first.voiceKey).not.toBe(second.voiceKey);
  });

  it('切换 MiMo 模型或端点后缓存风格键变化，默认配置保持稳定', () => {
    const resolve = (settings: AppSettings) =>
      resolveVoiceForLine({
        line: makeLine('c1'),
        book: makeBook(),
        characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_preset', presetVoice: '冰糖' })],
        clonedVoices: voices,
        settings,
      });

    const baseline = resolve(makeSettings());
    // 默认配置：与不传额外字段的基线一致（不破坏既有缓存）
    expect(resolve(makeSettings({ baseUrl: 'https://api.xiaomimimo.com/v1/' })).styleKey).toBe(
      baseline.styleKey,
    );
    expect(resolve(makeSettings({ presetModel: 'mimo-v2.6-tts' })).styleKey).not.toBe(baseline.styleKey);
    expect(resolve(makeSettings({ baseUrl: 'https://my-proxy.example/v1' })).styleKey).not.toBe(
      baseline.styleKey,
    );
  });

  it('单句 directingHint 会透传并进入缓存键', () => {
    const base = {
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
      clonedVoices: voices,
      settings: makeSettings(),
    };
    const plain = resolveVoiceForLine({ ...base, line: makeLine('c1') });
    const hinted = resolveVoiceForLine({
      ...base,
      line: { ...makeLine('c1'), directingHint: '压低声音，放慢' },
    });

    expect(plain.directingHint).toBeUndefined();
    expect(hinted.directingHint).toBe('压低声音，放慢');
    expect(hinted.styleKey).not.toBe(plain.styleKey);
  });

  it('强制重合成版本进入单句缓存键而不依赖语气人工锁', () => {
    const base = {
      book: makeBook(),
      characters: [narrator],
      clonedVoices: voices,
      settings: makeSettings(),
    };
    const original = makeLine(narrator.id, '嗯。');
    const revised = { ...original, audioVersion: 1 } as ScriptLine;

    const originalPlan = resolveVoiceForLine({ ...base, line: original });
    const revisedPlan = resolveVoiceForLine({ ...base, line: revised });

    expect(revised.manualDirecting).toBeUndefined();
    expect(revisedPlan.styleKey).not.toBe(originalPlan.styleKey);
  });

  it('句内音频标签进入缓存键，无标签台词键保持不变', () => {
    const base = {
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' })],
      clonedVoices: voices,
      settings: makeSettings(),
    };
    const plainLine = makeLine('c1');
    const plain = resolveVoiceForLine({ ...base, line: plainLine });
    // 无标签：与「根本没有 inlineTag 字段」完全同键，既有缓存继续命中
    const explicitEmpty = resolveVoiceForLine({ ...base, line: { ...plainLine, inlineTag: '  ' } });
    const tagged = resolveVoiceForLine({ ...base, line: { ...plainLine, inlineTag: '[轻叹]' } });

    expect(explicitEmpty.styleKey).toBe(plain.styleKey);
    expect(tagged.styleKey).not.toBe(plain.styleKey);
  });

  it('音色默认场景 / 全局风格 / 输出格式变化都会让缓存键失效', () => {
    const character = makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2' });
    const resolve = (settings: AppSettings, withScene = false) =>
      resolveVoiceForLine({
        line: makeLine('c1'),
        book: makeBook(),
        characters: [narrator, character],
        // 未在角色上覆盖场景 → 实际生效的是音色自身的默认场景
        clonedVoices: [
          voices[0] as ClonedVoice,
          withScene ? { ...(voices[1] as ClonedVoice), styleMode: 'dialogue' } : (voices[1] as ClonedVoice),
        ],
        settings,
      });

    const base = resolve(makeSettings());
    expect(resolve(makeSettings(), true).styleKey).not.toBe(base.styleKey);
    expect(resolve(makeSettings({ globalStyle: '压低声音' })).styleKey).not.toBe(base.styleKey);
    expect(resolve(makeSettings({ outputFormat: 'wav' })).styleKey).not.toBe(base.styleKey);
  });

  it('文字捏声角色用声音设定作为 designPrompt', () => {
    const resolved = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook(),
      characters: [
        narrator,
        makeCharacter({ id: 'c1', engine: 'mimo_design', voiceDescription: '二十多岁女性，清冷慵懒' }),
      ],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    expect(resolved.engine).toBe('mimo_design');
    expect(resolved.designPrompt).toContain('清冷慵懒');
  });

  it('角色级场景覆盖进入缓存风格键，单句 styleTag 也会区分缓存', () => {
    const base = resolveVoiceForLine({
      line: makeLine('c1'),
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2', sceneMode: 'narration' })],
      clonedVoices: voices,
      settings: makeSettings(),
    });
    const withTag = resolveVoiceForLine({
      line: makeLine('c1', '夜色渐深。', '[轻叹]'),
      book: makeBook(),
      characters: [narrator, makeCharacter({ id: 'c1', engine: 'mimo_clone', clonedVoiceId: 'v2', sceneMode: 'narration' })],
      clonedVoices: voices,
      settings: makeSettings(),
    });

    expect(base.styleKey).not.toBe(withTag.styleKey);
    expect(base.sceneMode).toBe('narration');
  });
});

describe('computeSentenceCounts / remapSpeakerId', () => {
  const narrator = makeNarratorCharacter('book-1');
  const hero = makeCharacter({ id: 'c1' });

  it('按说话人统计句数，narrator 归并到旁白角色', () => {
    const chapter: Chapter = {
      id: 'book-1:0',
      bookId: 'book-1',
      index: 0,
      title: '第一章',
      charCount: 10,
      lines: [
        makeLine(NARRATOR_ID),
        makeLine('c1'),
        makeLine('c1'),
        makeLine(UNKNOWN_SPEAKER_ID),
      ],
    };
    const counts = computeSentenceCounts([chapter], [narrator, hero]);
    expect(counts.get(narrator.id)).toBe(2);
    expect(counts.get('c1')).toBe(2);
  });

  it('合并角色时只改源角色的句子', () => {
    const sources = new Set(['c1', 'c2']);
    expect(remapSpeakerId('c1', 'c3', sources)).toBe('c3');
    expect(remapSpeakerId('c2', 'c3', sources)).toBe('c3');
    expect(remapSpeakerId(NARRATOR_ID, 'c3', sources)).toBe(NARRATOR_ID);
    expect(remapSpeakerId('c3', 'c3', sources)).toBe('c3');
  });
});
