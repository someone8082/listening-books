/**
 * M1-2 模糊人物消歧核心逻辑与端到端持久化测试
 *
 * 覆盖：
 * - 别名冲突、疑似重复（称呼/简称变体）、低频碎片/非具名噪音检测
 * - 同姓不同人物（林晚[女/青年] vs 林伯[男/老年]；周明[中年] vs 周小满[童年]）绝不误判合并
 * - 同名角色绝不自动合并，必须交由用户决定合并或保持独立
 * - 原句预览与跨章受影响句数统计
 * - 保持独立、合并到指定角色（同步跨章、保留音色与别名）、归入旁白（锁定 manualSpeaker）
 * - 模拟重启后持久化 + 后续 AI 重新解析不覆盖人工确认结果
 */

import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  detectDisambiguationCandidates,
  previewDisambiguationImpact,
} from '../src/core/characterDisambiguation';
import { makeNarratorCharacter, resolveVoiceForLine } from '../src/core/characterBinding';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import { buildCacheKey } from '../src/core/audioCache';
import {
  appStore,
  applyAnnotation,
  confirmCharacterIndependent,
  mergeCharacters,
  openBook,
  reassignCharacterToNarrator,
  saveLineCorrection,
} from '../src/state/store';
import {
  clearAllStores,
  listChapters,
  listCharacters,
  saveBookWithChapters,
} from '../src/storage/db';
import type { Book, Chapter, CharacterProfile } from '../src/types/models';

const BOOK_ID = 'book-disambig-test';

function makeChar(partial: Partial<CharacterProfile> & { id: string; name: string }): CharacterProfile {
  return {
    bookId: BOOK_ID,
    aliases: [],
    isNarrator: false,
    colorIndex: 1,
    engine: 'system_tts',
    voiceDescription: '',
    sentenceCount: 0,
    ...partial,
  };
}

