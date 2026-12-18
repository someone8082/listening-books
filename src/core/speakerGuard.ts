/**
 * 本地说话人归属校验与伪角色分类（纯 TypeScript，无 Preact / DOM 依赖）
 *
 * 设计目标：
 * 1. 解决精标/普通解析中模型将「引号外叙述（说话引导句、动作/神态描写、环境描写）」错派给句中人名的问题；
 * 2. 绝不简单将所有 isDialogue=false 强制归旁白——完整保留无引号对白（角色冒号体、破折号对白、未加引号的直接问/叹/心理独白）；
 * 3. 用分级语境分类替代不断扩大的伪角色黑名单，保护已有/手工确认角色、持续登场的「神秘人/路人甲/雾中人」以及代号「回声」；
 * 4. 说话人归属校验与情绪/动作/导演提示完全解耦，绝不覆盖人工锁定（manualSpeaker / manualDirecting）。
 */

import type { AnnotatedCharacter, AnnotatedLine } from './aiService';

export type SpeakerGuardReason =
  | 'manual_speaker_locked'
  | 'already_narrator'
  | 'quoted_dialogue'
  | 'unquoted_script_dialogue'
  | 'dash_dialogue'
  | 'speech_intro_narration'
  | 'mid_dialogue_narration_bridge'
  | 'action_expression_narration'
  | 'scene_environment_narration'
  | 'hard_unknown_placeholder'
  | 'transient_anonymous_fallback'
  | 'preserved_model_speaker';

export interface SpeakerGuardLineInput {
  index: number;
  text: string;
  isDialogue: boolean;
  manualSpeaker?: boolean;
}

export interface SpeakerGuardDecision {
  index: number;
  originalSpeaker: string;
  guardedSpeaker: string;
  changed: boolean;
  reason: SpeakerGuardReason;
}

// ---------------------------------------------------------------------------
// 1. 分级未知/伪角色标签判定（不误伤真实角色库与持续登场代号）
// ---------------------------------------------------------------------------

/** 显式「未知/未署名」占位标签（与具体小说无关的元标签） */
const HARD_UNKNOWN_EXACT = new Set([
  'unknown',
  '未知',
  '未知角色',
  '未知人物',
  '未知说话人',
  '未知来源',
  '不明',
  '不详',
  '无法确认',
  '无明确说话人',
  '未署名',
  '匿名',
  '众',
  '人',
  '声',
  '他',
  '她',
  '它',
  '谁',
  '众人',
  '人群',
  '旁人',
  '围观者',
  '画外音',
  '系统音',
  '机械音',
  '广播',
  '广播声',
  '喇叭',
  '电话音',
  '脚步声',
  '喊声',
  '叫声',
  '笑声',
  '哭声',
  '低语',
  '耳语',
  '声音',
  '人声',
  '杂音',
]);

/** 显式「未知+名词」或「修饰+纯声源词」（注意：刻意不把「回声」作为声源黑名单，以免误伤人物代号） */
const HARD_UNKNOWN_PATTERN =
  /^(?:未知(?:的)?[\u4e00-\u9fffA-Za-z0-9]{0,8}|(?:神秘|雾中|远处|模糊|含糊|杂乱|陌生|隐约|外面|窗外|泊位|人群|黑暗中?|门外|背后|空中|四周)的?(?:喊声|叫声|笑声|哭声|低语|耳语|声音|人声|脚步声|画外音|广播声?|杂音))$/;

/** 语境敏感的临时匿名指代（仅在单次出现且语境表明身份不明时回退旁白；持续登场或已建档则保留） */
const CONTEXTUAL_ANONYMOUS_PATTERN =
  /^(?:神秘人|雾中人|黑影|人影|某人|陌生人|远处的人|模糊的人|暗处的人|路人[甲乙丙丁\d]*|船工|旁观者)$/;

/** 上下文明确表示「无法辨认说话人身份」的客观叙述信号 */
const UNIDENTIFIABLE_VOICE_CONTEXT_RE =
  /(?:辨不出男女|看不见人影|分不清说话人|听不出是谁|听不真切|辨不清|不知是谁|不知何处传来|含糊不清的喊声|杂乱的低语|混在.*分不清|陌生.*声音.*看不清|模糊.*人影.*辨不出)/;

function normalizeKnownSet(knownNames?: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of knownNames ?? []) {
    const clean = raw.trim();
    if (clean) set.add(clean);
  }
  return set;
}

/**
 * 强非人物占位标签判定（始终不建新角色，除非该名称已存在于书库/用户手工确认的 knownNames 中）。
 */
