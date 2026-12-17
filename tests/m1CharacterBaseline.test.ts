/**
 * M1-1 角色识别质量基线自动化测试（含原 M0 人工改派与克隆音色逐句断言）
 *
 * 运行真实 `startAnnotateBook → annotateChapter → applyAnnotation → resolveVoiceForLine` 链路：
 * - 普通解析（detailedDirecting: false）与精标解析（detailedDirecting: true）各跑一次完整三章
 * - 逐句校验两人对话、五人插话、跨章别名、同姓不同人物、无法确认说话人、旁白、人工改派与克隆音色摘要
 * - 将完整逐句对照报告写入 logs/m1/m1-1-baseline-report.md（gitignored）
 */

import 'fake-indexeddb/auto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildInitialSeedCharactersAndManualLines,
  buildM1BaselineBook,
  createDeterministicM1MockTransport,
  evaluateM1BaselineRun,
  formatM1BaselineReportMarkdown,
  M1_BASELINE_BOOK_ID,
  M1_EXPECTED_CAST,
  M1_SYNTHETIC_CLONED_VOICES,
  type ModeEvaluationSummary,
} from './fixtures/m1CharacterBaseline';
import { normalizeAnnotation, resetLlmCapabilitiesForTest } from '../src/core/aiService';
import { resetAiAnnotationForTest, startAnnotateBook } from '../src/state/aiAnnotation';
import { appStore, openBook, refreshClonedVoices } from '../src/state/store';
import {
  clearAllStores,
  listChapters,
  listCharacters,
  putCharacter,
  putClonedVoice,
  saveBookWithChapters,
} from '../src/storage/db';
import { DEFAULT_SETTINGS } from '../src/storage/settings';

function makeTestSettings() {
  return {
    ...DEFAULT_SETTINGS,
    mimo: {
      ...DEFAULT_SETTINGS.mimo,
      apiKey: 'mock-mimo-key-for-routing-assertion',
    },
    llm: {
      provider: 'custom' as const,
      apiKey: 'mock-llm-key',
      baseUrl: 'https://mock-llm.local/v1',
      model: 'mock-m1-model',
    },
  };
}

async function runMode(mode: 'normal' | 'detailed'): Promise<ModeEvaluationSummary> {
  resetAiAnnotationForTest();
  resetLlmCapabilitiesForTest();
  await clearAllStores();

  const settings = makeTestSettings();
  appStore.set((prev) => ({ ...prev, settings }));

  for (const voice of M1_SYNTHETIC_CLONED_VOICES) {
    await putClonedVoice(voice);
  }
  await refreshClonedVoices();

  const { book, chapters, groundTruth } = buildM1BaselineBook();
  const { chaptersWithManual, initialCharacters } = buildInitialSeedCharactersAndManualLines(
    chapters,
    groundTruth,
  );
  await saveBookWithChapters(book, chaptersWithManual, initialCharacters);
  await openBook(M1_BASELINE_BOOK_ID);

  const mock = createDeterministicM1MockTransport(groundTruth);
  const start = Date.now();
  await startAnnotateBook({
    bookId: M1_BASELINE_BOOK_ID,
    bookTitle: book.title,
    detailedDirecting: mode === 'detailed',
    forceReparseAll: true,
    deps: { transport: mock.transport },
  });
  const elapsedMs = Math.max(1, Date.now() - start);

  // 为解析出的角色补齐预期音色（顾沉绑定克隆音色，周明/周小满按预置绑定，保留已手改的旁白/林晚/林伯）
  const liveChars = await listCharacters(M1_BASELINE_BOOK_ID);
  for (const char of liveChars) {
    if (char.isNarrator || char.manualVoice) continue;
    const spec = M1_EXPECTED_CAST.find((e) => e.name === char.name);
    if (!spec) continue;
    if (spec.voiceKind === 'mimo_clone') {
      await putCharacter({
        ...char,
        engine: 'mimo_clone',
        clonedVoiceId: spec.clonedVoiceId,
        manualVoice: true,
      });
    } else {
      await putCharacter({
        ...char,
        engine: 'mimo_preset',
        presetVoice: spec.presetVoice,
        manualVoice: true,
      });
    }
  }

  const finalChapters = await listChapters(M1_BASELINE_BOOK_ID);
  const finalCharacters = await listCharacters(M1_BASELINE_BOOK_ID);

  return evaluateM1BaselineRun({
    mode,
    book,
    chapters: finalChapters,
    characters: finalCharacters,
    clonedVoices: [...M1_SYNTHETIC_CLONED_VOICES],
    settings,
    groundTruth,
    requestCount: mock.getRequestCount(),
    elapsedMs,
  });
}

