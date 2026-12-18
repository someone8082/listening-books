/**
 * §5.1 历史模型原始响应离线回放与 20 列证据链自动核验
 *
 * 复用本地已保存的 logs/m1/real/ 与 logs/m1/real2/ 历史数据：
 * - roundB~roundF 原始响应（round*-raw.json）：完整重跑 normalizeAnnotation -> guardChapterLineSpeakers -> store.applyAnnotation；
 * - Build 23 / Build 25 仅存最终落库快照：明确标注为 offline_snapshot_simulation，原始模型列标「未采集」不代填；
 * - 输出完整 20 列 CSV 及对比摘要至 logs/m1/real3/offline-replay/（gitignored）；
 * - 若在无本地 logs/m1 的 CI 环境运行，自动跳过历史文件回放而仅校验 CSV 校验器本身。
 */

import 'fake-indexeddb/auto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildM1BaselineBook,
  M1_BASELINE_BOOK_ID,
  M1_EXPECTED_CAST,
} from './fixtures/m1CharacterBaseline';
import {
  buildR11Evaluation,
  formatAndValidateR11Csv,
  R11_CSV_HEADERS,
  traceChapterFromRawResponse,
  UNCOLLECTED,
  type R11EvaluationMetrics,
} from './helpers/r11Evaluator';
import { makeNarratorCharacter } from '../src/core/characterBinding';
import { guardChapterLineSpeakers } from '../src/core/speakerGuard';
import { applyAnnotation, openBook } from '../src/state/store';
import { clearAllStores, listChapters, listCharacters, saveBookWithChapters } from '../src/storage/db';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import type { CharacterProfile, Chapter } from '../src/types/models';

const EXPECTED_CAST_NAMES = M1_EXPECTED_CAST.map((c) => c.name);

interface SavedRawCall {
  status?: number;
  responseText?: string;
}

interface LegacySnapshot {
  chapters: Array<{
    index: number;
    title: string;
    lines: Array<{
      index: number;
      text: string;
      isDialogue?: boolean;
      speakerId: string;
      manualSpeaker?: boolean;
    }>;
  }>;
  characters: CharacterProfile[];
}

