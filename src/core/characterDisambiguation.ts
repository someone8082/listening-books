/**
 * 模糊人物检测与消歧核心（纯 TypeScript，无 Preact / DOM 依赖）
 *
 * 规格依据：
 * - 设计规格书 §3.4（模糊人物消歧：疑似重复、低频碎片、别名冲突）
 * - 主线交付计划 M1-2（展示依据与原句预览、受影响句数预览、不自动合并仅同名/同姓不同人）
 */

import type { Chapter, CharacterProfile, GenderTag, AgeTag } from '../types/models';

export type DisambiguationKind = 'alias_conflict' | 'suspected_duplicate' | 'low_frequency';

export interface DisambiguationExample {
  chapterIndex: number;
  chapterTitle: string;
  lineIndex: number;
  text: string;
}

export interface DisambiguationCandidate {
  /** 稳定标识（用于列表 key 与筛选） */
  id: string;
  kind: DisambiguationKind;
  kindLabel: string;
  /** 建议优先处理的目标角色（对冲突/重复对默认选句数较少者） */
  primaryCharacterId: string;
  /** 冲突/重复关联的另一角色 */
  relatedCharacterId?: string;
  /** 建议合并的目标角色（仅作界面默认预选，绝不自动合并） */
  suggestedTargetId?: string;
  /** 向读者展示的检测依据 */
  reason: string;
  /** 该角色跨全书的台词句数 */
  affectedLineCount: number;
  /** 该角色涉及的章节数 */
  affectedChapterCount: number;
  /** 原句预览（最多 3 句） */
  examples: DisambiguationExample[];
  /** 若为成对候选，展示关联角色的对比原句（最多 2 句） */
  relatedExamples?: DisambiguationExample[];
}

export interface DisambiguationImpact {
  affectedLineCount: number;
  affectedChapterCount: number;
  chapterTitles: string[];
}

const KIND_LABELS: Record<DisambiguationKind, string> = {
  alias_conflict: '别名冲突',
  suspected_duplicate: '疑似重复',
  low_frequency: '低频碎片',
};

const KIND_ORDER: Record<DisambiguationKind, number> = {
  alias_conflict: 0,
  suspected_duplicate: 1,
  low_frequency: 2,
};

/** 常见非具名/噪音说话人片段 */
const NOISE_SPEAKER_RE =
  /^(众人|人群|旁人|围观者|路人[甲乙丙丁\d]*|某人|黑影|人影|声音|画外音|广播|喇叭|系统音|机械音|脚步声|电话|回声|未知[角色人物]*|众|人|声|他|她|它|谁)$/;

/** 含标点、数字或过长短语的角色名多为分词/解析碎片 */
const FRAGMENT_SYNTAX_RE = /[\d_/:：，。！？、,.!?（）()[\]「」『』""''—…]/;

const HONORIFIC_PREFIXES = ['老', '小', '阿', '大'] as const;

const HONORIFIC_SUFFIXES = [
  '队长',
  '老师',
  '师父',
  '师傅',
  '医生',
  '大夫',
  '先生',
  '女士',
  '小姐',
  '夫人',
  '太太',
  '少爷',
  '公子',
  '姑娘',
  '警官',
  '主任',
  '教授',
  '局长',
  '经理',
  '老板',
  '掌柜',
  '大人',
  '将军',
  '同学',
  '学长',
  '学姐',
  '哥',
  '姐',
  '叔',
  '伯',
  '姨',
  '爷',
  '奶',
  '总',
  '队',
  '师',
] as const;

function normalizeName(raw: string): string {
  return raw.trim().replace(/\s+/g, '');
}

function collectNameTerms(character: CharacterProfile): string[] {
  const terms = new Set<string>();
  const main = normalizeName(character.name);
  if (main) terms.add(main);
  for (const alias of character.aliases ?? []) {
    const clean = normalizeName(alias);
    if (clean) terms.add(clean);
  }
  return [...terms];
}

/** 判断两个角色是否已被用户显式确认「保持独立」 */
export function areCharactersMarkedIndependent(
  a: Pick<CharacterProfile, 'id' | 'name' | 'independentFrom'>,
  b: Pick<CharacterProfile, 'id' | 'name' | 'independentFrom'>,
): boolean {
  const aList = a.independentFrom ?? [];
  const bList = b.independentFrom ?? [];
  const aName = normalizeName(a.name);
  const bName = normalizeName(b.name);
  return (
    aList.includes(b.id) ||
    (bName.length > 0 && aList.includes(bName)) ||
    bList.includes(a.id) ||
    (aName.length > 0 && bList.includes(aName))
  );
}