function buildDisambiguationFixture(): {
  book: Book;
  chapters: Chapter[];
  characters: CharacterProfile[];
} {
  const narrator = makeNarratorCharacter(BOOK_ID);
  const guchen = makeChar({
    id: `${BOOK_ID}:guchen`,
    name: '顾沉',
    aliases: ['顾队'],
    gender: 'male',
    ageGroup: 'youth',
    engine: 'mimo_clone',
    clonedVoiceId: 'voice-guchen',
    manualVoice: true,
    colorIndex: 1,
    sentenceCount: 4,
  });
  // 别名冲突：与「顾沉」共享别名「顾队」
  const gudui = makeChar({
    id: `${BOOK_ID}:gudui`,
    name: '顾队',
    aliases: [],
    gender: 'male',
    ageGroup: 'youth',
    engine: 'mimo_preset',
    presetVoice: '苏打',
    colorIndex: 2,
    sentenceCount: 2,
  });
  // 疑似重复：称呼变体「阿沉」
  const achen = makeChar({
    id: `${BOOK_ID}:achen`,
    name: '阿沉',
    aliases: [],
    gender: 'male',
    ageGroup: 'youth',
    colorIndex: 3,
    sentenceCount: 2,
  });
  // 同姓不同人物对 #1：林晚（女/青年）vs 林伯（男/老年）
  const linwan = makeChar({
    id: `${BOOK_ID}:linwan`,
    name: '林晚',
    aliases: [],
    gender: 'female',
    ageGroup: 'youth',
    colorIndex: 4,
    sentenceCount: 4,
  });
  const linbo = makeChar({
    id: `${BOOK_ID}:linbo`,
    name: '林伯',
    aliases: [],
    gender: 'male',
    ageGroup: 'elder',
    colorIndex: 5,
    sentenceCount: 4,
  });
  // 同姓不同人物对 #2：周明（男/中年）vs 周小满（男/童年）
  const zhouming = makeChar({
    id: `${BOOK_ID}:zhouming`,
    name: '周明',
    aliases: [],
    gender: 'male',
    ageGroup: 'middle',
    colorIndex: 1,
    sentenceCount: 3,
  });
  const zhouxiaoman = makeChar({
    id: `${BOOK_ID}:zhouxiaoman`,
    name: '周小满',
    aliases: [],
    gender: 'male',
    ageGroup: 'child',
    colorIndex: 2,
    sentenceCount: 3,
  });
  // 低频噪音碎片：人群（跨 2 章共 2 句）
  const crowd = makeChar({
    id: `${BOOK_ID}:crowd`,
    name: '人群',
    aliases: [],
    colorIndex: 3,
    sentenceCount: 2,
  });
  // 低频真配角：售票员（仅 1 句，用户将确认保持独立）
  const clerk = makeChar({
    id: `${BOOK_ID}:clerk`,
    name: '售票员',
    aliases: [],
    gender: 'female',
    ageGroup: 'middle',
    colorIndex: 4,
    sentenceCount: 1,
  });

  const chapters: Chapter[] = [
    {
      id: `${BOOK_ID}:0`,
      bookId: BOOK_ID,
      index: 0,
      title: '第一章 雨夜站台',
      charCount: 180,
      lines: [
        { id: 'c0:0', index: 0, text: '细雨打在站台雨棚上。', isDialogue: false, speakerId: narrator.id },
        { id: 'c0:1', index: 1, text: '「检查车门，准备发车。」', isDialogue: true, speakerId: guchen.id },
        { id: 'c0:2', index: 2, text: '「收到，三频道已接通。」', isDialogue: true, speakerId: linwan.id },
        { id: 'c0:3', index: 3, text: '「顾队这边先走南线。」', isDialogue: true, speakerId: gudui.id },
        { id: 'c0:4', index: 4, text: '「阿沉，拿上雨衣。」', isDialogue: true, speakerId: achen.id },
        { id: 'c0:5', index: 5, text: '「闸口刚通电，慢着点。」', isDialogue: true, speakerId: linbo.id },
        { id: 'c0:6', index: 6, text: '「皮带换好了。」', isDialogue: true, speakerId: zhouming.id },
        { id: 'c0:7', index: 7, text: '「爸，灯亮啦！」', isDialogue: true, speakerId: zhouxiaoman.id },
        { id: 'c0:8', index: 8, text: '「车要开了，快上车！」', isDialogue: true, speakerId: crowd.id },
        { id: 'c0:9', index: 9, text: '「请出示末班车月票。」', isDialogue: true, speakerId: clerk.id },
      ],
    },
    {
      id: `${BOOK_ID}:1`,
      bookId: BOOK_ID,
      index: 1,
      title: '第二章 东码头',
      charCount: 160,
      lines: [
        { id: 'c1:0', index: 0, text: '「大家注意脚下湿滑。」', isDialogue: true, speakerId: guchen.id },
        { id: 'c1:1', index: 1, text: '「我把闸门再锁一道。」', isDialogue: true, speakerId: guchen.id },
        { id: 'c1:2', index: 2, text: '「这里雾太大了。」', isDialogue: true, speakerId: guchen.id },
        { id: 'c1:3', index: 3, text: '「对讲机信号回来了。」', isDialogue: true, speakerId: gudui.id },
        { id: 'c1:4', index: 4, text: '「我马上赶过去。」', isDialogue: true, speakerId: achen.id },
        { id: 'c1:5', index: 5, text: '「风向变了，回棚里。」', isDialogue: true, speakerId: linwan.id },
        { id: 'c1:6', index: 6, text: '「调度本我带上了。」', isDialogue: true, speakerId: linwan.id },
        { id: 'c1:7', index: 7, text: '「早班车六点到。」', isDialogue: true, speakerId: linwan.id },
        { id: 'c1:8', index: 8, text: '「煤油灯够亮。」', isDialogue: true, speakerId: linbo.id },
        { id: 'c1:9', index: 9, text: '「喝口热茶暖暖。」', isDialogue: true, speakerId: linbo.id },
        { id: 'c1:10', index: 10, text: '「今天潮位偏高。」', isDialogue: true, speakerId: linbo.id },
        { id: 'c1:11', index: 11, text: '「扳手给我递一下。」', isDialogue: true, speakerId: zhouming.id },
        { id: 'c1:12', index: 12, text: '「备用保险丝装好了。」', isDialogue: true, speakerId: zhouming.id },
        { id: 'c1:13', index: 13, text: '「好嘞，这就拿来！」', isDialogue: true, speakerId: zhouxiaoman.id },
        { id: 'c1:14', index: 14, text: '「我在灯底下等着。」', isDialogue: true, speakerId: zhouxiaoman.id },
        { id: 'c1:15', index: 15, text: '「前面船靠岸了！」', isDialogue: true, speakerId: crowd.id },
      ],
    },
  ];

  const book: Book = {
    id: BOOK_ID,
    title: '消歧测试书',
    importedAt: 1000,
    chapterCount: chapters.length,
    totalChars: 340,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 2,
  };

  return {
    book,
    chapters,
    characters: [narrator, guchen, gudui, achen, linwan, linbo, zhouming, zhouxiaoman, crowd, clerk],
  };
}

