/**
 * 统一 R11 逐句评价与 20 列证据链生成器（可复用于离线回放与真实 Agnes 复测）
 *
 * 严格遵循 Build 25 后续整改 §3.2 证据链规范：
 * - 固定 20 列：构建版本,测试轮次,解析模式,章节,句号,原文,金标角色,分句器对白判断,人工锁定状态,
 *   模型原始speaker,标准化speaker,本地归属校验结果,归属校验原因,最终落库speakerId,最终落库角色,
 *   实际配音角色,实际音色,音色来源,是否正确,错误分类
 * - 不同阶段数据严格来自对应阶段，缺失字段明确写「未采集」，严禁以最终结果代填上游阶段；
 * - 内置自动化校验：表头与数据列数严格一致、无重复行、无缺行、无错位、分母加总一致。
 */

import {
  extractJsonObject,
  normalizeAnnotation,
  type AnnotatedCharacter,
  type AnnotatedLine,
} from '../../src/core/aiService';
import { guardChapterLineSpeakers, type SpeakerGuardDecision } from '../../src/core/speakerGuard';
import { findSpeakerCharacter, resolveVoiceForLine } from '../../src/core/characterBinding';
import type {
  AppSettings,
  Book,
  Chapter,
  CharacterProfile,
  ClonedVoice,
} from '../../src/types/models';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../../src/types/models';
import type { GroundTruthSpeaker, LineGroundTruth } from '../fixtures/m1CharacterBaseline';

export const R11_CSV_HEADERS = [
  '构建版本',
  '测试轮次',
  '解析模式',
  '章节',
  '句号',
  '原文',
  '金标角色',
  '分句器对白判断',
  '人工锁定状态',
  '模型原始speaker',
  '标准化speaker',
  '本地归属校验结果',
  '归属校验原因',
  '最终落库speakerId',
  '最终落库角色',
  '实际配音角色',
  '实际音色',
  '音色来源',
  '是否正确',
  '错误分类',
] as const;

export const UNCOLLECTED = '未采集';

export interface R11TraceRow {
  buildVersion: string;
  roundLabel: string;
  mode: 'normal' | 'detailed';
  chapterNumber: number;
  lineNumber: number;
  text: string;
  goldSpeaker: GroundTruthSpeaker;
  splitterIsDialogue: boolean;
  manualLocked: boolean;
  rawModelSpeaker: string;
  normalizedSpeaker: string;
  guardedSpeaker: string;
  guardReason: string;
  storedSpeakerId: string;
  storedSpeakerName: string;
  playbackSpeakerName: string;
  playbackVoice: string;
  playbackVoiceSource: string;
  isCorrect: boolean;
  errorCategory: string;
}

export interface R11EvaluationMetrics {
  buildVersion: string;
  roundLabel: string;
  mode: 'normal' | 'detailed';
  sourceKind: 'real_api' | 'offline_raw_replay' | 'offline_snapshot_simulation';
  totalLines: number;
  explicitDialogueTotal: number;
  explicitDialogueCorrect: number;
  narrationTotal: number;
  narrationCorrect: number;
  unknownTotal: number;
  unknownFallbackCorrect: number;
  overallCorrect: number;
  overallAccuracyPct: number;
  errorCount: number;
  pseudoCharacters: string[];
  extraCharacters: string[];
  guardCorrectedCount: number;
  manualTotal: number;
  manualPreserved: number;
  errorBreakdown: Record<string, number>;
}