function hasExplicitGenderConflict(a?: GenderTag, b?: GenderTag): boolean {
  if (!a || !b || a === 'neutral' || b === 'neutral') return false;
  return (a === 'male' && b === 'female') || (a === 'female' && b === 'male');
}

function hasIncompatibleAge(a?: AgeTag, b?: AgeTag): boolean {
  if (!a || !b) return false;
  if (a === 'child' && (b === 'middle' || b === 'elder')) return true;
  if (b === 'child' && (a === 'middle' || a === 'elder')) return true;
  if (a === 'teen' && b === 'elder') return true;
  if (b === 'teen' && a === 'elder') return true;
  return false;
}

interface NameDescriptor {
  raw: string;
  isHonorificVariant: boolean;
  surnameHint?: string;
  givenTailHint?: string;
  coreName?: string;
}

function parseNameDescriptor(rawInput: string): NameDescriptor {
  const raw = normalizeName(rawInput);
  if (!raw) return { raw, isHonorificVariant: false };

  // 1) 前缀称呼：老林 / 阿沉 / 小满
  for (const prefix of HONORIFIC_PREFIXES) {
    if (raw.startsWith(prefix) && raw.length >= 2 && raw.length <= 3) {
      const rest = raw.slice(prefix.length);
      return {
        raw,
        isHonorificVariant: true,
        surnameHint: rest.length === 1 ? rest : undefined,
        givenTailHint: rest,
        coreName: rest,
      };
    }
  }

  // 2) 后缀称呼：顾队 / 林伯 / 晚姐 / 顾先生
  for (const suffix of HONORIFIC_SUFFIXES) {
    if (raw.endsWith(suffix) && raw.length > suffix.length) {
      const stem = raw.slice(0, raw.length - suffix.length);
      if (stem.length >= 1 && stem.length <= 2) {
        return {
          raw,
          isHonorificVariant: true,
          surnameHint: stem.length === 1 ? stem : stem[0],
          givenTailHint: stem,
          coreName: stem,
        };
      }
    }
  }

  // 3) 常规中文姓名（2~3 字）
  if (/^[\u4e00-\u9fff]{2,3}$/.test(raw)) {
    return {
      raw,
      isHonorificVariant: false,
      surnameHint: raw[0],
      givenTailHint: raw.slice(1),
      coreName: raw,
    };
  }

  return { raw, isHonorificVariant: false, coreName: raw };
}

/**
 * 判断两个非旁白角色名是否构成疑似重复变体：
 * - 明确男女冲突绝不判疑似重复（例如「林晚(女)」与「林伯(男)」同姓不同人）
 * - 明显跨代年龄冲突不触发同姓称呼变体（例如「周明(中年)」与「周小满(童年)」）
 * - 仅匹配强称呼/简称关系（如 顾沉↔顾队/阿沉、林晚↔晚姐、林伯↔老林、林晚↔林晚晴）
 */
function matchSuspectedDuplicateReason(a: CharacterProfile, b: CharacterProfile): string | null {
  if (hasExplicitGenderConflict(a.gender, b.gender)) return null;

  const na = normalizeName(a.name);
  const nb = normalizeName(b.name);
  if (!na || !nb || na === nb) return null;

  // 1) 包含关系（较短名至少 2 字，且不含明显跨代冲突）
  if (!hasIncompatibleAge(a.ageGroup, b.ageGroup)) {
    if (na.length >= 2 && nb.includes(na)) {
      return `「${na}」为「${nb}」的名称包含简称，疑似指向同一人物`;
    }
    if (nb.length >= 2 && na.includes(nb)) {
      return `「${nb}」为「${na}」的名称包含简称，疑似指向同一人物`;
    }
  }

  // 2) 称呼/职务/昵称变体（至少一方为称呼变体，避免把任意两个同姓全名误判为重复）
  const da = parseNameDescriptor(na);
  const db = parseNameDescriptor(nb);
  if (!da.isHonorificVariant && !db.isHonorificVariant) return null;
  if (hasIncompatibleAge(a.ageGroup, b.ageGroup)) return null;

  // 2a) 一方全名 + 另一方称呼变体命中其名尾或姓氏（如 顾沉↔阿沉、顾沉↔顾队、林晚↔晚姐）
  const matchFullAndVariant = (full: NameDescriptor, variant: NameDescriptor): string | null => {
    if (full.isHonorificVariant || !variant.isHonorificVariant) return null;
    // 命中名尾（如 顾沉 -> 阿沉 / 晚姐 -> 林晚）
    if (
      full.givenTailHint &&
      variant.givenTailHint &&
      (full.givenTailHint === variant.givenTailHint ||
        (full.givenTailHint.length >= 2 && full.givenTailHint.endsWith(variant.givenTailHint)))
    ) {
      return `「${variant.raw}」疑似为「${full.raw}」的昵称/称呼变体`;
    }
    // 命中姓氏 + 职务/称谓（如 顾沉 -> 顾队 / 顾先生 / 老顾）
    if (full.surnameHint && variant.surnameHint && full.surnameHint === variant.surnameHint) {
      return `「${variant.raw}」疑似为「${full.raw}」的姓氏/职务称呼变体`;
    }
    return null;
  };

  const fullVsVariant = matchFullAndVariant(da, db) ?? matchFullAndVariant(db, da);
  if (fullVsVariant) return fullVsVariant;

  // 2b) 双方都是称呼变体且共享同一姓氏核心（如 林伯 ↔ 老林）
  if (
    da.isHonorificVariant &&
    db.isHonorificVariant &&
    da.surnameHint &&
    db.surnameHint &&
    da.surnameHint === db.surnameHint
  ) {
    return `「${da.raw}」与「${db.raw}」均为同姓「${da.surnameHint}」的称呼变体，疑似同一人物`;
  }

  return null;
}