beforeEach(async () => {
  await clearAllStores();
});

it('后章解析保留前章旁白、人工空描述及已绑定音色的缓存键，新角色仍采用初始描述', async () => {
  const { book, chapters, characters } = buildDisambiguationFixture();
  const narrator = characters.find(c => c.isNarrator)!;
  const actor = characters.find(c => c.name === '顾队')!;
  narrator.engine = 'mimo_preset';
  narrator.presetVoice = '冰糖';
  narrator.voiceDescription = '沉稳';
  actor.voiceDescription = '清亮';
  const manual = characters.find(c => c.name === '顾沉')!;
  manual.manualProfile = true;
  const key = (c: CharacterProfile) => {
    const line = { ...chapters[0].lines[0], speakerId: c.id };
    const settings = { ...DEFAULT_SETTINGS, mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'fixture' } };
    const plan = resolveVoiceForLine({ line, book, characters: [c], clonedVoices: [], settings });
    if (c.engine === 'mimo_preset') expect(plan.engine).toBe('mimo_preset');
    return buildCacheKey({ ...plan, style: plan.styleKey, text: line.text });
  };
  await saveBookWithChapters(book, chapters, characters);
  await openBook(BOOK_ID);
  await applyAnnotation(BOOK_ID, chapters[1].id, {
    characters: ['旁白', '顾队', '顾沉', '陆禾'].map(name => ({ name, voiceDescription: '急促' })),
    lines: [{ i: 0, speaker: '陆禾' }], omitPlainNarrator: false,
  });
  const after = await listCharacters(BOOK_ID);
  for (const initial of [narrator, actor, manual]) {
    const saved = after.find(c => c.id === initial.id)!;
    expect(saved.voiceDescription).toBe(initial.voiceDescription);
    expect(key(saved)).toBe(key(initial));
  }
  expect(after.find(c => c.name === '陆禾')?.voiceDescription).toBe('急促');
  expect(key({ ...actor, voiceDescription: '用户改声' })).not.toBe(key(actor));
});

