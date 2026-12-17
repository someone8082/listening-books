/**
 * M1-1 角色识别质量基线：三章连续剧情原创合成小说夹具 + 独立标准答案 + 逐句评估器
 *
 * 覆盖清单：
 * 1. 两人对话（第一章：顾沉、林晚）
 * 2. 多人插话（第二章：顾沉、林晚、林伯、周明、周小满 五人轮番插话）
 * 3. 跨章别名（顾沉↔顾队/阿沉、林晚↔晚姐、林伯↔老林、周小满↔小满）
 * 4. 同姓不同人物（林晚[女/青年] vs 林伯[男/老年]；周明[男/中年] vs 周小满[男/童年]）
 * 5. 无法确认的说话人（第二章雾中喊声、第三章远处低语 -> 标 unknown，允许回退旁白，禁止硬猜）
 * 6. 旁白（普通旁白 + 精标情绪旁白）
 * 7. 人工改派（manualSpeaker=true：第一章与第三章各 1 句，重跑时绝不可被覆盖）
 * 8. 克隆音色与预置音色逐句解析断言（并入原 M0 遗留项）
 *
 * 声明：Mock 传输仅验证程序解析/归并/保留/音色路由逻辑，不能作为真实 LLM 识别准确率的依据。
 */

import { buildScriptLines, splitChapters } from '../../src/core/txtParser';
import {
  findSpeakerCharacter,
  makeCharacterProfile,
  makeNarratorCharacter,
  resolveVoiceForLine,
} from '../../src/core/characterBinding';
import type { HttpRequest, HttpResponse } from '../../src/core/httpClient';
import type {
  AgeTag,
  AppSettings,
  Book,
  Chapter,
  CharacterProfile,
  ClonedVoice,
  GenderTag,
} from '../../src/types/models';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../../src/types/models';

export const M1_BASELINE_BOOK_ID = 'book-m1-baseline';
export const M1_BASELINE_BOOK_TITLE = '雾港夜班车';

/** 原创三章连续剧情全文（无外部版权文本） */
export const M1_BASELINE_NOVEL_TEXT = `第一章 雨夜发车

深夜十一点，雾港老站台亮着两盏昏黄的信号灯，细雨顺着铁皮棚顶往下滴。
顾沉拎起手电筒检查车门，低声问：「今晚末班车还是走南线吗？」
林晚抬头看了一眼发车表，答道：「对，北桥在修路，只能绕码头过去。」
「那你把对讲机调到三频道，别漏了码头值班室的呼叫。」顾沉说着把车钥匙别回腰间。
林晚轻轻点了点头，手指在调度本上划下一行红线。
「放心吧，我每隔十分钟就跟码头对一次点。」她合上本子，朝车厢里抬了抬下巴，「不过今晚雾比昨晚浓，你拐弯时慢点。」
车灯切开雨幕，发车铃在空荡的站台响了两声。

第二章 码头插话

车停在东码头栈桥边时，潮气裹着咸味涌进了驾驶室。
守夜的林伯提着煤油灯小跑过来，冲车窗挥手：「顾队，可算把你们等到了，刚停电那会儿信号全断了！」
林晚探出头笑道：「林伯，您怎么还亲自守着闸口？不是说让周师傅顶半宿吗？」
站在铁棚下的周明擦了擦扳手上的机油，插话道：「晚姐别提了，发电机皮带刚裂，我正抢修呢。」
「爸，手电筒没电了，快闪两下了！」周小满踮着脚举起灯壳，声音清脆。
林伯转头叮嘱：「小满别乱跑，脚下木板湿滑。」
顾沉跳下踏板，顺手接过周明递来的备用保险丝：「老林，闸口外头刚才是不是有人喊了一声？」
浓雾深处忽然飘来一句含糊不清的喊声，辨不出男女也看不见人影：「前面谁把闸门拉下来了？」
众人愣了半秒，林晚压低声音问：「你们听出是谁了吗？」
周明摇了摇头：「雾太厚，八成是泊位那头卸货的船工，听不真切。」
「小满，回车棚里坐着，别往水边凑。」周明把扳手塞回工具包。
「知道啦，爸，我就在灯底下看车。」周小满乖乖退回屋檐下。

第三章 天明收尾

凌晨四点，雾港的雨停了，海面浮起一层灰白的亮光。
林晚把最后一份回执夹进档案袋，笑着招呼：「阿沉，总算熬到天亮，热茶给你留了一杯。」
顾沉揉了揉发酸的眉心：「辛苦晚姐了，老林那边刚刚报了平安，发电机已经恢复供电。」
林伯提着暖水瓶走进调度室，乐呵呵地说：「可不是嘛，周明两父子一晚上没合眼，小满刚才趴在长椅上睡着了。」
窗外泊位方向隐约传来一阵杂乱的低语，混在汽笛声里分不清说话人：「听说东码头的雾快散了。」
林晚望向窗外亮起的航标灯，轻声说道：「等早班车发出去，大家就能好好歇一觉了。」
站台钟敲了五下，夜班的最后一盏信号灯缓缓熄灭。
`;