export function isHardUnknownSpeakerLabel(
  name: string,
  knownNames?: readonly string[],
): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (trimmed === '旁白') return false;
  const known = normalizeKnownSet(knownNames);
  if (known.has(trimmed)) return false;
  return HARD_UNKNOWN_EXACT.has(trimmed.toLowerCase()) || HARD_UNKNOWN_PATTERN.test(trimmed);
}

/** 语境敏感的临时匿名人物称呼判定 */
export function isContextualAnonymousLabel(
  name: string,
  knownNames?: readonly string[],
): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '旁白') return false;
  const known = normalizeKnownSet(knownNames);
  if (known.has(trimmed)) return false;
  return CONTEXTUAL_ANONYMOUS_PATTERN.test(trimmed);
}

// ---------------------------------------------------------------------------
// 2. 高置信度本地旁白与无引号对白判别
// ---------------------------------------------------------------------------

/** 包含任意引号（若原文有内嵌引号则不视为纯叙述句） */
const HAS_QUOTE_RE = /[“”「」『』]/;

/** 剧本/冒号对白体：行首 1~6 字非标点角色名 + 冒号 + 实质台词（排除「第一章：…」「注：…」与行尾冒号引导句） */
const UNQUOTED_SCRIPT_DIALOGUE_RE =
  /^([^\s，。！？；：,:：（）()[\]—…]{1,6})\s*[:：]\s*(\S.{1,})$/;
const NON_SPEAKER_COLON_PREFIX_RE = /^(?:第[\d零一二三四五六七八九十百千万]+[章节回卷部篇集]?|注|附注|说明|提示|旁白|时间|地点|场景)$/;

/** 破折号对白体：行首破折号引导实质发言 */
const DASH_DIALOGUE_RE = /^(?:——|—|--)\s*[\u4e00-\u9fffA-Za-z0-9]/;

/** 行尾说话引导冒号 */
const TRAILING_COLON_RE = /[:：]\s*$/;

/** 说话引导动作词（用于行尾逗号/句号紧接引号对白的引导句） */
const SPEECH_INTRO_VERB_END_RE =
  /(?:说道|问道|答道|笑道|喊道|叫道|叹道|怒道|喝道|冷笑道|轻笑道|低声道|轻声道|朗声道|沉声道|淡淡道|微笑道|插话道|叮嘱道|招呼道|补充道|提醒道|回应道|回答道|嘀咕道|嘟囔道|低声问|轻声问|笑着问|大声问|低声说|轻声说|笑着说|开口说|接着说|回了一句|问了一句|说了一句|叮嘱|招呼|插话|挥手|摇头|点头)[，,。.]?\s*$/;

/** 直接口语尾词或问叹句特征（保护未加引号的对白或内心直接独白） */
const DIRECT_UTTERANCE_END_RE = /(?:[？?！!]|(?:吗|呢|吧|呀|啊|哦|嘛|啦|哈|呗)[。！？?!]?)\s*$/;
const DIRECT_VOCATIVE_START_RE = /^(?:你|你们|您|喂[，,！!]|哎[，,！!]|对了[，,]|放心吧|知道啦|别提了|可不是嘛|快点|等等|抱歉|谢谢)/;

/** 高置信度中文动作/神态/姿态叙述句特征（不依赖任何具体人名） */
const REDUPLICATED_ACTION_RE =
  /(?:点了点头|摇了摇头|笑了笑|看了看|揉了揉|擦了擦|拍了拍|抬了抬|皱了皱|摸了摸|顿了顿|愣了愣|抿了抿|咬了咬|挥了挥|摆了摆|叹了口气|深吸了一?口气|耸了耸肩|眨了眨眼|搓了搓手)/;

const ACTION_POSTURE_NARRATION_RE =
  /(?:(?:说着|笑着|叹着|提着|拎着|拿着|握着|攥着|抱着|背着|踮着脚|皱着眉|低着头|仰着头|看着|望着|盯着|听着|站在|坐在|躺在|趴在|倚在|靠在|躲在|停在)|(?:拎起|拿起|举起|放下|合上|翻开|推开|关上|拉上|拉开|划下|写下|夹进|塞回|别回|掏出|摸出|递来|接过|跳下|转身|转头|抬头|低头|探出头|走进|走出|退回|小跑过来|走过来|赶过来|跑过来|望向|看向|瞥了一眼|看了一眼|愣了半秒|愣了一下|沉默了片刻|停下笔|攥紧|松开|伸出手|收回手|擦去|抹了抹)|(?:轻轻|缓缓|慢慢|默默|静静|乖乖|急忙|连忙|忽然|突然|随即|顺手|一边.{1,8}一边)|(?:心里像|心中一阵|暗自|不禁))/;