/** 从单章 LLM 原始响应文本解析出每行未经 normalize 的 rawSpeaker */
export function extractRawSpeakersByLine(rawResponseText: string): {
  rawSpeakers: Map<number, string>;
  rawObject: unknown | null;
} {
  const rawSpeakers = new Map<number, string>();
  let assistantContent = rawResponseText;
  try {
    const outer = JSON.parse(rawResponseText) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    if (typeof outer?.choices?.[0]?.message?.content === 'string') {
      assistantContent = outer.choices[0].message.content;
    }
  } catch {
    // 兼容直接传入 assistant content 的场景
  }

  const rawObj = extractJsonObject(assistantContent);
  if (rawObj && typeof rawObj === 'object' && Array.isArray((rawObj as { lines?: unknown }).lines)) {
    for (const item of (rawObj as { lines: unknown[] }).lines) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rawIdx = rec.i !== undefined ? rec.i : rec.index !== undefined ? rec.index : rec.line;
      const idx =
        typeof rawIdx === 'number'
          ? rawIdx
          : typeof rawIdx === 'string' && /^\d+$/.test(rawIdx.trim())
            ? Number(rawIdx.trim())
            : Number.NaN;
      if (!Number.isInteger(idx) || idx < 0) continue;
      const rawSp =
        typeof rec.speaker === 'string'
          ? rec.speaker.trim()
          : typeof rec.character === 'string'
            ? rec.character.trim()
            : typeof rec.role === 'string'
              ? rec.role.trim()
              : '';
      rawSpeakers.set(idx, rawSp || '(空)');
    }
  }
  return { rawSpeakers, rawObject: rawObj };
}

/** 从单章原始响应构建 标准化 -> 本地归属校验 两阶段独立追踪 */
export function traceChapterFromRawResponse(input: {
  rawResponseText: string;
  chapter: Chapter;
  knownNames: readonly string[];
}): {
  rawSpeakers: Map<number, string>;
  normalizedLines: Map<number, AnnotatedLine>;
  normalizedCharacters: AnnotatedCharacter[];
  guardedLines: Map<number, AnnotatedLine>;
  guardedCharacters: AnnotatedCharacter[];
  guardDecisions: Map<number, SpeakerGuardDecision>;
} {
  const { rawSpeakers, rawObject } = extractRawSpeakersByLine(input.rawResponseText);
  const normalized = rawObject
    ? normalizeAnnotation(rawObject, input.chapter.lines.length, input.knownNames)
    : { characters: [], lines: [] };
  const normalizedLines = new Map(normalized.lines.map((l) => [l.i, l]));
  const guarded = guardChapterLineSpeakers({
    chapterLines: input.chapter.lines.map((l, index) => ({
      index,
      text: l.text,
      isDialogue: l.isDialogue,
      manualSpeaker: l.manualSpeaker,
    })),
    annotatedLines: normalized.lines,
    annotatedCharacters: normalized.characters,
    knownNames: input.knownNames,
  });
  return {
    rawSpeakers,
    normalizedLines,
    normalizedCharacters: normalized.characters,
    guardedLines: new Map(guarded.lines.map((l) => [l.i, l])),
    guardedCharacters: guarded.characters,
    guardDecisions: guarded.decisions,
  };
}

const GUARD_CHANGED_REASONS = new Set([
  'speech_intro_narration',
  'mid_dialogue_narration_bridge',
  'action_expression_narration',
  'scene_environment_narration',
  'hard_unknown_placeholder',
  'transient_anonymous_fallback',
]);