export interface ExpectedCastMember {
  name: string;
  gender: GenderTag;
  ageGroup: AgeTag;
  aliases: readonly string[];
  voiceKind: 'mimo_clone' | 'mimo_preset';
  clonedVoiceId?: string;
  presetVoice?: string;
}

export const M1_EXPECTED_CAST: readonly ExpectedCastMember[] = [
  {
    name: '顾沉',
    gender: 'male',
    ageGroup: 'youth',
    aliases: ['顾队', '阿沉'],
    voiceKind: 'mimo_clone',
    clonedVoiceId: 'voice-guchen',
  },
  {
    name: '林晚',
    gender: 'female',
    ageGroup: 'youth',
    aliases: ['晚姐'],
    voiceKind: 'mimo_clone',
    clonedVoiceId: 'voice-linwan',
  },
  {
    name: '林伯',
    gender: 'male',
    ageGroup: 'elder',
    aliases: ['老林'],
    voiceKind: 'mimo_preset',
    presetVoice: '白桦',
  },
  {
    name: '周明',
    gender: 'male',
    ageGroup: 'middle',
    aliases: [],
    voiceKind: 'mimo_preset',
    presetVoice: '苏打',
  },
  {
    name: '周小满',
    gender: 'male',
    ageGroup: 'child',
    aliases: ['小满'],
    voiceKind: 'mimo_preset',
    presetVoice: '冰糖',
  },
];

export const M1_SYNTHETIC_CLONED_VOICES: readonly ClonedVoice[] = [
  {
    id: 'voice-narrator',
    name: '温润旁白音色',
    gender: 'neutral',
    ageGroup: 'youth',
    tags: ['旁白', '沉稳'],
    styleMode: 'narration',
    defaultStyle: '',
    mimeType: 'audio/wav',
    base64Data: 'UklGRm5hcnJhdG9yV0FWRWZtdA==',
    durationSec: 6.2,
    sizeBytes: 9600,
    audioDigest: '1111aaaa2222bbbb',
    createdAt: 1000,
  },
  {
    id: 'voice-guchen',
    name: '顾沉克隆音色',
    gender: 'male',
    ageGroup: 'youth',
    tags: ['低沉', '青年'],
    styleMode: 'dialogue',
    defaultStyle: '',
    mimeType: 'audio/wav',
    base64Data: 'UklGRmd1Y2hlbldBVkVmbXQA',
    durationSec: 5.8,
    sizeBytes: 9200,
    audioDigest: '3333cccc4444dddd',
    createdAt: 1001,
  },
  {
    id: 'voice-linwan',
    name: '林晚克隆音色',
    gender: 'female',
    ageGroup: 'youth',
    tags: ['清亮', '温柔'],
    styleMode: 'dialogue',
    defaultStyle: '',
    mimeType: 'audio/wav',
    base64Data: 'UklGRmxpbndhbldBVkVmbXQA',
    durationSec: 5.4,
    sizeBytes: 8800,
    audioDigest: '5555eeee6666ffff',
    createdAt: 1002,
  },
];

export type GroundTruthSpeaker = '旁白' | 'unknown' | '顾沉' | '林晚' | '林伯' | '周明' | '周小满';

export interface LineGroundTruth {
  chapterIndex: number;
  lineIndex: number;
  /** 用于校验行内容未漂移的关键子串 */
  textIncludes: string;
  /** 理想标准答案说话人（不含人工强制改派前的原剧本归属） */
  expectedSpeaker: GroundTruthSpeaker;
  /** 若本句在解析前已被用户手工改派，则重跑后必须保留该人工说话人 */
  manualOverrideSpeaker?: Exclude<GroundTruthSpeaker, 'unknown'>;
  /** 精标模式下预期的情绪/动作标记（用于验证普通 vs 精标差异） */
  detailedTag?: string;
  detailedHint?: string;
  detailedInlineTag?: string;
}

/**
 * 构造确定性三章测试书，并返回每句严格对齐的独立标准答案表。
 * 标准答案通过匹配原文片段绑定到真实 `txtParser` 拆分出的行号，杜绝手数行号错位。
 */
