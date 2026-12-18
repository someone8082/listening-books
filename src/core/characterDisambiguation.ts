/**
 * 模糊人物检测与消歧核心（纯 TypeScript，无 Preact / DOM 依赖）
 *
 * 规格依据：
 * - 设计规格书 §3.4（模糊人物消歧：疑似重复、低频碎片、别名冲突）
 * - 主线交付计划 M1-2（展示依据与原句预览、受影响句数预览、不自动合并仅同名/同姓不同人）
 */

import type { Chapter, CharacterProfile, GenderTag, AgeTag } from '../types/models';
import { nowMs, recordPerfSpan } from './perfMonitor';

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

interface IndexedCharacter {
  idx: number;
  profile: CharacterProfile;
  normName: string;
  terms: string[];
  termSet: Set<string>;
  independentSet: Set<string>;
  descriptor: NameDescriptor;
}

function areIndexedIndependent(a: IndexedCharacter, b: IndexedCharacter): boolean {
  return (
    a.independentSet.has(b.profile.id) ||
    (b.normName.length > 0 && a.independentSet.has(b.normName)) ||
    b.independentSet.has(a.profile.id) ||
    (a.normName.length > 0 && b.independentSet.has(a.normName))
  );
}

function matchIndexedSuspectedDuplicateReason(
  a: IndexedCharacter,
  b: IndexedCharacter,
): string | null {
  if (hasExplicitGenderConflict(a.profile.gender, b.profile.gender)) return null;

  const na = a.normName;
  const nb = b.normName;
  if (!na || !nb || na === nb) return null;

  if (!hasIncompatibleAge(a.profile.ageGroup, b.profile.ageGroup)) {
    if (na.length >= 2 && nb.includes(na)) {
      return `「${na}」为「${nb}」的名称包含简称，疑似指向同一人物`;
    }
    if (nb.length >= 2 && na.includes(nb)) {
      return `「${nb}」为「${na}」的名称包含简称，疑似指向同一人物`;
    }
  }

  const da = a.descriptor;
  const db = b.descriptor;
  if (!da.isHonorificVariant && !db.isHonorificVariant) return null;
  if (hasIncompatibleAge(a.profile.ageGroup, b.profile.ageGroup)) return null;

  const matchFullAndVariant = (full: NameDescriptor, variant: NameDescriptor): string | null => {
    if (full.isHonorificVariant || !variant.isHonorificVariant) return null;
    if (
      full.givenTailHint &&
      variant.givenTailHint &&
      (full.givenTailHint === variant.givenTailHint ||
        (full.givenTailHint.length >= 2 && full.givenTailHint.endsWith(variant.givenTailHint)))
    ) {
      return `「${variant.raw}」疑似为「${full.raw}」的昵称/称呼变体`;
    }
    if (full.surnameHint && variant.surnameHint && full.surnameHint === variant.surnameHint) {
      return `「${variant.raw}」疑似为「${full.raw}」的姓氏/职务称呼变体`;
    }
    return null;
  };

  const fullVsVariant = matchFullAndVariant(da, db) ?? matchFullAndVariant(db, da);
  if (fullVsVariant) return fullVsVariant;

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

/**
 * 扫描全书角色与章节，生成待用户集中确认的模糊人物清单（RC2 预索引优化版）。
 *
 * 原则：
 * - 使用名称/别名倒排索引、二字子串索引与姓氏/尾名分桶，在 500+ 角色规模下消除 O(N^2) 重复集合分配；
 * - 只提出检测依据与原句预览，绝不自动合并角色；
 * - 用户已显式确认保持独立（`independentFrom` / `disambiguationConfirmed`）的项目不再重复打扰。
 */
export function detectDisambiguationCandidates(
  characters: readonly CharacterProfile[],
  chapters: readonly Chapter[],
): DisambiguationCandidate[] {
  const t0 = nowMs();
  const nonNarrators = characters.filter((c) => !c.isNarrator);
  if (nonNarrators.length === 0) return [];

  const stats = buildLineStats(chapters);
  const indexed: IndexedCharacter[] = nonNarrators.map((profile, idx) => {
    const normName = normalizeName(profile.name);
    const terms = collectNameTerms(profile);
    return {
      idx,
      profile,
      normName,
      terms,
      termSet: new Set(terms),
      independentSet: new Set(profile.independentFrom ?? []),
      descriptor: parseNameDescriptor(normName),
    };
  });

  const candidates: DisambiguationCandidate[] = [];
  const pairedKeys = new Set<string>();
  const pairedPrimaryIds = new Set<string>();

  const pairKey = (id1: string, id2: string): string =>
    id1 < id2 ? `${id1}::${id2}` : `${id2}::${id1}`;

  const addBucket = (map: Map<string, number[]>, key: string | undefined, idx: number): void => {
    if (!key) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(idx);
  };

  // 1) 别名冲突 & 完全重名（通过规范化名称/别名倒排索引，仅比对实际共享词条的角色对）
  const termBuckets = new Map<string, number[]>();
  for (const item of indexed) {
    for (const term of item.terms) {
      addBucket(termBuckets, term, item.idx);
    }
  }
  const aliasPairsChecked = new Set<string>();
  for (const bucket of termBuckets.values()) {
    if (bucket.length < 2) continue;
    for (let bi = 0; bi < bucket.length; bi += 1) {
      for (let bj = bi + 1; bj < bucket.length; bj += 1) {
        const ia = indexed[bucket[bi]];
        const ib = indexed[bucket[bj]];
        const pk = pairKey(ia.profile.id, ib.profile.id);
        if (aliasPairsChecked.has(pk)) continue;
        aliasPairsChecked.add(pk);
        if (areIndexedIndependent(ia, ib)) continue;

        const shared = ia.terms.filter((t) => ib.termSet.has(t));
        if (shared.length === 0) continue;

        const { primary, related } = pickPrimaryAndRelated(ia.profile, ib.profile, stats);
        const pStat = stats.get(primary.id);
        const rStat = stats.get(related.id);
        const sameMainName = normalizeName(primary.name) === normalizeName(related.name);
        const reason = sameMainName
          ? `存在两条同名角色「${primary.name}」，请核对原句决定合并或保持独立（系统不自动合并同名角色）`
          : `「${primary.name}」与「${related.name}」存在别名/称呼冲突（重叠：${shared.join('、')}）`;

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
  }

  // 2) 疑似重复角色（二字子串索引 + 姓氏/名尾分桶，仅对候选桶内角色对调用匹配函数）
  const bigramBuckets = new Map<string, number[]>();
  const surnameBuckets = new Map<string, number[]>();
  const tailBuckets = new Map<string, number[]>();
  for (const item of indexed) {
    const n = item.normName;
    if (n.length >= 2) {
      const seenBigrams = new Set<string>();
      for (let pos = 0; pos <= n.length - 2; pos += 1) {
        const bg = n.slice(pos, pos + 2);
        if (seenBigrams.has(bg)) continue;
        seenBigrams.add(bg);
        addBucket(bigramBuckets, bg, item.idx);
      }
    }
    const d = item.descriptor;
    addBucket(surnameBuckets, d.surnameHint, item.idx);
    if (d.givenTailHint) {
      addBucket(tailBuckets, d.givenTailHint, item.idx);
      if (d.givenTailHint.length >= 2) {
        addBucket(tailBuckets, d.givenTailHint.slice(-1), item.idx);
      }
    }
  }

  const dupPairsChecked = new Set<string>();
  const checkDupPair = (ia: IndexedCharacter, ib: IndexedCharacter): void => {
    if (ia.idx === ib.idx) return;
    const pk = pairKey(ia.profile.id, ib.profile.id);
    if (pairedKeys.has(pk) || dupPairsChecked.has(pk)) return;
    dupPairsChecked.add(pk);
    if (areIndexedIndependent(ia, ib)) return;

    const dupReason = matchIndexedSuspectedDuplicateReason(ia, ib);
    if (!dupReason) return;

    const { primary, related } = pickPrimaryAndRelated(ia.profile, ib.profile, stats);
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
  };

  for (const item of indexed) {
    // 2a) 包含关系：短名 na (len>=2) 若为 nb 的子串，nb 必定包含 na 的前 2 个字符
    if (item.normName.length >= 2) {
      const hits = bigramBuckets.get(item.normName.slice(0, 2));
      if (hits) {
        for (const otherIdx of hits) {
          if (otherIdx !== item.idx) checkDupPair(item, indexed[otherIdx]);
        }
      }
    }
    // 2b) 称呼变体：仅需与共享姓氏提示或尾名提示的桶内角色比对
    if (item.descriptor.isHonorificVariant) {
      if (item.descriptor.surnameHint) {
        const hits = surnameBuckets.get(item.descriptor.surnameHint);
        if (hits) {
          for (const otherIdx of hits) {
            if (otherIdx !== item.idx) checkDupPair(item, indexed[otherIdx]);
          }
        }
      }
      if (item.descriptor.givenTailHint) {
        const hits = tailBuckets.get(item.descriptor.givenTailHint);
        if (hits) {
          for (const otherIdx of hits) {
            if (otherIdx !== item.idx) checkDupPair(item, indexed[otherIdx]);
          }
        }
      }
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

  recordPerfSpan('disambiguation', 'detectDisambiguationCandidates', nowMs() - t0, {
    characters: nonNarrators.length,
    candidates: candidates.length,
  });
  return candidates;
}