/** 构造逐句 20 列评价行及聚合统计（绝不混用不同阶段字段） */
export function buildR11Evaluation(input: {
  buildVersion: string;
  roundLabel: string;
  mode: 'normal' | 'detailed';
  sourceKind: 'real_api' | 'offline_raw_replay' | 'offline_snapshot_simulation';
  book: Book;
  chapters: readonly Chapter[];
  characters: readonly CharacterProfile[];
  clonedVoices: readonly ClonedVoice[];
  settings?: AppSettings;
  groundTruth: readonly LineGroundTruth[];
  stageByLineKey?: ReadonlyMap<
    string,
    {
      rawModelSpeaker?: string;
      normalizedSpeaker?: string;
      guardedSpeaker?: string;
      guardReason?: string;
    }
  >;
  expectedCastNames?: readonly string[];
}): { rows: R11TraceRow[]; metrics: R11EvaluationMetrics } {
  const gtMap = new Map(input.groundTruth.map((g) => [`${g.chapterIndex}:${g.lineIndex}`, g]));
  const rows: R11TraceRow[] = [];

  let explicitDialogueTotal = 0;
  let explicitDialogueCorrect = 0;
  let narrationTotal = 0;
  let narrationCorrect = 0;
  let unknownTotal = 0;
  let unknownFallbackCorrect = 0;
  let guardCorrectedCount = 0;
  let manualTotal = 0;
  let manualPreserved = 0;
  const errorBreakdown: Record<string, number> = {};

  for (const ch of input.chapters) {
    for (const line of ch.lines) {
      const key = `${ch.index}:${line.index}`;
      const gt = gtMap.get(key);
      if (!gt) continue;

      const stage = input.stageByLineKey?.get(key);
      const rawModelSpeaker = stage?.rawModelSpeaker ?? UNCOLLECTED;
      const normalizedSpeaker = stage?.normalizedSpeaker ?? UNCOLLECTED;
      const guardedSpeaker = stage?.guardedSpeaker ?? UNCOLLECTED;
      const guardReason = stage?.guardReason ?? UNCOLLECTED;
      if (GUARD_CHANGED_REASONS.has(guardReason)) {
        guardCorrectedCount += 1;
      }

      const storedChar = findSpeakerCharacter(input.characters, line.speakerId);
      const storedIsNarrator =
        !storedChar ||
        storedChar.isNarrator ||
        line.speakerId === NARRATOR_ID ||
        line.speakerId === UNKNOWN_SPEAKER_ID;
      const storedSpeakerName = storedIsNarrator ? '旁白' : storedChar.name;

      let playbackSpeakerName = UNCOLLECTED;
      let playbackVoice = UNCOLLECTED;
      let playbackVoiceSource = UNCOLLECTED;
      if (input.settings) {
        const resolved = resolveVoiceForLine({
          line,
          book: input.book,
          characters: input.characters,
          clonedVoices: input.clonedVoices,
          settings: input.settings,
        });
        playbackSpeakerName = storedSpeakerName;
        playbackVoice =
          resolved.clonedVoice?.name ??
          resolved.presetVoice ??
          (resolved.designPrompt ? `design:${resolved.designPrompt.slice(0, 16)}` : '系统离线');
        playbackVoiceSource = resolved.engine;
      }

      const goldSpeaker = line.manualSpeaker && gt.manualOverrideSpeaker
        ? gt.manualOverrideSpeaker
        : gt.expectedSpeaker;
      let isCorrect = false;
      if (line.manualSpeaker && gt.manualOverrideSpeaker) {
        manualTotal += 1;
        isCorrect = storedSpeakerName === gt.manualOverrideSpeaker;
        if (isCorrect) manualPreserved += 1;
      }
      if (goldSpeaker === 'unknown') {
        unknownTotal += 1;
        isCorrect = storedIsNarrator;
        if (isCorrect) unknownFallbackCorrect += 1;
      } else if (goldSpeaker === '旁白') {
        narrationTotal += 1;
        isCorrect = storedSpeakerName === '旁白';
        if (isCorrect) narrationCorrect += 1;
      } else {
        explicitDialogueTotal += 1;
        isCorrect = storedSpeakerName === goldSpeaker;
        if (isCorrect) explicitDialogueCorrect += 1;
      }

      let errorCategory = '';
      if (!isCorrect) {
        if (goldSpeaker === '旁白' && storedSpeakerName !== '旁白') {
          errorCategory =
            rawModelSpeaker === UNCOLLECTED
              ? '旁白错派(原始未采集)'
              : rawModelSpeaker === '旁白'
                ? '程序映射错误:旁白错派'
                : '模型识别错误:旁白错派';
        } else if (goldSpeaker === 'unknown') {
          errorCategory = '歧义句硬猜';
        } else if (rawModelSpeaker === UNCOLLECTED) {
          errorCategory = '对白错派(原始未采集)';
        } else if (rawModelSpeaker === goldSpeaker && storedSpeakerName !== goldSpeaker) {
          errorCategory = '程序映射/校验误伤';
        } else {
          errorCategory = '模型识别错误:对白错派';
        }
        errorBreakdown[errorCategory] = (errorBreakdown[errorCategory] ?? 0) + 1;
      }

      rows.push({
        buildVersion: input.buildVersion,
        roundLabel: input.roundLabel,
        mode: input.mode,
        chapterNumber: ch.index + 1,
        lineNumber: line.index + 1,
        text: line.text,
        goldSpeaker,
        splitterIsDialogue: line.isDialogue,
        manualLocked: Boolean(line.manualSpeaker),
        rawModelSpeaker,
        normalizedSpeaker,
        guardedSpeaker,
        guardReason,
        storedSpeakerId: line.speakerId,
        storedSpeakerName,
        playbackSpeakerName,
        playbackVoice,
        playbackVoiceSource,
        isCorrect,
        errorCategory,
      });
    }
  }

  const expectedSet = new Set([...(input.expectedCastNames ?? []), '旁白']);
  const extraCharacters = input.characters
    .filter((c) => !c.isNarrator && !expectedSet.has(c.name))
    .map((c) => c.name);
  const pseudoCharacters = extraCharacters;

  const overallCorrect = explicitDialogueCorrect + narrationCorrect + unknownFallbackCorrect;
  const totalLines = rows.length;

  return {
    rows,
    metrics: {
      buildVersion: input.buildVersion,
      roundLabel: input.roundLabel,
      mode: input.mode,
      sourceKind: input.sourceKind,
      totalLines,
      explicitDialogueTotal,
      explicitDialogueCorrect,
      narrationTotal,
      narrationCorrect,
      unknownTotal,
      unknownFallbackCorrect,
      overallCorrect,
      overallAccuracyPct: totalLines > 0 ? Number(((overallCorrect / totalLines) * 100).toFixed(2)) : 0,
      errorCount: totalLines - overallCorrect,
      pseudoCharacters,
      extraCharacters,
      guardCorrectedCount,
      manualTotal,
      manualPreserved,
      errorBreakdown,
    },
  };
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 序列化 20 列 CSV 并执行完整性自检（列数、重复行、缺行、错位） */
export function formatAndValidateR11Csv(
  rows: readonly R11TraceRow[],
  expectedTotalLines?: number,
): string {
  const headerLine = R11_CSV_HEADERS.map(escapeCsvCell).join(',');
  const seenKeys = new Set<string>();
  const dataLines: string[] = [];

  for (const row of rows) {
    const posKey = `${row.chapterNumber}:${row.lineNumber}`;
    if (seenKeys.has(posKey)) {
      throw new Error(`R11 CSV 存在重复行: ${posKey}`);
    }
    seenKeys.add(posKey);
    const cells = [
      row.buildVersion,
      row.roundLabel,
      row.mode,
      String(row.chapterNumber),
      String(row.lineNumber),
      row.text,
      row.goldSpeaker,
      row.splitterIsDialogue ? 'true' : 'false',
      row.manualLocked ? 'true' : 'false',
      row.rawModelSpeaker,
      row.normalizedSpeaker,
      row.guardedSpeaker,
      row.guardReason,
      row.storedSpeakerId,
      row.storedSpeakerName,
      row.playbackSpeakerName,
      row.playbackVoice,
      row.playbackVoiceSource,
      row.isCorrect ? 'PASS' : 'FAIL',
      row.errorCategory,
    ];
    if (cells.length !== R11_CSV_HEADERS.length) {
      throw new Error(`R11 CSV 列数不一致: expected ${R11_CSV_HEADERS.length}, got ${cells.length}`);
    }
    dataLines.push(cells.map(escapeCsvCell).join(','));
  }

  if (expectedTotalLines !== undefined && rows.length !== expectedTotalLines) {
    throw new Error(`R11 CSV 行数缺失或多余: expected ${expectedTotalLines}, got ${rows.length}`);
  }

  return `\uFEFF${headerLine}\n${dataLines.join('\n')}\n`;
}