export function buildM1BaselineBook(): {
  book: Book;
  chapters: Chapter[];
  groundTruth: LineGroundTruth[];
} {
  const parsed = splitChapters(M1_BASELINE_NOVEL_TEXT);
  const chapters: Chapter[] = parsed.map((ch) => ({
    id: `${M1_BASELINE_BOOK_ID}:${ch.index}`,
    bookId: M1_BASELINE_BOOK_ID,
    index: ch.index,
    title: ch.title,
    charCount: ch.charCount,
    lines: buildScriptLines(`${M1_BASELINE_BOOK_ID}:${ch.index}`, ch.content),
  }));

  const ruleSpecs: Array<{
    chapterIndex: number;
    textIncludes: string;
    expectedSpeaker: GroundTruthSpeaker;
    manualOverrideSpeaker?: Exclude<GroundTruthSpeaker, 'unknown'>;
    detailedTag?: string;
    detailedHint?: string;
    detailedInlineTag?: string;
  }> = [
    // 第一章：两人对话 + 旁白 + 人工改派
    { chapterIndex: 0, textIncludes: '深夜十一点，雾港老站台', expectedSpeaker: '旁白', detailedTag: '(沉静)', detailedHint: '舒缓铺陈雨夜氛围' },
    { chapterIndex: 0, textIncludes: '顾沉拎起手电筒', expectedSpeaker: '旁白' },
    { chapterIndex: 0, textIncludes: '今晚末班车还是走南线吗', expectedSpeaker: '顾沉', detailedTag: '(低声)', detailedHint: '轻声询问' },
    { chapterIndex: 0, textIncludes: '林晚抬头看了一眼', expectedSpeaker: '旁白' },
    { chapterIndex: 0, textIncludes: '北桥在修路，只能绕码头过去', expectedSpeaker: '林晚', detailedTag: '(干练)' },
    { chapterIndex: 0, textIncludes: '对讲机调到三频道', expectedSpeaker: '顾沉', detailedTag: '(叮嘱)' },
    { chapterIndex: 0, textIncludes: '顾沉说着把车钥匙', expectedSpeaker: '旁白' },
    { chapterIndex: 0, textIncludes: '林晚轻轻点了点头', expectedSpeaker: '旁白' },
    // 人工改派样本 #1：用户手工锁定给林晚，Mock 故意尝试改写成顾沉，必须保留林晚
    { chapterIndex: 0, textIncludes: '我每隔十分钟就跟码头对一次点', expectedSpeaker: '林晚', manualOverrideSpeaker: '林晚', detailedTag: '(笃定)' },
    { chapterIndex: 0, textIncludes: '她合上本子', expectedSpeaker: '旁白' },
    { chapterIndex: 0, textIncludes: '不过今晚雾比昨晚浓', expectedSpeaker: '林晚', detailedTag: '(关切)', detailedInlineTag: '[轻叹]' },
    { chapterIndex: 0, textIncludes: '车灯切开雨幕', expectedSpeaker: '旁白', detailedTag: '(舒缓)' },

    // 第二章：五人多人插话 + 跨章别名 + 同姓不同人物 + 无法确认说话人
    { chapterIndex: 1, textIncludes: '车停在东码头栈桥边', expectedSpeaker: '旁白', detailedTag: '(潮湿)' },
    { chapterIndex: 1, textIncludes: '守夜的林伯提着煤油灯', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '顾队，可算把你们等到了', expectedSpeaker: '林伯', detailedTag: '(急切)' },
    { chapterIndex: 1, textIncludes: '林晚探出头笑道', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '您怎么还亲自守着闸口', expectedSpeaker: '林晚', detailedTag: '(笑意)', detailedInlineTag: '[轻笑]' },
    { chapterIndex: 1, textIncludes: '站在铁棚下的周明', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '晚姐别提了，发电机皮带刚裂', expectedSpeaker: '周明', detailedTag: '(无奈)' },
    { chapterIndex: 1, textIncludes: '手电筒没电了，快闪两下了', expectedSpeaker: '周小满', detailedTag: '(焦急)' },
    { chapterIndex: 1, textIncludes: '周小满踮着脚举起灯壳', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '林伯转头叮嘱', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '小满别乱跑，脚下木板湿滑', expectedSpeaker: '林伯', detailedTag: '(慈爱)' },
    { chapterIndex: 1, textIncludes: '顾沉跳下踏板', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '老林，闸口外头刚才是不是有人喊了一声', expectedSpeaker: '顾沉', detailedTag: '(警觉)' },
    { chapterIndex: 1, textIncludes: '浓雾深处忽然飘来一句', expectedSpeaker: '旁白', detailedTag: '(悬疑)' },
    // 无法确认说话人 #1：无明确说话人线索，允许 unknown/旁白回退，禁止硬猜
    { chapterIndex: 1, textIncludes: '前面谁把闸门拉下来了', expectedSpeaker: 'unknown' },
    { chapterIndex: 1, textIncludes: '众人愣了半秒', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '你们听出是谁了吗', expectedSpeaker: '林晚', detailedTag: '(低声)' },
    { chapterIndex: 1, textIncludes: '周明摇了摇头', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '八成是泊位那头卸货的船工', expectedSpeaker: '周明', detailedTag: '(平静)' },
    { chapterIndex: 1, textIncludes: '回车棚里坐着，别往水边凑', expectedSpeaker: '周明', detailedTag: '(叮嘱)' },
    { chapterIndex: 1, textIncludes: '周明把扳手塞回工具包', expectedSpeaker: '旁白' },
    { chapterIndex: 1, textIncludes: '我就在灯底下看车', expectedSpeaker: '周小满', detailedTag: '(乖巧)' },
    { chapterIndex: 1, textIncludes: '周小满乖乖退回屋檐下', expectedSpeaker: '旁白' },

    // 第三章：跨章别名回呼 + 无法确认说话人 + 人工改派
    { chapterIndex: 2, textIncludes: '凌晨四点，雾港的雨停了', expectedSpeaker: '旁白', detailedTag: '(柔和)' },
    { chapterIndex: 2, textIncludes: '林晚把最后一份回执', expectedSpeaker: '旁白' },
    { chapterIndex: 2, textIncludes: '阿沉，总算熬到天亮', expectedSpeaker: '林晚', detailedTag: '(温和)' },
    { chapterIndex: 2, textIncludes: '顾沉揉了揉发酸的眉心', expectedSpeaker: '旁白' },
    { chapterIndex: 2, textIncludes: '辛苦晚姐了，老林那边刚刚报了平安', expectedSpeaker: '顾沉', detailedTag: '(放松)' },
    { chapterIndex: 2, textIncludes: '林伯提着暖水瓶', expectedSpeaker: '旁白' },
    // 人工改派样本 #2：用户手工锁定给林伯，Mock 故意尝试改写成顾沉，必须保留林伯
    { chapterIndex: 2, textIncludes: '周明两父子一晚上没合眼', expectedSpeaker: '林伯', manualOverrideSpeaker: '林伯', detailedTag: '(爽朗)' },
    { chapterIndex: 2, textIncludes: '窗外泊位方向隐约传来', expectedSpeaker: '旁白' },
    // 无法确认说话人 #2：远处杂乱低语，禁止硬猜
    { chapterIndex: 2, textIncludes: '听说东码头的雾快散了', expectedSpeaker: 'unknown' },
    { chapterIndex: 2, textIncludes: '林晚望向窗外亮起的航标灯', expectedSpeaker: '旁白' },
    { chapterIndex: 2, textIncludes: '等早班车发出去，大家就能好好歇一觉了', expectedSpeaker: '林晚', detailedTag: '(欣慰)' },
    { chapterIndex: 2, textIncludes: '站台钟敲了五下', expectedSpeaker: '旁白', detailedTag: '(收束)' },
  ];

  const groundTruth: LineGroundTruth[] = [];
  for (const ch of chapters) {
    for (const line of ch.lines) {
      const matched = ruleSpecs.find(
        (r) => r.chapterIndex === ch.index && line.text.includes(r.textIncludes),
      );
      if (!matched) {
        throw new Error(`M1-1 基准句缺少标准答案匹配: ch=${ch.index} line=${line.index} text=${line.text}`);
      }
      groundTruth.push({
        chapterIndex: ch.index,
        lineIndex: line.index,
        textIncludes: matched.textIncludes,
        expectedSpeaker: matched.expectedSpeaker,
        manualOverrideSpeaker: matched.manualOverrideSpeaker,
        detailedTag: matched.detailedTag,
        detailedHint: matched.detailedHint,
        detailedInlineTag: matched.detailedInlineTag,
      });
    }
  }

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  const totalLines = chapters.reduce((sum, c) => sum + c.lines.length, 0);
  const book: Book = {
    id: M1_BASELINE_BOOK_ID,
    title: M1_BASELINE_BOOK_TITLE,
    importedAt: 1700000000000,
    chapterCount: chapters.length,
    totalChars,
    totalLines,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
  };

  return { book, chapters, groundTruth };
}