describe('M1-2 模糊人物消歧检测引擎（纯逻辑）', () => {
  it('准确识别别名冲突、疑似重复与低频碎片，且绝不误判同姓不同人物', () => {
    const { chapters, characters } = buildDisambiguationFixture();
    const candidates = detectDisambiguationCandidates(characters, chapters);

    // 1) 别名冲突：顾队 <-> 顾沉
    const aliasConflict = candidates.find(
      (c) => c.kind === 'alias_conflict' && c.primaryCharacterId === `${BOOK_ID}:gudui`,
    );
    expect(aliasConflict).toBeDefined();
    expect(aliasConflict?.relatedCharacterId).toBe(`${BOOK_ID}:guchen`);
    expect(aliasConflict?.suggestedTargetId).toBe(`${BOOK_ID}:guchen`);
    expect(aliasConflict?.affectedLineCount).toBe(2);
    expect(aliasConflict?.affectedChapterCount).toBe(2);
    expect(aliasConflict?.examples).toHaveLength(2);
    expect(aliasConflict?.relatedExamples?.length).toBeGreaterThan(0);

    // 2) 疑似重复：阿沉 <-> 顾沉
    const suspectedDup = candidates.find(
      (c) => c.kind === 'suspected_duplicate' && c.primaryCharacterId === `${BOOK_ID}:achen`,
    );
    expect(suspectedDup).toBeDefined();
    expect(suspectedDup?.relatedCharacterId).toBe(`${BOOK_ID}:guchen`);
    expect(suspectedDup?.affectedLineCount).toBe(2);

    // 3) 低频碎片：人群 & 售票员
    const lowIds = candidates.filter((c) => c.kind === 'low_frequency').map((c) => c.primaryCharacterId);
    expect(lowIds).toContain(`${BOOK_ID}:crowd`);
    expect(lowIds).toContain(`${BOOK_ID}:clerk`);

    // 4) 同姓不同人物（林晚 vs 林伯；周明 vs 周小满）绝不被标为疑似重复或冲突
    const flaggedIds = new Set(candidates.map((c) => c.primaryCharacterId));
    expect(flaggedIds.has(`${BOOK_ID}:linwan`)).toBe(false);
    expect(flaggedIds.has(`${BOOK_ID}:linbo`)).toBe(false);
    expect(flaggedIds.has(`${BOOK_ID}:zhouming`)).toBe(false);
    expect(flaggedIds.has(`${BOOK_ID}:zhouxiaoman`)).toBe(false);
  });

  it('两条完全同名角色仅提示冲突而不自动合并，且受影响句数跨章精确统计', () => {
    const { chapters } = buildDisambiguationFixture();
    const charA = makeChar({ id: 'same-a', name: '林晚', sentenceCount: 3 });
    const charB = makeChar({ id: 'same-b', name: '林晚', sentenceCount: 1 });
    const candidates = detectDisambiguationCandidates([charA, charB], chapters);

    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe('alias_conflict');
    expect(candidates[0].reason).toMatch(/不自动合并同名角色/);

    const impact = previewDisambiguationImpact(chapters, `${BOOK_ID}:crowd`);
    expect(impact.affectedLineCount).toBe(2);
    expect(impact.affectedChapterCount).toBe(2);
    expect(impact.chapterTitles).toEqual([
      '第 1 章《第一章 雨夜站台》(1 句)',
      '第 2 章《第二章 东码头》(1 句)',
    ]);
  });
});

