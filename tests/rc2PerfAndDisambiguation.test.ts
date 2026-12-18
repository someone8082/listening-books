/**
 * RC2 P1 性能诊断模块、后台增量刷新与大规模角色消歧（50/100/200/500 角色）基准回归测试。
 *
 * 覆盖指令 §7 / §8 / §9 / §10（PERF12 等）：
 * - perfMonitor 单调分级、后台挂起防误报、有界环形缓冲与脱敏摘要；
 * - backgroundAnnotation 增量刷新：单章完成保持其余 185 章对象引用不变、非当前书不读正文；
 * - characterDisambiguation 预索引优化在 3 书 186 章与 50/100/200/500 角色规模下保持准确且毫秒级完成。
 */

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Book, Chapter, CharacterProfile } from '../src/types/models';
import {
  clearAllStores,
  putChapter,
  putCharacter,
  resetDbCacheForTest,
  saveBookWithChapters,
} from '../src/storage/db';
import {
  classifyPerfSeverity,
  getPerfSummary,
  measurePerfAsync,
  recordEventLoopLagSample,
  recordPerfSpan,
  resetPerfMonitorForTest,
  startPerfMonitor,
} from '../src/core/perfMonitor';
import { detectDisambiguationCandidates } from '../src/core/characterDisambiguation';
import { refreshAnnotationIncremental } from '../src/state/backgroundAnnotation';
import { appStore } from '../src/state/store';

function seedLargeBook(bookId: string, chapterCount: number): {
  book: Book;
  chapters: Chapter[];
  characters: CharacterProfile[];
} {
  const narrator: CharacterProfile = {
    id: `${bookId}:narrator`,
    bookId,
    name: '旁白',
    aliases: [],
    isNarrator: true,
    engine: 'mimo_preset',
    presetVoice: 'bingtang',
    voiceDescription: '',
    colorIndex: 0,
    sentenceCount: chapterCount * 2,
  };
  const lead: CharacterProfile = {
    id: `${bookId}:lead`,
    bookId,
    name: '林晚',
    aliases: ['晚姐'],
    gender: 'female',
    ageGroup: 'youth',
    isNarrator: false,
    engine: 'mimo_preset',
    presetVoice: 'moli',
    voiceDescription: '',
    colorIndex: 1,
    sentenceCount: chapterCount,
  };
  const chapters: Chapter[] = [];
  for (let i = 0; i < chapterCount; i += 1) {
    const chId = `${bookId}:${i}`;
    chapters.push({
      id: chId,
      bookId,
      index: i,
      title: `第${i + 1}章`,
      charCount: 30,
      aiAnnotated: false,
      lines: [
        { id: `${chId}:0`, index: 0, text: `清晨微光第${i + 1}幕。`, isDialogue: false, speakerId: narrator.id },
        { id: `${chId}:1`, index: 1, text: `“今天第${i + 1}班船准点吗？”`, isDialogue: true, speakerId: lead.id },
      ],
    });
  }
  const book: Book = {
    id: bookId,
    title: `大书-${bookId}`,
    chapterCount,
    totalChars: chapterCount * 30,
    importedAt: 1_700_000_000_000,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
  };
  return { book, chapters, characters: [narrator, lead] };
}