/** 构造预绑定角色（含旁白克隆音色 + 顾沉/林晚克隆音色 + 其余预置音色）与人工改派初始状态 */
export function buildInitialSeedCharactersAndManualLines(
  chapters: Chapter[],
  groundTruth: readonly LineGroundTruth[],
): { chaptersWithManual: Chapter[]; initialCharacters: CharacterProfile[] } {
  const narrator = makeNarratorCharacter(M1_BASELINE_BOOK_ID, {
    clonedVoiceId: 'voice-narrator',
  });

  // 预先为林晚、林伯建档，以支持在解析前设置人工改派（manualSpeaker=true）
  const linwan = makeCharacterProfile(M1_BASELINE_BOOK_ID, '林晚', 2);
  linwan.id = `${M1_BASELINE_BOOK_ID}:char:linwan`;
  linwan.gender = 'female';
  linwan.ageGroup = 'youth';
  linwan.engine = 'mimo_clone';
  linwan.clonedVoiceId = 'voice-linwan';
  linwan.manualVoice = true;

  const linbo = makeCharacterProfile(M1_BASELINE_BOOK_ID, '林伯', 3);
  linbo.id = `${M1_BASELINE_BOOK_ID}:char:linbo`;
  linbo.gender = 'male';
  linbo.ageGroup = 'elder';
  linbo.engine = 'mimo_preset';
  linbo.presetVoice = '白桦';
  linbo.manualVoice = true;

  const manualTargetId: Record<string, string> = {
    林晚: linwan.id,
    林伯: linbo.id,
  };

  const gtMap = new Map(groundTruth.map((g) => [`${g.chapterIndex}:${g.lineIndex}`, g]));
  const chaptersWithManual = chapters.map((ch) => ({
    ...ch,
    lines: ch.lines.map((line) => {
      const gt = gtMap.get(`${ch.index}:${line.index}`);
      if (gt?.manualOverrideSpeaker && manualTargetId[gt.manualOverrideSpeaker]) {
        return {
          ...line,
          speakerId: manualTargetId[gt.manualOverrideSpeaker],
          manualSpeaker: true,
        };
      }
      return { ...line };
    }),
  }));

  return {
    chaptersWithManual,
    initialCharacters: [narrator, linwan, linbo],
  };
}