describe('M1-2 消歧动作端到端持久化（跨章同步 + 重启保持 + 重跑不覆盖）', () => {
  it('合并角色跨两章同步更新、并入别名、保留目标音色绑定，重启及重跑 AI 解析均不被覆盖', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    // 将「阿沉」合并到「顾沉」
    const moved = await mergeCharacters(`${BOOK_ID}:guchen`, [`${BOOK_ID}:achen`]);
    expect(moved).toBe(2);

    // 模拟冷重启：重置前端内存后重新从 IndexedDB 打开本书
    appStore.set((prev) => ({ ...prev, activeBookId: null, activeBook: null, activeChapters: [], characters: [] }));
    await openBook(BOOK_ID);

    const charsAfterRestart = await listCharacters(BOOK_ID);
    expect(charsAfterRestart.some((c) => c.id === `${BOOK_ID}:achen`)).toBe(false);
    const guchenAfter = charsAfterRestart.find((c) => c.id === `${BOOK_ID}:guchen`)!;
    expect(guchenAfter.aliases).toContain('阿沉');
    expect(guchenAfter.engine).toBe('mimo_clone');
    expect(guchenAfter.clonedVoiceId).toBe('voice-guchen');
    expect(guchenAfter.sentenceCount).toBe(6);

    const chaptersAfterRestart = await listChapters(BOOK_ID);
    expect(chaptersAfterRestart[0].lines[4]).toMatchObject({
      speakerId: `${BOOK_ID}:guchen`,
      manualSpeaker: true,
    });
    expect(chaptersAfterRestart[1].lines[4]).toMatchObject({
      speakerId: `${BOOK_ID}:guchen`,
      manualSpeaker: true,
    });

    // 后续重新运行 AI 解析（模型故意试图把第 1 章第 5 句改派给「林晚」，且再提「阿沉」）：
    // 1) manualSpeaker 保护第 5 句仍归「顾沉」
    // 2) 「阿沉」因已入别名不会新建重复角色
    await applyAnnotation(BOOK_ID, `${BOOK_ID}:0`, {
      characters: [{ name: '阿沉', gender: 'male', ageGroup: 'youth' }],
      lines: [{ i: 4, speaker: '林晚' }],
      omitPlainNarrator: false,
    });

    const charsAfterReparse = await listCharacters(BOOK_ID);
    expect(charsAfterReparse.filter((c) => c.name === '阿沉')).toHaveLength(0);
    const ch0AfterReparse = (await listChapters(BOOK_ID))[0];
    expect(ch0AfterReparse.lines[4].speakerId).toBe(`${BOOK_ID}:guchen`);
    expect(ch0AfterReparse.lines[4].manualSpeaker).toBe(true);
  });

  it('归入旁白跨两章改派并锁定 manualSpeaker，重启及后续重跑 AI 解析不复活碎片角色', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    const moved = await reassignCharacterToNarrator(`${BOOK_ID}:crowd`);
    expect(moved).toBe(2);

    // 模拟重启
    appStore.set((prev) => ({ ...prev, activeBookId: null, activeBook: null, activeChapters: [], characters: [] }));
    await openBook(BOOK_ID);

    const narratorId = `${BOOK_ID}:narrator`;
    const charsAfter = await listCharacters(BOOK_ID);
    expect(charsAfter.some((c) => c.id === `${BOOK_ID}:crowd`)).toBe(false);
    const chsAfter = await listChapters(BOOK_ID);
    expect(chsAfter[0].lines[8]).toMatchObject({ speakerId: narratorId, manualSpeaker: true });
    expect(chsAfter[1].lines[15]).toMatchObject({ speakerId: narratorId, manualSpeaker: true });

    // 重跑 AI 解析试图把第 1 章第 9 句重新分给「人群」，必须保持旁白不覆写
    await applyAnnotation(BOOK_ID, `${BOOK_ID}:0`, {
      characters: [],
      lines: [{ i: 8, speaker: '林晚' }],
      omitPlainNarrator: false,
    });
    const ch0AfterReparse = (await listChapters(BOOK_ID))[0];
    expect(ch0AfterReparse.lines[8].speakerId).toBe(narratorId);
    expect(ch0AfterReparse.lines[8].manualSpeaker).toBe(true);
  });

  it('归入旁白后，模型返回占位角色和原碎片名时不复活零句角色', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    await reassignCharacterToNarrator(`${BOOK_ID}:crowd`);

    await applyAnnotation(BOOK_ID, `${BOOK_ID}:0`, {
      characters: [{ name: '未知角色' }],
      lines: [{ i: 8, speaker: '人群' }],
      omitPlainNarrator: false,
    });

    const charsAfterReparse = await listCharacters(BOOK_ID);
    expect(charsAfterReparse.some((character) => character.name === '未知角色')).toBe(false);
    expect(charsAfterReparse.some((character) => character.name === '人群')).toBe(false);
    expect(charsAfterReparse.find((character) => character.id === `${BOOK_ID}:crowd`)).toBeUndefined();
    expect((await listChapters(BOOK_ID))[0].lines[8]).toMatchObject({
      speakerId: `${BOOK_ID}:narrator`,
      manualSpeaker: true,
    });
  });

  it('同名角色确认保持独立后，重跑解析保留各句原说话人 ID', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    const linwan = characters.find((character) => character.id === `${BOOK_ID}:linwan`)!;
    const linbo = characters.find((character) => character.id === `${BOOK_ID}:linbo`)!;
    linwan.name = '林老师';
    linbo.name = '林老师';
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    await confirmCharacterIndependent(linwan.id, linbo.id);
    await applyAnnotation(BOOK_ID, `${BOOK_ID}:0`, {
      characters: [{ name: '林老师' }],
      lines: [
        { i: 2, speaker: '林老师' },
        { i: 5, speaker: '林老师' },
      ],
      omitPlainNarrator: false,
    });

    const [chapter] = await listChapters(BOOK_ID);
    expect(chapter.lines[2].speakerId).toBe(linwan.id);
    expect(chapter.lines[5].speakerId).toBe(linbo.id);
    const charsAfterReparse = await listCharacters(BOOK_ID);
    expect(charsAfterReparse.filter((character) => character.name === '林老师')).toHaveLength(2);
  });

  it('首次仅由别名发言时，正式角色资料归并到别名台词而不创建别名角色', async () => {
    const { book, chapters } = buildDisambiguationFixture();
    const minimalBook: Book = { ...book, id: `${BOOK_ID}:alias-only`, title: '别名首发测试书' };
    const chapter: Chapter = {
      ...chapters[0],
      id: `${minimalBook.id}:0`,
      bookId: minimalBook.id,
      lines: [
        {
          id: `${minimalBook.id}:line0`,
          index: 0,
          text: '顾队，车门已经检查好了。',
          isDialogue: true,
          speakerId: `${minimalBook.id}:narrator`,
        },
      ],
    };
    const narrator = makeNarratorCharacter(minimalBook.id);
    await saveBookWithChapters(minimalBook, [chapter], [narrator]);
    await openBook(minimalBook.id);

    await applyAnnotation(minimalBook.id, chapter.id, {
      characters: [{ name: '顾沉', aliases: ['顾队'], gender: 'male', ageGroup: 'youth' }],
      lines: [{ i: 0, speaker: '顾队' }],
      omitPlainNarrator: false,
    });

    const charsAfter = await listCharacters(minimalBook.id);
    const formal = charsAfter.find((character) => character.name === '顾沉');
    expect(formal).toMatchObject({ gender: 'male', ageGroup: 'youth', aliases: ['顾队'] });
    expect(charsAfter.some((character) => character.name === '顾队')).toBe(false);
    expect((await listChapters(minimalBook.id))[0].lines[0].speakerId).toBe(formal?.id);
  });

  it('两个正式角色共享同一别名时不自动合并，交换模型返回顺序结果一致', async () => {
    const run = async (id: string, names: string[]) => {
      const book: Book = {
        id,
        title: id,
        importedAt: 1,
        chapterCount: 1,
        totalChars: 12,
        lastChapterIndex: 0,
        lastLineIndex: 0,
        castMode: 'multi',
        aiParsedChapters: 0,
      };
      const narrator = makeNarratorCharacter(id);
      const lines = ['到了。', '出发。', '再见。'].map((text, index) => ({
        id: `${id}:line${index}`,
        index,
        text,
        isDialogue: true,
        speakerId: narrator.id,
      }));
      await saveBookWithChapters(
        book,
        [{ id: `${id}:0`, bookId: id, index: 0, title: '第一章', charCount: 12, lines }],
        [narrator],
      );
      await openBook(id);
      await applyAnnotation(id, `${id}:0`, {
        characters: names.map((name) => ({ name, aliases: ['顾队'], gender: 'male' })),
        lines: ['顾沉', '顾明', '顾队'].map((speaker, i) => ({ i, speaker })),
        omitPlainNarrator: false,
      });
      const chars = await listCharacters(id);
      const chap = (await listChapters(id))[0];
      return {
        names: chars.filter((c) => !c.isNarrator).map((c) => c.name).sort(),
        lineSpeakers: chap.lines.map((l) => chars.find((c) => c.id === l.speakerId)?.name ?? '?'),
      };
    };
    const a = await run('alias-shared-a', ['顾沉', '顾明']);
    const b = await run('alias-shared-b', ['顾明', '顾沉']);
    expect(a.names).toEqual(['顾沉', '顾明'].sort());
    expect(b.names).toEqual(a.names);
    expect(a.lineSpeakers).toEqual(['顾沉', '顾明', '旁白']);
    expect(b.lineSpeakers).toEqual(a.lineSpeakers);
  });

  it('逐句语气编辑拥有独立人工锁，主动清空后 AI 重跑不得恢复标签', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    chapters[0].lines[1] = {
      ...chapters[0].lines[1],
      styleTag: '(愤怒)',
      inlineTag: '[轻叹]',
      directingHint: '压低声音',
    };
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    const updated = await saveLineCorrection(`${BOOK_ID}:0`, 'c0:1', {
      styleTag: '',
      inlineTag: '',
      directingHint: '',
    });
    expect(updated?.lines[1]).toMatchObject({ manualDirecting: true });
    expect(updated?.lines[1].styleTag).toBeUndefined();
    expect(updated?.lines[1].inlineTag).toBeUndefined();
    expect(updated?.lines[1].directingHint).toBeUndefined();
    expect(updated?.lines[1].manualSpeaker).toBeUndefined();

    await applyAnnotation(BOOK_ID, `${BOOK_ID}:0`, {
      characters: [],
      lines: [{ i: 1, speaker: '顾沉', tag: '(哽咽)', inlineTag: '[轻笑]', hint: '放慢' }],
      omitPlainNarrator: false,
    });
    const [afterReparse] = await listChapters(BOOK_ID);
    expect(afterReparse.lines[1]).toMatchObject({ manualDirecting: true, speakerId: `${BOOK_ID}:guchen` });
    expect(afterReparse.lines[1].styleTag).toBeUndefined();
    expect(afterReparse.lines[1].inlineTag).toBeUndefined();
    expect(afterReparse.lines[1].directingHint).toBeUndefined();
  });

  it('逐句重合成保存独立 audioVersion，重启后缓存键继续保持独立', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    const updated = await saveLineCorrection(`${BOOK_ID}:0`, 'c0:1', { audioVersion: 1 });

    expect(updated?.lines[1].audioVersion).toBe(1);
    expect(updated?.lines[1].manualDirecting).toBeUndefined();

    appStore.set((prev) => ({ ...prev, activeBookId: null, activeBook: null, activeChapters: [], characters: [] }));
    await openBook(BOOK_ID);
    expect((await listChapters(BOOK_ID))[0].lines[1].audioVersion).toBe(1);
  });

  it('只改逐句说话人时不设置语气人工锁', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    const updated = await saveLineCorrection(`${BOOK_ID}:0`, 'c0:1', {
      speakerId: `${BOOK_ID}:linwan`,
    });

    expect(updated?.lines[1]).toMatchObject({ speakerId: `${BOOK_ID}:linwan`, manualSpeaker: true });
    expect(updated?.lines[1].manualDirecting).toBeUndefined();
  });

  it('保持独立（成对冲突 + 低频配角）在重启及后续重跑 AI 解析后依然保持独立、不重复误报也不自动合并', async () => {
    const { book, chapters, characters } = buildDisambiguationFixture();
    await saveBookWithChapters(book, chapters, characters);
    await openBook(BOOK_ID);

    // 1) 确认低频角色「售票员」保持独立
    await confirmCharacterIndependent(`${BOOK_ID}:clerk`);
    // 2) 确认「顾队」与「顾沉」保持独立（模拟用户明确认为两人是不同人）
    await confirmCharacterIndependent(`${BOOK_ID}:gudui`, `${BOOK_ID}:guchen`);

    // 模拟冷重启
    appStore.set((prev) => ({ ...prev, activeBookId: null, activeBook: null, activeChapters: [], characters: [] }));
    await openBook(BOOK_ID);

    const charsAfterRestart = await listCharacters(BOOK_ID);
    const chsAfterRestart = await listChapters(BOOK_ID);
    const remaining = detectDisambiguationCandidates(charsAfterRestart, chsAfterRestart);

    expect(remaining.some((c) => c.primaryCharacterId === `${BOOK_ID}:clerk`)).toBe(false);
    // 确认「顾队」与「顾沉」保持独立后，一次即可结清，不会立刻转成低频碎片再次弹窗打扰
    expect(remaining.some((c) => c.primaryCharacterId === `${BOOK_ID}:gudui`)).toBe(false);
    expect(
      remaining.some(
        (c) =>
          (c.primaryCharacterId === `${BOOK_ID}:gudui` && c.relatedCharacterId === `${BOOK_ID}:guchen`) ||
          (c.primaryCharacterId === `${BOOK_ID}:guchen` && c.relatedCharacterId === `${BOOK_ID}:gudui`),
      ),
    ).toBe(false);

    // 后续 AI 重跑时即便模型再次把「顾队」列为「顾沉」别名，也绝不抹除 independentFrom 或重新触发冲突
    await applyAnnotation(BOOK_ID, `${BOOK_ID}:0`, {
      characters: [{ name: '顾沉', aliases: ['顾队'], gender: 'male', ageGroup: 'youth' }],
      lines: [{ i: 1, speaker: '顾沉' }],
      omitPlainNarrator: false,
    });

    const charsAfterReparse = await listCharacters(BOOK_ID);
    const guduiAfter = charsAfterReparse.find((c) => c.id === `${BOOK_ID}:gudui`)!;
    const clerkAfter = charsAfterReparse.find((c) => c.id === `${BOOK_ID}:clerk`)!;
    expect(guduiAfter.independentFrom).toContain(`${BOOK_ID}:guchen`);
    expect(clerkAfter.disambiguationConfirmed).toBe(true);
  });
});