const BA_DISPOSAL_NARRATION_RE = /[把将][^，。！？]{1,14}(?:别回|塞回|放回|夹进|放进|装进|递给|交回|推开|合上|挂在|摆在|折好|叠好|收拾|收入|收进)/;

/** 常见第一人称直接动作叙述开头（如「我站在门口，看着他们离开。」） */
const FIRST_PERSON_PHYSICAL_NARRATION_RE =
  /^我(?:站在|坐在|躺在|趴在|靠在|走进|走出|推开|关上|转身|抬头|低头|看着|望着|盯着|听着|拿着|拎起|放下|点了点头|摇了摇头|笑了笑|叹了口气|深吸)/;

/** 高置信度环境/时间/天气/场景描写特征 */
const SCENE_ENVIRONMENT_TOPIC_RE =
  /(?:深夜|凌晨|清晨|傍晚|黄昏|午夜|天亮|天色|夜色|细雨|大雨|雨丝|雨停|雨幕|雨水|风雪|积雪|浓雾|薄雾|雾气|寒风|海风|风声|海面|江面|天空|月光|星光|霓虹|路灯|信号灯|航标灯|车灯|煤油灯|站台|栈桥|码头|长街|屋檐|雨棚|落地窗|窗外|室外|室内|门外|时钟|站台钟|发车铃|汽笛声|潮气|空气中|四周)/;

const SCENE_ENVIRONMENT_VERB_RE =
  /(?:亮着|熄灭|响了|作响|敲了|敲打着?|往下滴|落下来|停了|浮起|切开|涌进|裹着|飘来|传来|笼罩|洒在|映出|映得|吹过|刮过|散开|吞没|暗了下来|安静下来|只剩下|停在)/;

const FIRST_OR_SECOND_PERSON_RE = /[我咱你您]/;

/** 判断非对白行是否属于明确的剧本冒号对白（角色：台词） */
export function isUnquotedScriptDialogue(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || TRAILING_COLON_RE.test(trimmed)) return false;
  const match = UNQUOTED_SCRIPT_DIALOGUE_RE.exec(trimmed);
  if (!match) return false;
  const prefix = match[1].trim();
  if (NON_SPEAKER_COLON_PREFIX_RE.test(prefix)) return false;
  return true;
}