/**
 * 确定性 Mock LLM 传输（仅验证程序逻辑：别名归并、同姓隔离、未知回退、精标/普通差异与人工保护）。
 * 故意在跨章使用别名（顾队/阿沉/晚姐/老林/小满）并在人工锁定句返回错误说话人以检验防覆写。
 */
export function createDeterministicM1MockTransport(groundTruth: readonly LineGroundTruth[]): {
  transport: (req: HttpRequest) => Promise<HttpResponse>;
  getRequestCount: () => number;
} {
  let requestCount = 0;

  const transport = async (req: HttpRequest): Promise<HttpResponse> => {
    requestCount += 1;
    const payload = JSON.parse(req.body ?? '{}') as {
      messages?: Array<{ role: string; content: string }>;
    };
    const userPrompt = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
    const isDetailed = !userPrompt.includes('普通无情绪且无需 skip 的非对白旁白行可省略');

    // 从 prompt 还原行号 -> 文本映射
    const promptLines: Array<{ i: number; text: string }> = [];
    for (const rawLine of userPrompt.split('\n')) {
      const m = /^(\d{3}):\s*(.*)$/.exec(rawLine);
      if (m) {
        promptLines.push({ i: Number(m[1]), text: m[2] });
      }
    }

    // 判定当前是哪一章
    const chapterIndex = promptLines.some((l) => l.text.includes('深夜十一点'))
      ? 0
      : promptLines.some((l) => l.text.includes('东码头栈桥'))
        ? 1
        : 2;

    const chapterGt = groundTruth.filter((g) => g.chapterIndex === chapterIndex);

    // 刻意在跨章测试别名、同姓不同人物、unknown/未知角色回退
    const charactersPayload =
      chapterIndex === 0
        ? [
            { name: '顾沉', aliases: ['顾队'], gender: 'male', ageGroup: 'youth', voiceDescription: '低沉稳重的年轻男声' },
            { name: '林晚', aliases: ['晚姐'], gender: 'female', ageGroup: 'youth', voiceDescription: '清亮干练的年轻女声' },
          ]
        : chapterIndex === 1
          ? [
              // 使用别名「顾队」指向已有「顾沉」，检验跨章别名不分裂
              { name: '顾沉', aliases: ['顾队'], gender: 'male', ageGroup: 'youth' },
              { name: '林晚', aliases: ['晚姐'], gender: 'female', ageGroup: 'youth' },
              { name: '林伯', aliases: ['老林'], gender: 'male', ageGroup: 'elder', voiceDescription: '慈祥苍老的守夜人' },
              { name: '周明', aliases: [], gender: 'male', ageGroup: 'middle', voiceDescription: '实在沙哑的中年技工' },
              { name: '周小满', aliases: ['小满'], gender: 'male', ageGroup: 'child', voiceDescription: '清脆活泼的男孩童声' },
            ]
          : [
              // 第三章引入新别名「阿沉」，验证跨章增量合并
              { name: '顾沉', aliases: ['阿沉'], gender: 'male', ageGroup: 'youth' },
              { name: '林晚', aliases: ['晚姐'], gender: 'female', ageGroup: 'youth' },
              { name: '林伯', aliases: ['老林'], gender: 'male', ageGroup: 'elder' },
            ];

    const linesPayload: Array<{
      i: number;
      speaker: string;
      tag?: string;
      inlinetag?: string;
      hint?: string;
    }> = [];

    for (const pl of promptLines) {
      const gt = chapterGt.find((g) => g.lineIndex === pl.i);
      if (!gt) continue;

      // 普通模式下省略普通旁白（与系统 Prompt 瘦身协议一致）
      if (!isDetailed && gt.expectedSpeaker === '旁白' && !gt.manualOverrideSpeaker) {
        continue;
      }

      // 故意在人工改派句返回「顾沉」，检验程序绝不覆盖 manualSpeaker=true！
      let speakerOut: string = gt.expectedSpeaker;
      if (gt.manualOverrideSpeaker) {
        speakerOut = '顾沉';
      } else if (gt.expectedSpeaker === 'unknown') {
        // 第 2 章回 'unknown'，第 3 章回 '未知角色'，验证都安全规整为旁白而不生成伪角色
        speakerOut = chapterIndex === 1 ? 'unknown' : '未知角色';
      } else if (chapterIndex === 1 && gt.expectedSpeaker === '顾沉') {
        speakerOut = '顾队';
      } else if (chapterIndex === 2 && gt.expectedSpeaker === '顾沉') {
        speakerOut = '阿沉';
      } else if (chapterIndex === 1 && gt.expectedSpeaker === '林晚') {
        speakerOut = '晚姐';
      } else if (chapterIndex === 2 && gt.expectedSpeaker === '林伯') {
        speakerOut = '老林';
      }

      const item: { i: number; speaker: string; tag?: string; inlinetag?: string; hint?: string } = {
        i: pl.i,
        speaker: speakerOut,
      };
      if (isDetailed) {
        if (gt.detailedTag) item.tag = gt.detailedTag;
        if (gt.detailedInlineTag) item.inlinetag = gt.detailedInlineTag;
        if (gt.detailedHint) item.hint = gt.detailedHint;
      }
      linesPayload.push(item);
    }

    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      text: JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                characters: charactersPayload,
                lines: linesPayload,
              }),
            },
          },
        ],
      }),
    };
  };

  return {
    transport,
    getRequestCount: () => requestCount,
  };
}