function makeScaleCharacters(bookId: string, totalCount: number): {
  characters: CharacterProfile[];
  chapters: Chapter[];
} {
  const surnames = ['林', '顾', '周', '沈', '陆', '谢', '苏', '江', '唐', '许', '陈', '叶', '季', '程', '白', '秦', '韩', '宋', '温', '裴'];
  const givenA = ['晚', '沉', '明', '知', '安', '清', '远', '念', '然', '川', '泽', '宁', '辰', '景', '墨', '言', '书', '衡', '舟', '澜', '雪', '风', '行', '止', '青'];
  const givenB = ['晴', '舟', '微', '夏', '辞', '昭', '初', '白', '深', '野', '尘', '月', '星', '河', '山', '海', '声', '影', '光', '岚'];

  const characters: CharacterProfile[] = [
    {
      id: `${bookId}:narrator`,
      bookId,
      name: '旁白',
      aliases: [],
      isNarrator: true,
      engine: 'mimo_preset',
      presetVoice: 'bingtang',
      voiceDescription: '',
      colorIndex: 0,
      sentenceCount: 400,
    },
  ];

  // 注入确定性的别名冲突、疑似重复、同姓性别冲突（绝不误报）与低频碎片
  characters.push(
    {
      id: `${bookId}:c-guchen`,
      bookId,
      name: '顾沉',
      aliases: ['阿沉'],
      gender: 'male',
      ageGroup: 'youth',
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: 1,
      sentenceCount: 45,
    },
    {
      id: `${bookId}:c-guchen-alias`,
      bookId,
      name: '顾队长',
      aliases: ['阿沉'],
      gender: 'male',
      ageGroup: 'youth',
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: 2,
      sentenceCount: 4,
    },
    {
      id: `${bookId}:c-linwan`,
      bookId,
      name: '林晚',
      aliases: [],
      gender: 'female',
      ageGroup: 'youth',
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: 3,
      sentenceCount: 38,
    },
    {
      id: `${bookId}:c-wanjie`,
      bookId,
      name: '晚姐',
      aliases: [],
      gender: 'female',
      ageGroup: 'youth',
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: 4,
      sentenceCount: 3,
    },
    {
      id: `${bookId}:c-linbo`,
      bookId,
      name: '林伯',
      aliases: [],
      gender: 'male',
      ageGroup: 'elder',
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: 5,
      sentenceCount: 15,
    },
    {
      id: `${bookId}:c-noise`,
      bookId,
      name: '路人甲',
      aliases: [],
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: 6,
      sentenceCount: 1,
    },
  );

  let idx = 0;
  while (characters.length < totalCount) {
    const s = surnames[idx % surnames.length];
    const ga = givenA[Math.floor(idx / surnames.length) % givenA.length];
    const gb = givenB[Math.floor(idx / (surnames.length * givenA.length)) % givenB.length];
    const uniqueName = `${s}${ga}${gb}${idx >= 500 ? idx : ''}`;
    characters.push({
      id: `${bookId}:c-gen-${idx}`,
      bookId,
      name: uniqueName,
      aliases: [],
      gender: idx % 2 === 0 ? 'male' : 'female',
      ageGroup: 'youth',
      isNarrator: false,
      engine: 'mimo_preset',
      voiceDescription: '',
      colorIndex: (idx % 12) + 1,
      sentenceCount: idx % 25 === 0 ? 1 : 8 + (idx % 15),
    });
    idx += 1;
  }

  const chapters: Chapter[] = [
    {
      id: `${bookId}:0`,
      bookId,
      index: 0,
      title: '第1章 群像样本',
      charCount: 120,
      aiAnnotated: true,
      lines: [
        { id: `${bookId}:0:0`, index: 0, text: '“今晚封港。”', isDialogue: true, speakerId: `${bookId}:c-guchen` },
        { id: `${bookId}:0:1`, index: 1, text: '“我立刻通知船队。”', isDialogue: true, speakerId: `${bookId}:c-guchen-alias` },
        { id: `${bookId}:0:2`, index: 2, text: '“别忘了调度表。”', isDialogue: true, speakerId: `${bookId}:c-linwan` },
        { id: `${bookId}:0:3`, index: 3, text: '“晚姐，这边签好了。”', isDialogue: true, speakerId: `${bookId}:c-wanjie` },
        { id: `${bookId}:0:4`, index: 4, text: '“让开让开！”', isDialogue: true, speakerId: `${bookId}:c-noise` },
      ],
    },
  ];
  return { characters, chapters };
}