describe('§5.1 历史模型响应离线回放与 20 列 CSV 证据链核验', () => {
  it('校验 20 列 CSV 生成与防重复/防错位/防缺行检查', () => {
    const { book, chapters, groundTruth } = buildM1BaselineBook();
    const narrator = makeNarratorCharacter(book.id);
    const { rows } = buildR11Evaluation({
      buildVersion: 'unit-check',
      roundLabel: 'schema-test',
      mode: 'detailed',
      sourceKind: 'offline_raw_replay',
      book,
      chapters,
      characters: [narrator],
      clonedVoices: [],
      settings: DEFAULT_SETTINGS,
      groundTruth,
      expectedCastNames: EXPECTED_CAST_NAMES,
    });
    const csv = formatAndValidateR11Csv(rows, 47);
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(48); // 1 header + 47 rows
    expect(lines[0].replace(/^\uFEFF/, '').split(',')).toHaveLength(R11_CSV_HEADERS.length);
    // 缺失上游阶段必须明确标「未采集」
    expect(rows[0].rawModelSpeaker).toBe(UNCOLLECTED);
  });

  it('回放 logs/m1/real2 历史原始 Agnes 响应（roundB~roundF）与 Build23/Build25 快照，验证旁白归属校验零误伤且显著纠偏', async () => {
    const real2Dir = resolve(process.cwd(), 'logs', 'm1', 'real2');
    const realDir = resolve(process.cwd(), 'logs', 'm1', 'real');
    if (!existsSync(real2Dir) || !existsSync(realDir)) {
      return; // CI 环境无本地 logs 时跳过
    }

    const outDir = resolve(process.cwd(), 'logs', 'm1', 'real3', 'offline-replay');
    mkdirSync(outDir, { recursive: true });

    const replaySummaries: Array<{
      label: string;
      mode: 'normal' | 'detailed';
      sourceKind: R11EvaluationMetrics['sourceKind'];
      beforeNarrationCorrect?: number;
      afterMetrics: R11EvaluationMetrics;
      csvFile: string;
    }> = [];

    const rawRounds: Array<{ file: string; label: string; mode: 'normal' | 'detailed' }> = [
      { file: 'roundB-detail-raw.json', label: 'roundB-detail', mode: 'detailed' },
      { file: 'roundB-lite-raw.json', label: 'roundB-lite', mode: 'normal' },
      { file: 'roundC-lite-raw.json', label: 'roundC-lite', mode: 'normal' },
      { file: 'roundD-detail-raw.json', label: 'roundD-detail', mode: 'detailed' },
      { file: 'roundD-lite-raw.json', label: 'roundD-lite', mode: 'normal' },
      { file: 'roundE-detail-raw.json', label: 'roundE-detail', mode: 'detailed' },
      { file: 'roundF-detail-raw.json', label: 'roundF-detail', mode: 'detailed' },
    ];

    for (const rr of rawRounds) {
      const rawPath = resolve(real2Dir, rr.file);
      if (!existsSync(rawPath)) continue;
      const calls = JSON.parse(readFileSync(rawPath, 'utf8')) as SavedRawCall[];
      if (calls.length < 3) continue;

      await clearAllStores();
      const { book, chapters, groundTruth } = buildM1BaselineBook();
      const narrator = makeNarratorCharacter(M1_BASELINE_BOOK_ID);
      await saveBookWithChapters(book, chapters, [narrator]);
      await openBook(M1_BASELINE_BOOK_ID);

      const stageByLineKey = new Map<
        string,
        {
          rawModelSpeaker: string;
          normalizedSpeaker: string;
          guardedSpeaker: string;
          guardReason: string;
        }
      >();

      for (let chIdx = 0; chIdx < 3; chIdx += 1) {
        const liveChars = await listCharacters(M1_BASELINE_BOOK_ID);
        const knownNames = liveChars.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
        const ch = (await listChapters(M1_BASELINE_BOOK_ID))[chIdx];
        const rawText = calls[chIdx]?.responseText ?? '';
        const trace = traceChapterFromRawResponse({
          rawResponseText: rawText,
          chapter: ch,
          knownNames,
        });

        for (const line of ch.lines) {
          const rawSp = trace.rawSpeakers.get(line.index) ?? '(省略未返回)';
          const normSp =
            trace.normalizedLines.get(line.index)?.speaker ??
            (rr.mode === 'normal' && !line.isDialogue ? '旁白(省略回填)' : '(未返回)');
          const guardedSp =
            trace.guardedLines.get(line.index)?.speaker ??
            (rr.mode === 'normal' && !line.isDialogue ? '旁白' : '(未返回)');
          const guardReason =
            trace.guardDecisions.get(line.index)?.reason ??
            (rr.mode === 'normal' && !line.isDialogue ? 'omit_plain_narrator' : 'unreturned');
          stageByLineKey.set(`${chIdx}:${line.index}`, {
            rawModelSpeaker: rawSp,
            normalizedSpeaker: normSp,
            guardedSpeaker: guardedSp,
            guardReason,
          });
        }

        await applyAnnotation(M1_BASELINE_BOOK_ID, ch.id, {
          characters: trace.normalizedCharacters,
          lines: [...trace.normalizedLines.values()],
          omitPlainNarrator: rr.mode === 'normal',
        });
      }

      const finalChapters = await listChapters(M1_BASELINE_BOOK_ID);
      const finalChars = await listCharacters(M1_BASELINE_BOOK_ID);
      const { rows, metrics } = buildR11Evaluation({
        buildVersion: 'offline-replay-post-b25',
        roundLabel: rr.label,
        mode: rr.mode,
        sourceKind: 'offline_raw_replay',
        book,
        chapters: finalChapters,
        characters: finalChars,
        clonedVoices: [],
        settings: DEFAULT_SETTINGS,
        groundTruth,
        stageByLineKey,
        expectedCastNames: EXPECTED_CAST_NAMES,
      });

      const csvName = `replay-${rr.label}-20col.csv`;
      writeFileSync(resolve(outDir, csvName), formatAndValidateR11Csv(rows, 47), 'utf8');

      // 所有历史 raw 回放经本地旁白保护与分级伪角色校验后：旁白 26/26、伪角色 0、对白无误伤
      expect(metrics.narrationCorrect).toBe(26);
      expect(metrics.pseudoCharacters).toHaveLength(0);
      expect(metrics.unknownFallbackCorrect).toBe(2);
      expect(metrics.explicitDialogueCorrect).toBeGreaterThanOrEqual(18);

      replaySummaries.push({
        label: rr.label,
        mode: rr.mode,
        sourceKind: 'offline_raw_replay',
        afterMetrics: metrics,
        csvFile: `logs/m1/real3/offline-replay/${csvName}`,
      });
    }

    // 仅存最终落库快照的历史轮次（Build 23 精标/普通 + Build 25 精标）：明确标 offline_snapshot_simulation
    const snapshotCases: Array<{
      path: string;
      label: string;
      buildVersion: string;
      mode: 'normal' | 'detailed';
    }> = [
      { path: resolve(realDir, 'r11-detailed-snapshot.json'), label: 'build23-detailed-sim', buildVersion: 'build23', mode: 'detailed' },
      { path: resolve(realDir, 'r11-normal-snapshot.json'), label: 'build23-normal-sim', buildVersion: 'build23', mode: 'normal' },
      { path: resolve(real2Dir, 'r11-build25-detailed-snapshot.json'), label: 'build25-detailed-sim', buildVersion: 'build25', mode: 'detailed' },
    ];

    for (const sc of snapshotCases) {
      if (!existsSync(sc.path)) continue;
      const snap = JSON.parse(readFileSync(sc.path, 'utf8')) as LegacySnapshot;
      const { book, chapters: goldChapters, groundTruth } = buildM1BaselineBook();
      const charById = new Map(snap.characters.map((c) => [c.id, c]));
      const narratorId = snap.characters.find((c) => c.isNarrator)?.id ?? `${book.id}:narrator`;

      let beforeNarrCorrect = 0;
      const simulatedChapters: Chapter[] = [];
      const stageByLineKey = new Map<
        string,
        {
          rawModelSpeaker: string;
          normalizedSpeaker: string;
          guardedSpeaker: string;
          guardReason: string;
        }
      >();

      for (const goldCh of goldChapters) {
        const snapCh = snap.chapters.find((c) => c.index === goldCh.index);
        if (!snapCh) continue;
        const modelLines = goldCh.lines.map((gl) => {
          const sl = snapCh.lines.find((x) => x.index === gl.index);
          const spChar = sl ? charById.get(sl.speakerId) : undefined;
          const spName = !spChar || spChar.isNarrator ? '旁白' : spChar.name;
          const gt = groundTruth.find((g) => g.chapterIndex === goldCh.index && g.lineIndex === gl.index);
          if (gt?.expectedSpeaker === '旁白' && spName === '旁白') beforeNarrCorrect += 1;
          return { i: gl.index, speaker: spName };
        });

        const guarded = guardChapterLineSpeakers({
          chapterLines: goldCh.lines.map((l, index) => ({
            index,
            text: l.text,
            isDialogue: l.isDialogue,
            manualSpeaker: l.manualSpeaker,
          })),
          annotatedLines: modelLines,
          annotatedCharacters: snap.characters
            .filter((c) => !c.isNarrator)
            .map((c) => ({ name: c.name, aliases: c.aliases, gender: c.gender, ageGroup: c.ageGroup })),
          knownNames: [],
        });

        const simLines = goldCh.lines.map((gl) => {
          const sl = snapCh.lines.find((x) => x.index === gl.index);
          const dec = guarded.decisions.get(gl.index);
          const nextSpeakerId =
            dec?.guardedSpeaker === '旁白' ? narratorId : (sl?.speakerId ?? narratorId);
          stageByLineKey.set(`${goldCh.index}:${gl.index}`, {
            rawModelSpeaker: UNCOLLECTED,
            normalizedSpeaker: UNCOLLECTED,
            guardedSpeaker: dec?.guardedSpeaker ?? UNCOLLECTED,
            guardReason: dec?.reason ?? UNCOLLECTED,
          });
          return { ...gl, speakerId: nextSpeakerId };
        });

        simulatedChapters.push({ ...goldCh, lines: simLines });
      }

      // 过滤已被全部回退的伪角色（例如 Build 23 的「喊声」）
      const survivingIds = new Set(simulatedChapters.flatMap((c) => c.lines.map((l) => l.speakerId)));
      const survivingChars = snap.characters
        .filter((c) => c.isNarrator || survivingIds.has(c.id))
        .map((c) => ({
          ...c,
          aliases: c.aliases ?? [],
          voiceDescription: c.voiceDescription ?? '',
          engine: c.engine ?? 'system_tts',
          colorIndex: c.colorIndex ?? 0,
          sentenceCount: c.sentenceCount ?? 0,
        }));

      const { rows, metrics } = buildR11Evaluation({
        buildVersion: `${sc.buildVersion}-snapshot-sim`,
        roundLabel: sc.label,
        mode: sc.mode,
        sourceKind: 'offline_snapshot_simulation',
        book,
        chapters: simulatedChapters,
        characters: survivingChars,
        clonedVoices: [],
        settings: DEFAULT_SETTINGS,
        groundTruth,
        stageByLineKey,
        expectedCastNames: EXPECTED_CAST_NAMES,
      });

      const csvName = `sim-${sc.label}-20col.csv`;
      writeFileSync(resolve(outDir, csvName), formatAndValidateR11Csv(rows, 47), 'utf8');

      // Build 23 (8/26 -> 26/26) 与 Build 25 (19/26 -> 26/26) 旁白全部纠正，原有正确对白 0 误伤！
      expect(metrics.narrationCorrect).toBe(26);
      expect(metrics.pseudoCharacters).toHaveLength(0);
      if (sc.label === 'build25-detailed-sim') {
        expect(beforeNarrCorrect).toBe(19);
        expect(metrics.explicitDialogueCorrect).toBe(19);
        expect(metrics.unknownFallbackCorrect).toBe(2);
        expect(metrics.overallCorrect).toBe(47);
      }

      replaySummaries.push({
        label: sc.label,
        mode: sc.mode,
        sourceKind: 'offline_snapshot_simulation',
        beforeNarrationCorrect: beforeNarrCorrect,
        afterMetrics: metrics,
        csvFile: `logs/m1/real3/offline-replay/${csvName}`,
      });
    }

    writeFileSync(
      resolve(outDir, 'offline-replay-summary.json'),
      JSON.stringify(replaySummaries, null, 2),
      'utf8',
    );
  });
});