beforeEach(async () => {
  resetAiAnnotationForTest();
  resetLlmCapabilitiesForTest();
  await clearAllStores();
});

afterEach(() => {
  resetAiAnnotationForTest();
});

describe('M1-1 三章连续剧情角色识别基线（普通 + 精标 + 人工保留 + 逐句音色断言）', () => {
  it('未知占位标签（unknown/未知角色/不详/无法确认）统一规整为旁白，不生成伪角色', () => {
    const res = normalizeAnnotation(
      {
        characters: [],
        lines: [
          { i: 0, speaker: 'unknown' },
          { i: 1, speaker: '未知角色' },
          { i: 2, speaker: '无法确认' },
          { i: 3, speaker: '不详' },
        ],
      },
      4,
      [],
    );
    expect(res.lines.map((l) => l.speaker)).toEqual(['旁白', '旁白', '旁白', '旁白']);
  });

  it('普通解析与精标解析全链路通过三章标准答案、同姓隔离、跨章别名、人工改派与逐句克隆音色摘要校验', async () => {
    const normal = await runMode('normal');
    const detailed = await runMode('detailed');

    // 写入脱敏逐句对照报告到 logs/m1/（gitignored）
    const outDir = resolve(process.cwd(), 'logs', 'm1');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      resolve(outDir, 'm1-1-baseline-report.md'),
      formatM1BaselineReportMarkdown(normal, detailed),
      'utf8',
    );

    for (const summary of [normal, detailed]) {
      expect(summary.totalLines).toBeGreaterThanOrEqual(45);
      expect(summary.misattributedCount).toBe(0);
      expect(summary.unknownFallbackCount).toBe(2);
      expect(summary.genderMismatchCount).toBe(0);
      expect(summary.duplicateCharacterCount).toBe(0);
      expect(summary.manualTotalCount).toBe(2);
      expect(summary.manualPreservedCount).toBe(2);
      expect(summary.voiceAssertionsPassed).toBe(summary.voiceAssertionsTotal);
      expect(summary.requestCount).toBe(3);

      // 核对两条人工改派句均保留人工归属并命中预期音色
      const manualRows = summary.rows.filter((r) => r.status === 'manual_preserved');
      expect(manualRows).toHaveLength(2);
      expect(manualRows[0]).toMatchObject({
        chapterIndex: 0,
        actualSpeaker: '林晚',
        resolvedVoiceLabel: '林晚克隆音色',
        resolvedDigest: '5555eeee6666ffff',
      });
      expect(manualRows[1]).toMatchObject({
        chapterIndex: 2,
        actualSpeaker: '林伯',
        resolvedVoiceLabel: '白桦',
      });

      // 核对两条未知说话人句未硬猜、安全回退旁白克隆音色
      const unknownRows = summary.rows.filter((r) => r.status === 'unknown_fallback');
      expect(unknownRows).toHaveLength(2);
      for (const u of unknownRows) {
        expect(u.actualSpeaker).toBe('旁白');
        expect(u.resolvedVoiceLabel).toBe('温润旁白音色');
        expect(u.resolvedDigest).toBe('1111aaaa2222bbbb');
      }
    }

    // 精标模式应比普通模式多出情绪/动作标签
    const normalTagged = normal.rows.filter((r) => r.styleTag || r.inlineTag).length;
    const detailedTagged = detailed.rows.filter((r) => r.styleTag || r.inlineTag).length;
    expect(normalTagged).toBe(0);
    expect(detailedTagged).toBeGreaterThanOrEqual(15);
  });
});