interface CharacterLineStats {
  lineCount: number;
  chapterIndices: Set<number>;
  examples: DisambiguationExample[];
}

function buildLineStats(chapters: readonly Chapter[]): Map<string, CharacterLineStats> {
  const map = new Map<string, CharacterLineStats>();
  for (const chapter of chapters) {
    for (const line of chapter.lines) {
      const sp = line.speakerId;
      if (!sp) continue;
      let stat = map.get(sp);
      if (!stat) {
        stat = { lineCount: 0, chapterIndices: new Set(), examples: [] };
        map.set(sp, stat);
      }
      stat.lineCount += 1;
      stat.chapterIndices.add(chapter.index);
      if (stat.examples.length < 3 && line.text.trim()) {
        stat.examples.push({
          chapterIndex: chapter.index,
          chapterTitle: chapter.title,
          lineIndex: line.index,
          text: line.text.trim(),
        });
      }
    }
  }
  return map;
}

function pickPrimaryAndRelated(
  a: CharacterProfile,
  b: CharacterProfile,
  stats: Map<string, CharacterLineStats>,
): { primary: CharacterProfile; related: CharacterProfile } {
  const countA = stats.get(a.id)?.lineCount ?? a.sentenceCount;
  const countB = stats.get(b.id)?.lineCount ?? b.sentenceCount;
  if (countA !== countB) {
    return countA < countB ? { primary: a, related: b } : { primary: b, related: a };
  }
  if (Boolean(a.manualVoice) !== Boolean(b.manualVoice)) {
    return a.manualVoice ? { primary: b, related: a } : { primary: a, related: b };
  }
  return { primary: b, related: a };
}

function isFragmentOrNoiseName(name: string): boolean {
  const clean = normalizeName(name);
  if (!clean) return true;
  if (clean.length === 1 || clean.length >= 8) return true;
  if (NOISE_SPEAKER_RE.test(clean)) return true;
  if (FRAGMENT_SYNTAX_RE.test(clean)) return true;
  return false;
}

/** 预览某角色被合并或归入旁白时的跨章节台词影响范围 */
export function previewDisambiguationImpact(
  chapters: readonly Chapter[],
  characterId: string,
): DisambiguationImpact {
  let affectedLineCount = 0;
  const chapterTitles: string[] = [];
  for (const chapter of chapters) {
    let chapterHits = 0;
    for (const line of chapter.lines) {
      if (line.speakerId === characterId) chapterHits += 1;
    }
    if (chapterHits > 0) {
      affectedLineCount += chapterHits;
      chapterTitles.push(`第 ${chapter.index + 1} 章《${chapter.title}》(${chapterHits} 句)`);
    }
  }
  return {
    affectedLineCount,
    affectedChapterCount: chapterTitles.length,
    chapterTitles,
  };
}

/**
 * 扫描全书角色与章节，生成待用户集中确认的模糊人物清单。
 *
 * 原则：
 * - 只提出检测依据与原句预览，绝不自动合并角色；
 * - 用户已显式确认保持独立（`independentFrom` / `disambiguationConfirmed`）的项目不再重复打扰。
 */