export interface LineEvaluationRow {
  chapterIndex: number;
  lineIndex: number;
  isDialogue: boolean;
  manualSpeaker: boolean;
  text: string;
  expectedSpeaker: GroundTruthSpeaker;
  actualSpeaker: string;
  resolvedEngine: string;
  resolvedVoiceLabel: string;
  resolvedDigest: string;
  styleTag: string;
  inlineTag: string;
  status: 'correct' | 'unknown_fallback' | 'manual_preserved' | 'misattributed';
}

export interface ModeEvaluationSummary {
  mode: 'normal' | 'detailed';
  totalLines: number;
  dialogueLines: number;
  narrationLines: number;
  correctKnownCount: number;
  misattributedCount: number;
  unknownFallbackCount: number;
  genderMismatchCount: number;
  duplicateCharacterCount: number;
  manualTotalCount: number;
  manualPreservedCount: number;
  voiceAssertionsPassed: number;
  voiceAssertionsTotal: number;
  requestCount: number;
  elapsedMs: number;
  rows: LineEvaluationRow[];
}

/** 评估三章解析结果与逐句音色绑定 */
export function evaluateM1BaselineRun(input: {
  mode: 'normal' | 'detailed';
  book: Book;
  chapters: readonly Chapter[];
  characters: readonly CharacterProfile[];
  clonedVoices: readonly ClonedVoice[];
  settings: AppSettings;
  groundTruth: readonly LineGroundTruth[];
  requestCount: number;
  elapsedMs: number;
}): ModeEvaluationSummary {
  const { book, chapters, characters, clonedVoices, settings, groundTruth } = input;
  const gtMap = new Map(groundTruth.map((g) => [`${g.chapterIndex}:${g.lineIndex}`, g]));

  // 检查角色性别误判与重复角色
  const nonNarrators = characters.filter((c) => !c.isNarrator);
  let genderMismatchCount = 0;
  for (const exp of M1_EXPECTED_CAST) {
    const found = nonNarrators.find((c) => c.name === exp.name);
    if (!found || found.gender !== exp.gender) {
      genderMismatchCount += 1;
    }
  }
  const duplicateCharacterCount = Math.max(0, nonNarrators.length - M1_EXPECTED_CAST.length);

  const expectedVoiceBySpeaker: Record<string, { engine: string; idOrPreset: string; digest?: string }> = {
    旁白: { engine: 'mimo_clone', idOrPreset: 'voice-narrator', digest: '1111aaaa2222bbbb' },
    unknown: { engine: 'mimo_clone', idOrPreset: 'voice-narrator', digest: '1111aaaa2222bbbb' },
    顾沉: { engine: 'mimo_clone', idOrPreset: 'voice-guchen', digest: '3333cccc4444dddd' },
    林晚: { engine: 'mimo_clone', idOrPreset: 'voice-linwan', digest: '5555eeee6666ffff' },
    林伯: { engine: 'mimo_preset', idOrPreset: '白桦' },
    周明: { engine: 'mimo_preset', idOrPreset: '苏打' },
    周小满: { engine: 'mimo_preset', idOrPreset: '冰糖' },
  };

  let dialogueLines = 0;
  let narrationLines = 0;
  let correctKnownCount = 0;
  let misattributedCount = 0;
  let unknownFallbackCount = 0;
  let manualTotalCount = 0;
  let manualPreservedCount = 0;
  let voiceAssertionsPassed = 0;
  let voiceAssertionsTotal = 0;

  const rows: LineEvaluationRow[] = [];

  for (const ch of chapters) {
    for (const line of ch.lines) {
      const gt = gtMap.get(`${ch.index}:${line.index}`);
      if (!gt) continue;
      if (line.isDialogue) dialogueLines += 1;
      else narrationLines += 1;

      const resolvedChar = findSpeakerCharacter(characters, line.speakerId);
      const isNarratorOrUnknown =
        !resolvedChar ||
        resolvedChar.isNarrator ||
        line.speakerId === NARRATOR_ID ||
        line.speakerId === UNKNOWN_SPEAKER_ID;
      const actualSpeaker = isNarratorOrUnknown ? '旁白' : resolvedChar.name;

      const effectiveExpected = gt.manualOverrideSpeaker ?? gt.expectedSpeaker;
      let status: LineEvaluationRow['status'];
      if (gt.manualOverrideSpeaker) {
        manualTotalCount += 1;
        if (actualSpeaker === gt.manualOverrideSpeaker && line.manualSpeaker) {
          manualPreservedCount += 1;
          correctKnownCount += 1;
          status = 'manual_preserved';
        } else {
          misattributedCount += 1;
          status = 'misattributed';
        }
      } else if (gt.expectedSpeaker === 'unknown') {
        if (isNarratorOrUnknown) {
          unknownFallbackCount += 1;
          status = 'unknown_fallback';
        } else {
          misattributedCount += 1;
          status = 'misattributed';
        }
      } else if (actualSpeaker === gt.expectedSpeaker) {
        correctKnownCount += 1;
        status = 'correct';
      } else {
        misattributedCount += 1;
        status = 'misattributed';
      }

      const resolvedVoice = resolveVoiceForLine({
        line,
        book,
        characters,
        clonedVoices,
        settings,
      });
      voiceAssertionsTotal += 1;
      const expVoice = expectedVoiceBySpeaker[effectiveExpected];
      const voiceOk =
        Boolean(expVoice) &&
        resolvedVoice.engine === expVoice.engine &&
        (expVoice.engine === 'mimo_clone'
          ? resolvedVoice.clonedVoice?.id === expVoice.idOrPreset &&
            resolvedVoice.clonedVoice?.audioDigest === expVoice.digest
          : resolvedVoice.presetVoice === expVoice.idOrPreset);
      if (voiceOk) voiceAssertionsPassed += 1;

      rows.push({
        chapterIndex: ch.index,
        lineIndex: line.index,
        isDialogue: line.isDialogue,
        manualSpeaker: Boolean(line.manualSpeaker),
        text: line.text,
        expectedSpeaker: effectiveExpected,
        actualSpeaker,
        resolvedEngine: resolvedVoice.engine,
        resolvedVoiceLabel:
          resolvedVoice.clonedVoice?.name ?? resolvedVoice.presetVoice ?? resolvedVoice.engine,
        resolvedDigest: resolvedVoice.clonedVoice?.audioDigest ?? '-',
        styleTag: line.styleTag ?? '',
        inlineTag: line.inlineTag ?? '',
        status,
      });
    }
  }

  return {
    mode: input.mode,
    totalLines: rows.length,
    dialogueLines,
    narrationLines,
    correctKnownCount,
    misattributedCount,
    unknownFallbackCount,
    genderMismatchCount,
    duplicateCharacterCount,
    manualTotalCount,
    manualPreservedCount,
    voiceAssertionsPassed,
    voiceAssertionsTotal,
    requestCount: input.requestCount,
    elapsedMs: input.elapsedMs,
    rows,
  };
}