describe('RC2 性能监控、增量刷新与大角色库消歧基准', () => {
  beforeEach(async () => {
    resetPerfMonitorForTest();
    resetDbCacheForTest();
    await clearAllStores();
  });

  afterEach(async () => {
    resetPerfMonitorForTest();
    await clearAllStores();
  });

  it('RC2-P01：perfMonitor 单调分级、慢跨度有界环与脱敏摘要准确', async () => {
    startPerfMonitor('main');
    expect(classifyPerfSeverity(40)).toBe('ok');
    expect(classifyPerfSeverity(120)).toBe('attention');
    expect(classifyPerfSeverity(260)).toBe('noticeable');
    expect(classifyPerfSeverity(600)).toBe('severe');
    expect(classifyPerfSeverity(1200)).toBe('block');
    expect(classifyPerfSeverity(3500)).toBe('freeze');

    recordEventLoopLagSample(15);
    recordEventLoopLagSample(120);
    recordEventLoopLagSample(550);
    recordEventLoopLagSample(1400);

    for (let i = 0; i < 80; i += 1) {
      recordPerfSpan('backup', `step-${i}`, 60 + i);
    }
    const measured = await measurePerfAsync('idb', 'test_op', async () => 42);
    expect(measured).toBe(42);

    const summary = getPerfSummary();
    expect(summary.eventLoopLag.samples).toBe(4);
    expect(summary.eventLoopLag.maxMs).toBe(1400);
    expect(summary.eventLoopLag.over100ms).toBe(3);
    expect(summary.eventLoopLag.over500ms).toBe(2);
    expect(summary.eventLoopLag.over1000ms).toBe(1);
    expect(summary.eventLoopLag.over3000ms).toBe(0);
    expect(summary.categories.backup?.count).toBe(80);
    expect(summary.categories.idb?.count).toBe(1);
    // 有界摘要最多返回最近 20 条慢跨度，绝不无限增长
    expect(summary.recentSlowSpans.length).toBeLessThanOrEqual(20);
  });

  it('RC2-P02：后台 AI 增量刷新单章时仅更新该 1 章引用，其余 185 章保持 === 引用不变且不读非当前书', async () => {
    const bookA = seedLargeBook('book-a', 186);
    const bookB = seedLargeBook('book-b', 10);
    await saveBookWithChapters(bookA.book, bookA.chapters, bookA.characters);
    await saveBookWithChapters(bookB.book, bookB.chapters, bookB.characters);

    appStore.set((prev) => ({
      ...prev,
      books: [bookA.book, bookB.book],
      activeBookId: bookA.book.id,
      activeBook: bookA.book,
      activeChapters: bookA.chapters,
      characters: bookA.characters,
    }));

    const originalRefs = [...appStore.get().activeChapters];
    const originalCharsRef = appStore.get().characters;

    // 模拟后台解析完成 bookA 第 12 章（index=11）
    const ch11Updated: Chapter = {
      ...bookA.chapters[11],
      aiAnnotated: true,
      aiAnnotationStatus: 'complete',
      lines: bookA.chapters[11].lines.map((l, idx) =>
        idx === 1 ? { ...l, styleTag: '(温柔)' } : l,
      ),
    };
    await putChapter(ch11Updated);

    await refreshAnnotationIncremental(bookA.book.id, { chapterId: ch11Updated.id });

    const afterA = appStore.get();
    expect(afterA.activeChapters.length).toBe(186);
    expect(afterA.activeChapters[11].aiAnnotated).toBe(true);
    expect(afterA.activeChapters[11].lines[1].styleTag).toBe('(温柔)');
    // 其余 185 章对象引用必须 100% 保持严格相等，避免无关章节重渲染与全量标签清洗
    let preservedCount = 0;
    for (let i = 0; i < 186; i += 1) {
      if (i !== 11 && afterA.activeChapters[i] === originalRefs[i]) {
        preservedCount += 1;
      }
    }
    expect(preservedCount).toBe(185);
    // 角色数据未变化时同样保持原引用
    expect(afterA.characters).toBe(originalCharsRef);

    // 模拟后台更新非当前书籍 bookB：绝不影响当前书 activeChapters / characters 引用
    const beforeBChaptersRef = afterA.activeChapters;
    const beforeBCharsRef = afterA.characters;
    await putCharacter({ ...bookB.characters[1], sentenceCount: 99 });
    await refreshAnnotationIncremental(bookB.book.id, { chapterId: bookB.chapters[0].id });
    expect(appStore.get().activeChapters).toBe(beforeBChaptersRef);
    expect(appStore.get().characters).toBe(beforeBCharsRef);
  });

  it('RC2-PERF12：50 / 100 / 200 / 500 角色规模消歧检测准确且耗时远低于卡顿阈值', () => {
    const timings: Record<number, { ms: number; candidates: number }> = {};
    for (const size of [50, 100, 200, 500]) {
      const { characters, chapters } = makeScaleCharacters(`scale-${size}`, size);
      const t0 = performance.now();
      const candidates = detectDisambiguationCandidates(characters, chapters);
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      timings[size] = { ms, candidates: candidates.length };

      // 必须检出：别名冲突（顾沉↔顾队长 共享阿沉）、疑似重复（林晚↔晚姐）、低频碎片（路人甲）
      expect(
        candidates.some(
          (c) =>
            c.kind === 'alias_conflict' &&
            ((c.primaryCharacterId.endsWith('c-guchen-alias') && c.relatedCharacterId?.endsWith('c-guchen')) ||
              (c.primaryCharacterId.endsWith('c-guchen') && c.relatedCharacterId?.endsWith('c-guchen-alias'))),
        ),
      ).toBe(true);
      expect(
        candidates.some(
          (c) =>
            c.kind === 'suspected_duplicate' &&
            ((c.primaryCharacterId.endsWith('c-wanjie') && c.relatedCharacterId?.endsWith('c-linwan')) ||
              (c.primaryCharacterId.endsWith('c-linwan') && c.relatedCharacterId?.endsWith('c-wanjie'))),
        ),
      ).toBe(true);
      expect(
        candidates.some((c) => c.kind === 'low_frequency' && c.primaryCharacterId.endsWith('c-noise')),
      ).toBe(true);
      // 绝不把同姓不同性别的「林晚(女)」与「林伯(男)」误报为疑似重复
      expect(
        candidates.some(
          (c) =>
            c.kind === 'suspected_duplicate' &&
            ((c.primaryCharacterId.endsWith('c-linbo') && c.relatedCharacterId?.endsWith('c-linwan')) ||
              (c.primaryCharacterId.endsWith('c-linwan') && c.relatedCharacterId?.endsWith('c-linbo'))),
        ),
      ).toBe(false);
    }
    // 500 角色规模单次检测必须在 100ms 内完成（预索引优化前 O(N^2) 需反复构造 25 万+ Set）
    expect(timings[500].ms).toBeLessThan(100);
  });
});