export function detectDisambiguationCandidates(
  characters: readonly CharacterProfile[],
  chapters: readonly Chapter[],
): DisambiguationCandidate[] {
  const nonNarrators = characters.filter((c) => !c.isNarrator);
  if (nonNarrators.length === 0) return [];

  const stats = buildLineStats(chapters);
  const candidates: DisambiguationCandidate[] = [];
  const pairedKeys = new Set<string>();
  const pairedPrimaryIds = new Set<string>();

  const pairKey = (id1: string, id2: string): string =>
    id1 < id2 ? `${id1}::${id2}` : `${id2}::${id1}`;

  // 1) 别名冲突 & 完全重名
  for (let i = 0; i < nonNarrators.length; i += 1) {
    for (let j = i + 1; j < nonNarrators.length; j += 1) {
      const a = nonNarrators[i];
      const b = nonNarrators[j];
      if (areCharactersMarkedIndependent(a, b)) continue;

      const termsA = collectNameTerms(a);
      const termsB = new Set(collectNameTerms(b));
      const shared = termsA.filter((t) => termsB.has(t));
      if (shared.length === 0) continue;

      const { primary, related } = pickPrimaryAndRelated(a, b, stats);
      const pStat = stats.get(primary.id);
      const rStat = stats.get(related.id);
      const sameMainName = normalizeName(primary.name) === normalizeName(related.name);
      const reason = sameMainName
        ? `存在两条同名角色「${primary.name}」，请核对原句决定合并或保持独立（系统不自动合并同名角色）`
        : `「${primary.name}」与「${related.name}」存在别名/称呼冲突（重叠：${shared.join('、')}）`;

      const pk = pairKey(a.id, b.id);
      pairedKeys.add(pk);
      pairedPrimaryIds.add(primary.id);
      candidates.push({
        id: `alias:${pk}`,
        kind: 'alias_conflict',
        kindLabel: KIND_LABELS.alias_conflict,
        primaryCharacterId: primary.id,
        relatedCharacterId: related.id,
        suggestedTargetId: related.id,
        reason,
        affectedLineCount: pStat?.lineCount ?? primary.sentenceCount,
        affectedChapterCount: pStat?.chapterIndices.size ?? 0,
        examples: pStat?.examples ?? [],
        relatedExamples: (rStat?.examples ?? []).slice(0, 2),
      });
    }
  }

  // 2) 疑似重复角色（名称包含 / 称呼变体）
  for (let i = 0; i < nonNarrators.length; i += 1) {
    for (let j = i + 1; j < nonNarrators.length; j += 1) {
      const a = nonNarrators[i];
      const b = nonNarrators[j];
      const pk = pairKey(a.id, b.id);
      if (pairedKeys.has(pk) || areCharactersMarkedIndependent(a, b)) continue;

      const dupReason = matchSuspectedDuplicateReason(a, b);
      if (!dupReason) continue;

      const { primary, related } = pickPrimaryAndRelated(a, b, stats);
      const pStat = stats.get(primary.id);
      const rStat = stats.get(related.id);
      pairedKeys.add(pk);
      pairedPrimaryIds.add(primary.id);
      candidates.push({
        id: `dup:${pk}`,
        kind: 'suspected_duplicate',
        kindLabel: KIND_LABELS.suspected_duplicate,
        primaryCharacterId: primary.id,
        relatedCharacterId: related.id,
        suggestedTargetId: related.id,
        reason: dupReason,
        affectedLineCount: pStat?.lineCount ?? primary.sentenceCount,
        affectedChapterCount: pStat?.chapterIndices.size ?? 0,
        examples: pStat?.examples ?? [],
        relatedExamples: (rStat?.examples ?? []).slice(0, 2),
      });
    }
  }

  // 3) 低频碎片 / 非具名噪音说话人
  for (const c of nonNarrators) {
    if (c.disambiguationConfirmed) continue;
    if (pairedPrimaryIds.has(c.id)) continue;

    const stat = stats.get(c.id);
    const lineCount = stat?.lineCount ?? c.sentenceCount;
    const isNoise = isFragmentOrNoiseName(c.name);
    if (!isNoise && lineCount > 2) continue;

    const reason = isNoise
      ? `「${c.name}」疑似分词碎片或非具名声源（共 ${lineCount} 句），建议归入旁白或合并至具体说话人`
      : lineCount === 0
        ? `「${c.name}」当前无归属台词（0 句），可清理归入旁白或确认保持独立`
        : `「${c.name}」全书仅出现 ${lineCount} 句，疑似低频配角或临时称呼，请核对原句后处理`;

    candidates.push({
      id: `low:${c.id}`,
      kind: 'low_frequency',
      kindLabel: KIND_LABELS.low_frequency,
      primaryCharacterId: c.id,
      reason,
      affectedLineCount: lineCount,
      affectedChapterCount: stat?.chapterIndices.size ?? 0,
      examples: stat?.examples ?? [],
    });
  }

  candidates.sort((a, b) => {
    const orderDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (orderDiff !== 0) return orderDiff;
    if (b.affectedLineCount !== a.affectedLineCount) return b.affectedLineCount - a.affectedLineCount;
    return a.id.localeCompare(b.id);
  });

  return candidates;
}