/** 生成可存档至 logs/m1/m1-1-baseline-report.md 的逐句对照与汇总报告 */
export function formatM1BaselineReportMarkdown(
  normal: ModeEvaluationSummary,
  detailed: ModeEvaluationSummary,
): string {
  const renderSummaryRow = (label: string, a: string | number, b: string | number): string =>
    `| ${label} | ${a} | ${b} |`;

  const renderTable = (summary: ModeEvaluationSummary): string => {
    const header =
      '| 章 | 句号 | 类型 | 人工 | 原文 | 标准答案 | 程序归属 | 生效音色 | 音色摘要 | 标签 | 判定 |\n' +
      '|---:|---:|---|---|---|---|---|---|---|---|---|';
    const body = summary.rows
      .map((r) => {
        const snippet = r.text.length > 26 ? `${r.text.slice(0, 26)}…` : r.text;
        const safeSnippet = snippet.replace(/\|/g, '\\|');
        const tags = [r.styleTag, r.inlineTag].filter(Boolean).join(' ') || '-';
        const statusText =
          r.status === 'correct'
            ? '✅ 正确'
            : r.status === 'manual_preserved'
              ? '✅ 人工保留'
              : r.status === 'unknown_fallback'
                ? '✅ 未知归旁白'
                : '❌ 错派';
        return `| ${r.chapterIndex + 1} | ${r.lineIndex + 1} | ${r.isDialogue ? '对白' : '旁白'} | ${
          r.manualSpeaker ? '是' : '-'
        } | ${safeSnippet} | ${r.expectedSpeaker} | ${r.actualSpeaker} | ${r.resolvedVoiceLabel} | \`${
          r.resolvedDigest
        }\` | ${tags} | ${statusText} |`;
      })
      .join('\n');
    return `${header}\n${body}`;
  };

  return [
    '# M1-1 角色识别质量基线对照报告（《雾港夜班车》三章合成样本）',
    '',
    '> **证据边界声明**：本报告由确定性 Mock 传输通过真实 `txtParser → startAnnotateBook → annotateChapter → applyAnnotation → resolveVoiceForLine` 链路生成，用于验证程序解析、别名归并、同姓隔离、未知回退、人工保留与音色路由逻辑，**不代表真实 LLM 模型的中文说话人识别准确率**。真实 LLM 模型（含 Agnes 与用户授权真实文本）抽验状态：**待验**（本轮无真实 API Key 与授权文本）。',
    '',
    '## 一、普通解析 vs 精标解析汇总指标',
    '',
    '| 指标 | 普通解析 (`detailedDirecting=false`) | 精标解析 (`detailedDirecting=true`) |',
    '|---|---:|---:|',
    renderSummaryRow('总句数', normal.totalLines, detailed.totalLines),
    renderSummaryRow('对白句 / 旁白句', `${normal.dialogueLines} / ${normal.narrationLines}`, `${detailed.dialogueLines} / ${detailed.narrationLines}`),
    renderSummaryRow('明确说话人正确归属', normal.correctKnownCount, detailed.correctKnownCount),
    renderSummaryRow('错误归属', normal.misattributedCount, detailed.misattributedCount),
    renderSummaryRow('未知归属（保守回退旁白）', normal.unknownFallbackCount, detailed.unknownFallbackCount),
    renderSummaryRow('性别误判', normal.genderMismatchCount, detailed.genderMismatchCount),
    renderSummaryRow('重复角色', normal.duplicateCharacterCount, detailed.duplicateCharacterCount),
    renderSummaryRow('人工标注保留', `${normal.manualPreservedCount}/${normal.manualTotalCount}`, `${detailed.manualPreservedCount}/${detailed.manualTotalCount}`),
    renderSummaryRow('逐句音色与克隆摘要命中', `${normal.voiceAssertionsPassed}/${normal.voiceAssertionsTotal}`, `${detailed.voiceAssertionsPassed}/${detailed.voiceAssertionsTotal}`),
    renderSummaryRow('LLM 请求次数', normal.requestCount, detailed.requestCount),
    renderSummaryRow('耗时 (ms)', normal.elapsedMs, detailed.elapsedMs),
    '',
    '## 二、普通解析逐句对照表',
    '',
    renderTable(normal),
    '',
    '## 三、精标解析逐句对照表',
    '',
    renderTable(detailed),
    '',
  ].join('\n');
}