/** 判断非对白行是否属于高置信度旁白叙述 */
export function classifyHighConfidenceNarration(
  line: SpeakerGuardLineInput,
  prevLine?: SpeakerGuardLineInput,
  nextLine?: SpeakerGuardLineInput,
): 'speech_intro_narration' | 'mid_dialogue_narration_bridge' | 'action_expression_narration' | 'scene_environment_narration' | null {
  if (line.isDialogue) return null;
  const trimmed = line.text.trim();
  if (!trimmed) return null;

  // 保护明确的剧本冒号体与破折号对白体
  if (isUnquotedScriptDialogue(trimmed) || DASH_DIALOGUE_RE.test(trimmed)) {
    return null;
  }

  // 1) 行尾冒号说话引导句（如「顾沉拎起手电筒检查车门，低声问：」「顾沉揉了揉发酸的眉心：」）
  if (TRAILING_COLON_RE.test(trimmed) && trimmed.length >= 2) {
    return 'speech_intro_narration';
  }

  // 2) 紧接对白行的无冒号说话引导句（如「林晚抬头看了一眼发车表，答道，」）
  if (nextLine?.isDialogue && !HAS_QUOTE_RE.test(trimmed) && SPEECH_INTRO_VERB_END_RE.test(trimmed)) {
    return 'speech_intro_narration';
  }

  // 3) 夹在两段对白之间的叙述插语（如「她合上本子，朝车厢里抬了抬下巴，」）
  if (
    prevLine?.isDialogue &&
    nextLine?.isDialogue &&
    !HAS_QUOTE_RE.test(trimmed) &&
    !DIRECT_UTTERANCE_END_RE.test(trimmed) &&
    /[，,、。]\s*$/.test(trimmed)
  ) {
    return 'mid_dialogue_narration_bridge';
  }

  // 以下规则要求不含引号且非直接口语问叹句/称呼语，避免误伤无引号对白与内心独白
  if (HAS_QUOTE_RE.test(trimmed) || DIRECT_UTTERANCE_END_RE.test(trimmed) || DIRECT_VOCATIVE_START_RE.test(trimmed)) {
    return null;
  }

  // 4) 第一人称显式动作姿态叙述（如「我站在门口，看着他们离开。」）
  if (FIRST_PERSON_PHYSICAL_NARRATION_RE.test(trimmed)) {
    return 'action_expression_narration';
  }

  // 5) 非第一人称/第二人称的高置信度动作、神态、处置句描写
  if (!FIRST_OR_SECOND_PERSON_RE.test(trimmed)) {
    if (
      REDUPLICATED_ACTION_RE.test(trimmed) ||
      BA_DISPOSAL_NARRATION_RE.test(trimmed) ||
      ACTION_POSTURE_NARRATION_RE.test(trimmed)
    ) {
      return 'action_expression_narration';
    }
    // 6) 高置信度环境、时间、天气、场景描写
    if (SCENE_ENVIRONMENT_TOPIC_RE.test(trimmed) && SCENE_ENVIRONMENT_VERB_RE.test(trimmed)) {
      return 'scene_environment_narration';
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 3. 整章说话人归属校验主入口（可被 annotateChapter / applyAnnotation / 离线回放共用）
// ---------------------------------------------------------------------------

export interface GuardChapterSpeakersInput {
  chapterLines: readonly SpeakerGuardLineInput[];
  annotatedLines: readonly AnnotatedLine[];
  annotatedCharacters?: readonly AnnotatedCharacter[];
  knownNames?: readonly string[];
}

export interface GuardChapterSpeakersResult {
  lines: AnnotatedLine[];
  characters: AnnotatedCharacter[];
  decisions: Map<number, SpeakerGuardDecision>;
}

/**
 * 对整章标准化后的模型标注执行本地说话人归属校验与语境感知的伪角色过滤：
 * - 人工锁定行（manualSpeaker=true）原样保留
 * - 引号对白 / 无引号剧本对白 / 破折号对白保留合法人物归属
 * - 高置信度说话引导句、对白插叙桥接、动作神态描写、环境场景叙述纠正为「旁白」，保留其情绪/动作/导演提示
 * - 区分强占位标签、语境不明的单次匿名描述与持续登场/已建档角色
 */
export function guardChapterLineSpeakers(
  input: GuardChapterSpeakersInput,
): GuardChapterSpeakersResult {
  const known = normalizeKnownSet(input.knownNames);
  const decisions = new Map<number, SpeakerGuardDecision>();

  // 统计每个候选说话人在本章对白/有效行中出现的频次，用于区分「持续登场角色」与「单次模糊声源」
  const candidateLineCounts = new Map<string, number>();
  for (const ann of input.annotatedLines) {
    const sp = ann.speaker?.trim();
    if (!sp || sp === '旁白') continue;
    candidateLineCounts.set(sp, (candidateLineCounts.get(sp) ?? 0) + 1);
  }

  const charProfileByName = new Map<string, AnnotatedCharacter>();
  for (const c of input.annotatedCharacters ?? []) {
    const name = c.name.trim();
    if (name) charProfileByName.set(name, c);
  }

  const shouldFallbackContextualAnonymous = (
    speaker: string,
    lineIndex: number,
  ): boolean => {
    if (!isContextualAnonymousLabel(speaker, [...known])) return false;
    const count = candidateLineCounts.get(speaker) ?? 0;
    // 在本章持续出现（>= 2 句）的角色视为正式登场角色（如持续对白的「神秘人」「路人甲」「雾中人」）
    if (count >= 2) return false;

    const prevText = lineIndex > 0 ? (input.chapterLines[lineIndex - 1]?.text ?? '') : '';
    const currText = input.chapterLines[lineIndex]?.text ?? '';
    const nextText =
      lineIndex + 1 < input.chapterLines.length ? (input.chapterLines[lineIndex + 1]?.text ?? '') : '';
    const surrounding = `${prevText} ${currText} ${nextText}`;

    // 语境明确表示「无法辨认说话人」时，安全回退旁白，避免为雾中喊声/模糊低语造伪角色
    if (UNIDENTIFIABLE_VOICE_CONTEXT_RE.test(surrounding)) {
      return true;
    }

    // 角色表里未提供实质人物档案的单次「某人/黑影/人影/远处的人/模糊的人」回退旁白
    const profile = charProfileByName.get(speaker);
    const hasSubstantiveProfile = Boolean(
      profile && ((profile.aliases && profile.aliases.length > 0) || (profile.voiceDescription && profile.voiceDescription.length >= 4)),
    );
    if (!hasSubstantiveProfile && /^(?:某人|黑影|人影|远处的人|模糊的人|暗处的人)$/.test(speaker)) {
      return true;
    }
    return false;
  };

  const guardedLines: AnnotatedLine[] = input.annotatedLines.map((ann) => {
    const chapterLine = input.chapterLines[ann.i];
    const originalSpeaker = ann.speaker?.trim() || '旁白';

    if (!chapterLine) {
      decisions.set(ann.i, {
        index: ann.i,
        originalSpeaker,
        guardedSpeaker: originalSpeaker,
        changed: false,
        reason: 'preserved_model_speaker',
      });
      return ann;
    }

    if (chapterLine.manualSpeaker) {
      decisions.set(ann.i, {
        index: ann.i,
        originalSpeaker,
        guardedSpeaker: originalSpeaker,
        changed: false,
        reason: 'manual_speaker_locked',
      });
      return ann;
    }

    if (originalSpeaker === '旁白') {
      decisions.set(ann.i, {
        index: ann.i,
        originalSpeaker,
        guardedSpeaker: '旁白',
        changed: false,
        reason: 'already_narrator',
      });
      return ann;
    }

    // 1) 强非人物占位标签 -> 安全回退旁白
    if (isHardUnknownSpeakerLabel(originalSpeaker, [...known])) {
      decisions.set(ann.i, {
        index: ann.i,
        originalSpeaker,
        guardedSpeaker: '旁白',
        changed: true,
        reason: 'hard_unknown_placeholder',
      });
      return { ...ann, speaker: '旁白' };
    }

    // 2) 非对白行检查：优先保护无引号剧本/破折号对白，再拦截高置信度旁白叙述
    if (!chapterLine.isDialogue) {
      const trimmed = chapterLine.text.trim();
      if (isUnquotedScriptDialogue(trimmed)) {
        decisions.set(ann.i, {
          index: ann.i,
          originalSpeaker,
          guardedSpeaker: originalSpeaker,
          changed: false,
          reason: 'unquoted_script_dialogue',
        });
        return ann;
      }
      if (DASH_DIALOGUE_RE.test(trimmed)) {
        decisions.set(ann.i, {
          index: ann.i,
          originalSpeaker,
          guardedSpeaker: originalSpeaker,
          changed: false,
          reason: 'dash_dialogue',
        });
        return ann;
      }

      const prevLine = ann.i > 0 ? input.chapterLines[ann.i - 1] : undefined;
      const nextLine =
        ann.i + 1 < input.chapterLines.length ? input.chapterLines[ann.i + 1] : undefined;
      const narrationReason = classifyHighConfidenceNarration(chapterLine, prevLine, nextLine);
      if (narrationReason) {
        decisions.set(ann.i, {
          index: ann.i,
          originalSpeaker,
          guardedSpeaker: '旁白',
          changed: true,
          reason: narrationReason,
        });
        // 仅修正 speaker 为「旁白」，保留精标情绪 tag / inlineTag / hint
        return { ...ann, speaker: '旁白' };
      }
    }

    // 3) 语境敏感的临时匿名标签回退（仅单次且语境明确不可辨识时回退，绝不误伤持续登场角色）
    if (shouldFallbackContextualAnonymous(originalSpeaker, ann.i)) {
      decisions.set(ann.i, {
        index: ann.i,
        originalSpeaker,
        guardedSpeaker: '旁白',
        changed: true,
        reason: 'transient_anonymous_fallback',
      });
      return { ...ann, speaker: '旁白' };
    }

    decisions.set(ann.i, {
      index: ann.i,
      originalSpeaker,
      guardedSpeaker: originalSpeaker,
      changed: false,
      reason: chapterLine.isDialogue ? 'quoted_dialogue' : 'preserved_model_speaker',
    });
    return ann;
  });

  // 过滤 characters 列表：剔除强占位标签以及已被全部回退为旁白的临时匿名标签
  const survivingSpeakers = new Set(
    guardedLines.map((l) => l.speaker?.trim()).filter((s): s is string => Boolean(s && s !== '旁白')),
  );
  const filteredCharacters = (input.annotatedCharacters ?? []).filter((c) => {
    const name = c.name.trim();
    if (!name || isHardUnknownSpeakerLabel(name, [...known])) return false;
    if (
      isContextualAnonymousLabel(name, [...known]) &&
      !survivingSpeakers.has(name) &&
      !(c.aliases ?? []).some((a) => survivingSpeakers.has(a.trim()))
    ) {
      return false;
    }
    return true;
  });

  return {
    lines: guardedLines,
    characters: filteredCharacters,
    decisions,
  };
}
