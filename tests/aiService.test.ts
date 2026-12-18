import { beforeEach, describe, expect, it } from 'vitest';
import {
  annotateChapter,
  applyAnnotationToLines,
  buildAnnotationMessages,
  buildBm25Index,
  extractJsonObject,
  isUnknownSpeakerLabel,
  matchVoicesToCharacters,
  normalizeAnnotation,
  resetLlmCapabilitiesForTest,
  searchBm25,
} from '../src/core/aiService';
import { clearDiagnostics, getDiagnostics } from '../src/core/diagnostics';
import type { CharacterProfile, ClonedVoice, LlmSettings, ScriptLine } from '../src/types/models';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import { M1_NARRATION_BOUNDARY } from './fixtures/m1NarrationBoundary';

beforeEach(() => {
  resetLlmCapabilitiesForTest();
  clearDiagnostics();
});

function char(partial: Partial<CharacterProfile> & { id: string; name: string }): CharacterProfile {
  return {
    bookId: 'b',
    aliases: [],
    isNarrator: false,
    colorIndex: 1,
    engine: 'system_tts',
    voiceDescription: '',
    sentenceCount: 0,
    ...partial,
  };
}

function voice(partial: Partial<ClonedVoice> & { id: string; name: string }): ClonedVoice {
  return {
    gender: 'female',
    ageGroup: 'youth',
    tags: [],
    defaultStyle: '',
    mimeType: 'audio/wav',
    base64Data: 'UklGRg==',
    durationSec: 5,
    sizeBytes: 100,
    createdAt: 1,
    ...partial,
  };
}

describe('extractJsonObject JSON 容错', () => {
  it('剥离 ```json 围栏并修复尾逗号', () => {
    const text = '好的：\n```json\n{"characters":[{"name":"顾念"},],"lines":[{"i":1,"speaker":"顾念"}]}\n```';
    const obj = extractJsonObject(text) as { characters: unknown[]; lines: unknown[] };
    expect(obj.characters).toHaveLength(1);
    expect(obj.lines).toHaveLength(1);
  });
  it('非 JSON 返回 null', () => {
    expect(extractJsonObject('抱歉我无法完成')).toBeNull();
  });
  it('剥离 <think> 思考块内花括号后正确提取后续 JSON', () => {
    const text =
      '<think>思考过程：这里有 {角色} 和 {"draft": 1}</think>\n' +
      '{"characters":[{"name":"沐想想","gender":"女","ageGroup":"高中生"}],"lines":[{"i":2,"speaker":"沐想想"}]}';
    const obj = extractJsonObject(text) as { characters: Array<{ name: string }>; lines: unknown[] };
    expect(obj.characters[0]?.name).toBe('沐想想');
    expect(obj.lines).toHaveLength(1);
  });
  it('未闭合 <think> 块被截断时返回 null，不误取思考片段', () => {
    const text = '<think>我先草拟 {"characters":[{"name":"草稿"}]} 但还没写完';
    expect(extractJsonObject(text)).toBeNull();
  });
  it('中英文性别与年龄别名自动归一化', () => {
    const raw = {
      characters: [
        { name: '老陶', gender: '男性', ageGroup: '中年' },
        { name: '小满', gender: '男孩', ageGroup: '童年' },
        { name: '阿棠', gender: 'Female', ageGroup: '青年' },
      ],
      lines: [],
    };
    const res = normalizeAnnotation(raw, 5, []);
    expect(res.characters[0]).toMatchObject({ gender: 'male', ageGroup: 'middle' });
    expect(res.characters[1]).toMatchObject({ gender: 'male', ageGroup: 'child' });
    expect(res.characters[2]).toMatchObject({ gender: 'female', ageGroup: 'youth' });
  });
});

describe('normalizeAnnotation 规整', () => {
  it('未知角色回退旁白、越界行号丢弃、非法枚举忽略', () => {
    const raw = {
      characters: [
        { name: '顾念', aliases: ['小念'], gender: 'female', ageGroup: 'youth' },
        { name: '', gender: 'x' },
        { name: '坏枚举', gender: 'alien', ageGroup: 'ancient' },
      ],
      lines: [
        { i: 0, speaker: 'unknown', tag: '(怒)' },
        { i: 1, speaker: '顾念', hint: '压低声音' },
        { i: 999, speaker: '顾念' },
      ],
    };
    const res = normalizeAnnotation(raw, 5, ['顾念']);
    expect(res.characters.map((c) => c.name)).toEqual(['顾念', '坏枚举']);
    expect(res.characters[0].aliases).toEqual(['小念']);
    expect(res.characters[1].gender).toBeUndefined();
    expect(res.lines).toHaveLength(2);
    expect(res.lines[0].speaker).toBe('旁白');
    expect(res.lines[1].speaker).toBe('顾念');
    expect(res.lines[1].hint).toBe('压低声音');
  });
});

describe('buildAnnotationMessages 保护旁白合并', () => {
  it('默认模式明确「普通旁白不要填 tag/hint」并携带行号', () => {
    const msgs = buildAnnotationMessages({
      lines: ['长街的夜市', '你怎么才来？'],
      knownNames: ['顾念'],
      detailedDirecting: false,
    });
    const user = msgs.find((m) => m.role === 'user')!.content;
    expect(user).toContain('000: 长街的夜市');
    expect(user).toContain('普通旁白不要填 tag/hint');
  });

  it('精标模式追加「引号外叙述一律旁白」规则与对白行号提示', () => {
    const msgs = buildAnnotationMessages({
      lines: ['顾沉低声问：', '今晚走南线吗？'],
      lineIsDialogue: [false, true],
      knownNames: ['顾沉'],
      detailedDirecting: true,
    });
    const user = msgs.find((m) => m.role === 'user')!.content;
    expect(user).toContain('只有引号（“…”或「…」）内直接说出的话才是该角色的台词');
    expect(user).toContain('引号外的环境、动作、神态、场景描写以及');
    expect(user).toContain('对白行号 001');
  });

  it('普通模式同样追加「引号外叙述一律旁白」规则，避免旁白被按人名错派', () => {
    const msgs = buildAnnotationMessages({ lines: ['顾沉低声问：', '今晚走南线吗？'], lineIsDialogue: [false, true], knownNames: ['顾沉'], detailedDirecting: false });
    const user = msgs.find((m) => m.role === 'user')!.content;
    expect(user).toContain('只有引号（“…”或「…」）内直接说出的话才是该角色的台词');
    expect(user).toContain('对白行号 001');
  });

  it('拟声/群体占位标签「喊声」「声音」按未知回退旁白、不生成伪角色', () => {
    expect(isUnknownSpeakerLabel('喊声')).toBe(true);
    expect(isUnknownSpeakerLabel('声音')).toBe(true);
    expect(isUnknownSpeakerLabel('神秘喊声')).toBe(true);
    expect(isUnknownSpeakerLabel('未知船工')).toBe(true);
    expect(isUnknownSpeakerLabel('雾中人')).toBe(false);
    expect(isUnknownSpeakerLabel('未知人物')).toBe(true);
    expect(isUnknownSpeakerLabel('顾沉')).toBe(false);
    const res = normalizeAnnotation({ characters: [{ name: '喊声' }], lines: [{ i: 0, speaker: '喊声' }] }, 1, []);
    expect(res.characters).toHaveLength(0);
    expect(res.lines[0].speaker).toBe('旁白');
  });

  it('独立边界样本：引号内为对白，其余叙述按行号提示送精标 prompt', () => {
    const lines = M1_NARRATION_BOUNDARY.map((x) => x.text);
    const isDialogue = lines.map((t) => /[「“"]/.test(t));
    expect(isDialogue.filter(Boolean).length).toBe(3);
    expect(M1_NARRATION_BOUNDARY.filter((x) => x.expectedSpeaker !== '旁白').length).toBe(3);
    const user = buildAnnotationMessages({ lines, lineIsDialogue: isDialogue, detailedDirecting: true, knownNames: ['顾沉', '林晚'] })
      .find((m) => m.role === 'user')!.content;
    expect(user).toContain('对白行号 001、003、008');
    expect(user).toContain('引号外的环境、动作、神态、场景描写以及');
  });
});

describe('matchVoicesToCharacters 音色匹配', () => {
  const voices = [
    voice({ id: 'v1', name: '清冷女主', gender: 'female', ageGroup: 'youth', tags: ['清冷'] }),
    voice({ id: 'v2', name: '沧桑大叔', gender: 'male', ageGroup: 'elder' }),
  ];
  it('同名精确匹配 → 克隆 100 分', () => {
    const matches = matchVoicesToCharacters([char({ id: 'c1', name: '清冷女主' })], voices);
    expect(matches[0].engine).toBe('mimo_clone');
    expect(matches[0].clonedVoiceId).toBe('v1');
    expect(matches[0].score).toBe(100);
  });
  it('属性打分匹配女性青年；无匹配回退预置', () => {
    const m1 = matchVoicesToCharacters(
      [char({ id: 'c2', name: '阿棠', gender: 'female', ageGroup: 'youth' })],
      voices,
    );
    expect(m1[0].engine).toBe('mimo_clone');
    expect(m1[0].clonedVoiceId).toBe('v1');

    const m2 = matchVoicesToCharacters([char({ id: 'c3', name: '路人' })], voices);
    expect(m2[0].engine).toBe('mimo_preset');
  });

  it('排除性别冲突：男性角色绝不因年龄重合被分配女性克隆音色', () => {
    const femaleOnly = [voice({ id: 'vf', name: '女青年', gender: 'female', ageGroup: 'youth', tags: ['温柔'] })];
    const matches = matchVoicesToCharacters(
      [char({ id: 'cm', name: '乔南', gender: 'male', ageGroup: 'youth', voiceDescription: '温柔少年' })],
      femaleOnly,
    );
    expect(matches[0].engine).toBe('mimo_preset');
    expect(matches[0].presetVoice).toBe('苏打');
  });

  it('手动指定过音色的角色在智能匹配中优先保留', () => {
    const matches = matchVoicesToCharacters(
      [
        char({
          id: 'c1',
          name: '清冷女主',
          engine: 'mimo_preset',
          presetVoice: '茉莉',
          manualVoice: true,
        }),
      ],
      voices,
    );
    expect(matches).toHaveLength(0);
  });

  it('开启 includeUnboundNarrator 时为系统离线旁白匹配 MiMo 音色', () => {
    const narrator = char({ id: 'b:narrator', name: '旁白', isNarrator: true, engine: 'system_tts' });
    const matches = matchVoicesToCharacters([narrator], [], {
      includeUnboundNarrator: true,
      defaultPresetVoice: '白桦',
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ engine: 'mimo_preset', presetVoice: '白桦' });
  });
});

describe('applyAnnotationToLines 回填规则（省略旁白 / 漏行 / 人工改派）', () => {
  const nameToId = new Map<string, string>([
    ['旁白', 'b:narrator'],
    ['阿棠', 'c:atang'],
    ['老陶', 'c:laotao'],
  ]);

  function line(partial: Partial<ScriptLine> & { id: string; index: number }): ScriptLine {
    return {
      text: '内容',
      isDialogue: false,
      speakerId: 'narrator',
      ...partial,
    };
  }

  it('重跑解析时，曾被错分给角色的非对白旁白在省略模式下会纠正回旁白', () => {
    const existing: ScriptLine[] = [
      line({ id: 'l0', index: 0, isDialogue: false, speakerId: 'c:atang', inlineTag: '[轻叹]' }),
      line({ id: 'l1', index: 1, isDialogue: true, speakerId: 'unknown' }),
    ];
    const { lines, omittedDialogueCount } = applyAnnotationToLines(
      existing,
      {
        characters: [],
        lines: [{ i: 1, speaker: '老陶' }],
        omitPlainNarrator: true,
      },
      nameToId,
      'b:narrator',
    );
    expect(lines[0].speakerId).toBe('b:narrator');
    expect(lines[0].inlineTag).toBeUndefined();
    expect(lines[1].speakerId).toBe('c:laotao');
    expect(omittedDialogueCount).toBe(0);
  });

  it('用户手动改派（manualSpeaker）的行在重跑解析时不被覆盖', () => {
    const existing: ScriptLine[] = [
      line({ id: 'l0', index: 0, isDialogue: false, speakerId: 'c:laotao', manualSpeaker: true }),
      line({ id: 'l1', index: 1, isDialogue: true, speakerId: 'c:atang', manualSpeaker: true }),
    ];
    const { lines } = applyAnnotationToLines(
      existing,
      {
        characters: [],
        lines: [{ i: 1, speaker: '老陶', tag: '(笑)' }],
        omitPlainNarrator: true,
      },
      nameToId,
      'b:narrator',
    );
    expect(lines[0].speakerId).toBe('c:laotao');
    expect(lines[1].speakerId).toBe('c:atang');
    expect(lines[1].styleTag).toBe('(笑)');
  });

  it('用户手动清空语气后（manualDirecting）重跑解析不复活标签', () => {
    const existing: ScriptLine[] = [
      line({
        id: 'l0',
        index: 0,
        isDialogue: true,
        speakerId: 'c:atang',
        styleTag: undefined,
        inlineTag: undefined,
        directingHint: undefined,
        manualDirecting: true,
      }),
    ];
    const { lines } = applyAnnotationToLines(
      existing,
      {
        characters: [],
        lines: [{ i: 0, speaker: '阿棠', tag: '(哽咽)', inlineTag: '[轻叹]', hint: '放慢语速' }],
      },
      nameToId,
      'b:narrator',
    );
    expect(lines[0].manualDirecting).toBe(true);
    expect(lines[0].styleTag).toBeUndefined();
    expect(lines[0].inlineTag).toBeUndefined();
    expect(lines[0].directingHint).toBeUndefined();
  });

  it('模型漏返回对白行时记入 omittedDialogueCount，不盲目抹掉既有说话人', () => {
    const existing: ScriptLine[] = [
      line({ id: 'l0', index: 0, isDialogue: true, speakerId: 'c:atang' }),
    ];
    const { lines, omittedDialogueCount } = applyAnnotationToLines(
      existing,
      { characters: [], lines: [], omitPlainNarrator: true },
      nameToId,
      'b:narrator',
    );
    expect(lines[0].speakerId).toBe('c:atang');
    expect(omittedDialogueCount).toBe(1);
  });

  it('省略普通旁白时保护未锁说话人的人工语气字段', () => {
    const source = line({
      id: 'narrator-directing',
      index: 0,
      isDialogue: false,
      speakerId: 'narrator-id',
      inlineTag: '[轻叹]',
      directingHint: '压低声音',
      styleTag: '(克制)',
      manualDirecting: true,
    });
    const result = applyAnnotationToLines(
      [source],
      { characters: [], lines: [], omitPlainNarrator: true },
      new Map(),
      'narrator-id',
    );

    expect(result.lines[0]).toMatchObject({
      speakerId: 'narrator-id',
      inlineTag: '[轻叹]',
      directingHint: '压低声音',
      styleTag: '(克制)',
      manualDirecting: true,
    });
  });

});

describe('BM25 检索排序', () => {
  it('命中含查询词的文档、无关文档不入选', () => {
    const docs = ['顾念走进长街的夜市', '阿棠在摊前摆弄灯笼', '长街的灯一盏盏亮起来'];
    const index = buildBm25Index(docs);
    const hits = searchBm25(index, '长街 夜市', 5);
    expect(hits.length).toBeGreaterThan(0);
    const indices = hits.map((h) => h.index);
    expect(indices).toContain(0);
    expect(indices).not.toContain(1);
  });
});

describe('annotateChapter 长章分批', () => {
  const llm: LlmSettings = {
    provider: 'deepseek',
    apiKey: 'k',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'm',
  };

  it('200 句按 80/80/40 分批、合并全部行且保留全局行号、角色去重', async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `第${i}句台词内容`);
    let calls = 0;
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      calls += 1;
      const body = JSON.parse(req.body ?? '{}') as {
        messages: Array<{ role: string; content: string }>;
      };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      const out = nums.map((i) => ({ i, speaker: i % 2 === 0 ? '角色A' : '角色B' }));
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  characters: [{ name: '角色A' }, { name: '角色B' }],
                  lines: out,
                }),
              },
            },
          ],
        }),
      };
    };
    const res = await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: false },
      { transport },
    );
    expect(calls).toBe(3);
    expect(res.lines).toHaveLength(200);
    expect(res.lines[0].i).toBe(0);
    expect(res.lines[199].i).toBe(199);
    expect(res.characters.map((c) => c.name).sort()).toEqual(['角色A', '角色B'].sort());
  });

  it('输出被长度截断（finish_reason=length）时记录诊断并自动折半拆批，不关闭 response_format', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `第${i}句内容`);
    const bodies: Array<Record<string, unknown>> = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as {
        messages: Array<{ role: string; content: string }>;
        response_format?: unknown;
      };
      bodies.push(body as unknown as Record<string, unknown>);
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      if (nums.length > 20) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"characters":[],"lines":[{"i":0,"speaker":"甲"' },
              },
            ],
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '甲', gender: 'male' }],
                  lines: nums.map((i) => ({ i, speaker: '甲' })),
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: false, batchSize: 40 },
      { transport },
    );

    // 首次 40 句截断 → 折半 20 + 20 = 3 次请求，全程保留 response_format
    expect(bodies).toHaveLength(3);
    expect(bodies.every((b) => 'response_format' in b)).toBe(true);
    expect(res.lines).toHaveLength(40);
    const diag = getDiagnostics().find((entry) => entry.event === 'ai.annotate.parse_failed');
    expect(diag?.detail).toMatchObject({
      finishReason: 'length',
      batchSize: 40,
      errorKind: 'truncated',
    });
  });

  it('单次非截断 JSON 格式错会限次重试且绝不关闭 response_format，并兼容数组 content', async () => {
    const lines = ['台词一', '台词二'];
    const bodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      attempt += 1;
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      bodies.push(body);
      if (attempt === 1) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: '抱歉，我没按 JSON 输出' } }],
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: [
                  { type: 'thinking', text: 'internal {thought}' },
                  {
                    type: 'text',
                    text: JSON.stringify({
                      characters: [{ name: '阿棠', gender: '女' }],
                      lines: [{ i: 0, speaker: '阿棠' }, { i: 1, speaker: '旁白' }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: false },
      { transport },
    );

    expect(bodies).toHaveLength(2);
    expect(bodies.every((b) => 'response_format' in b)).toBe(true);
    expect(res.characters[0]).toMatchObject({ name: '阿棠', gender: 'female' });
    expect(res.lines).toHaveLength(2);
  });

  it('推理阶段耗尽输出（finish_reason=length 且 content 为空）时按截断折半拆批，不提前报内容为空', async () => {
    const lines = Array.from({ length: 24 }, (_, i) => `第${i}句对白`);
    const calls: number[] = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      calls.push(nums.length);
      if (nums.length > 12) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '', reasoning_content: 'long reasoning...' },
              },
            ],
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '乔南', gender: 'male' }],
                  lines: nums.map((i) => ({ i, speaker: '乔南' })),
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: false, batchSize: 24 },
      { transport },
    );

    expect(calls).toEqual([24, 12, 12]);
    expect(res.lines).toHaveLength(24);
    const diag = getDiagnostics().find((entry) => entry.event === 'ai.annotate.parse_failed');
    expect(diag?.detail).toMatchObject({
      finishReason: 'length',
      hasReasoning: true,
      errorKind: 'truncated_empty',
    });
  });

  it('遇到 length 截断后按端点+模型记住安全批大小，后续批次直接按 40 句发不再重复撞墙', async () => {
    const lines = Array.from({ length: 160 }, (_, i) => `第${i}句内容`);
    const batchSizes: number[] = [];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      batchSizes.push(nums.length);
      if (nums.length > 40) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ finish_reason: 'length', message: { content: '{"lines":[{' } }],
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: nums.map((i) => ({ i, speaker: '旁白' })),
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: false },
      { transport },
    );

    // 仅第 1 批试探 80 句截断一次，随后 40+40，剩余 80 句直接走 40+40
    expect(batchSizes).toEqual([80, 40, 40, 40, 40]);
    expect(res.lines).toHaveLength(160);
  });

  it('对白批次返回空对象 {} 时拒绝视为成功，纯旁白章返回空 lines 仍合法完成', async () => {
    const dialogueLines = Array.from({ length: 24 }, (_, i) => `对白${i}`);
    const allDialogue = dialogueLines.map(() => true);
    const emptyTransport = async (): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      text: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] }),
    });

    await expect(
      annotateChapter(
        llm,
        { lines: dialogueLines, lineIsDialogue: allDialogue, knownNames: [], detailedDirecting: false },
        { transport: emptyTransport },
      ),
    ).rejects.toThrow(/有效标注 JSON/);

    // 纯旁白章节合法返回 {"characters":[],"lines":[]}
    const narratorLines = ['夜色渐深。', '长街无声。'];
    const narratorTransport = async (): Promise<HttpResponse> => ({
      status: 200,
      headers: {},
      text: JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '{"characters":[],"lines":[]}' } }],
      }),
    });
    const narratorRes = await annotateChapter(
      llm,
      {
        lines: narratorLines,
        lineIsDialogue: [false, false],
        knownNames: [],
        detailedDirecting: false,
      },
      { transport: narratorTransport },
    );
    expect(narratorRes.partial).toBe(false);
    expect(narratorRes.omittedDialogueIndices).toEqual([]);
  });

  it('主批次漏标部分对白时定向补试；补试仍漏则标记 partial 并列出漏标行号', async () => {
    const lines = ['旁白一', '对白一', '旁白二', '对白二', '对白三'];
    const lineIsDialogue = [false, true, false, true, true];
    let call = 0;
    const transport = async (): Promise<HttpResponse> => {
      call += 1;
      if (call === 1) {
        // 主批次漏掉了行 3 与行 4
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    characters: [{ name: '沐想想', gender: 'female' }],
                    lines: [{ i: 1, speaker: '沐想想' }],
                  }),
                },
              },
            ],
          }),
        };
      }
      // 定向补试补回了行 3，仍漏行 4
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: [{ i: 3, speaker: '沐想想' }],
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, lineIsDialogue, knownNames: [], detailedDirecting: false },
      { transport },
    );
    expect(call).toBe(2);
    expect(res.lines.map((l) => l.i)).toEqual([1, 3]);
    expect(res.partial).toBe(true);
    expect(res.omittedDialogueIndices).toEqual([4]);
  });

  it('漏标超过 40 句时仍执行上限 2 次共 40 句补试，并按实际剩余漏句标记 partial', async () => {
    const lines = Array.from({ length: 42 }, (_, i) => `对白${i}`);
    const lineIsDialogue = lines.map(() => true);
    let calls = 0;
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      calls += 1;
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (calls === 1) {
        // 主批次仅返回第 0 句，遗漏 41 句（超过 40 句）
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    characters: [{ name: '乔南', gender: 'male' }],
                    lines: [{ i: 0, speaker: '乔南' }],
                  }),
                },
              },
            ],
          }),
        };
      }
      // 补试请求：把要求补齐的行号全部返回
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: nums.map((i) => ({ i, speaker: '乔南' })),
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, lineIsDialogue, knownNames: [], detailedDirecting: false },
      { transport },
    );

    // 1 次主批次 + 2 次补试（20 + 20 = 40 句）= 3 次请求，仅剩最后 1 句（行 41）
    expect(calls).toBe(3);
    expect(res.lines).toHaveLength(41);
    expect(res.partial).toBe(true);
    expect(res.omittedDialogueIndices).toEqual([41]);
  });

  it('已手动指定说话人（manualSpeaker）的对白不触发补试，也不误标为部分解析', async () => {
    const lines = ['对白一', '对白二'];
    const lineIsDialogue = [true, true];
    const manualSpeakerFlags = [false, true];
    let calls = 0;
    const transport = async (): Promise<HttpResponse> => {
      calls += 1;
      // 模型只返回行 0，省略已人工确认的行 1
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '阿棠', gender: 'female' }],
                  lines: [{ i: 0, speaker: '阿棠' }],
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, lineIsDialogue, manualSpeakerFlags, knownNames: [], detailedDirecting: false },
      { transport },
    );
    expect(calls).toBe(1);
    expect(res.partial).toBe(false);
    expect(res.omittedDialogueIndices).toEqual([]);

    const { omittedDialogueCount } = applyAnnotationToLines(
      [
        { id: 'l0', index: 0, text: '对白一', isDialogue: true, speakerId: 'unknown' },
        { id: 'l1', index: 1, text: '对白二', isDialogue: true, speakerId: 'c:manual', manualSpeaker: true },
      ],
      res,
      new Map([['阿棠', 'c:atang']]),
      'b:narrator',
    );
    expect(omittedDialogueCount).toBe(0);
  });

  it('非首批次（batchStart > 0）动态标明行号范围；若模型回传上一批旧行号绝不盲目平移，改走补试或标部分解析', async () => {
    const msgs = buildAnnotationMessages({
      lines: ['旁白行', '对白行'],
      knownNames: ['乔南'],
      detailedDirecting: false,
      startIndex: 40,
      lineIsDialogue: [false, true],
    });
    const userMsg = msgs.find((m) => m.role === 'user')!.content;
    expect(userMsg).toContain('"i":41');
    expect(userMsg).toContain('范围 40–41');
    expect(userMsg).toContain('切勿从 0 重新编号');

    // 模拟两批对白位置完全相同（0,2 与 4,6）：
    // 第 2 批（4..7）模型错误回传了第 1 批的旧行号 0、2（角色为「上批角色」），补试也未返回 4、6。
    // 系统绝不能把 0、2 盲目平移为 4、6 把「上批角色」张冠李戴贴到第 2 批，必须标为 partial 并列出漏标 [4, 6]。
    const lines = [
      '「上批对白0」', '旁白1', '「上批对白2」', '旁白3',
      '「本批对白4」', '旁白5', '「本批对白6」', '旁白7',
    ];
    const lineIsDialogue = [true, false, true, false, true, false, true, false];
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      const batchStart = nums[0] ?? 0;
      if (batchStart === 0) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    characters: [{ name: '上批角色', gender: 'male' }],
                    lines: [
                      { i: 0, speaker: '上批角色' },
                      { i: 2, speaker: '上批角色' },
                    ],
                  }),
                },
              },
            ],
          }),
        };
      }
      // 第 2 批及补试均错误回传 0、2（不属于 4..7）
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: [
                    { i: 0, speaker: '上批角色' },
                    { i: 2, speaker: '上批角色' },
                  ],
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, lineIsDialogue, knownNames: [], detailedDirecting: false, batchSize: 4 },
      { transport },
    );

    expect(res.lines.find((l) => l.i === 4)).toBeUndefined();
    expect(res.lines.find((l) => l.i === 6)).toBeUndefined();
    expect(res.partial).toBe(true);
    expect(res.omittedDialogueIndices).toEqual([4, 6]);
    const diag = getDiagnostics().find((d) => d.event === 'ai.annotate.parse_failed');
    expect(diag?.detail).toMatchObject({
      errorKind: 'out_of_range_indices',
      batchStart: 4,
      rawLinesCount: 2,
      inRangeLinesCount: 0,
      minLineIndex: 0,
      maxLineIndex: 2,
    });
  });

  it('精标模式默认以 40 句起跑，且与普通模式的自适应批大小上限互相独立', async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `第${i}句内容`);
    const detailBatches: number[] = [];
    const liteBatches: number[] = [];
    const makeTransport = (bucket: number[]) => async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      bucket.push(nums.length);
      if (bucket === detailBatches && nums.length > 20) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"lines":[{' } }] }),
        };
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: nums.map((i) => ({ i, speaker: '旁白' })),
                }),
              },
            },
          ],
        }),
      };
    };

    await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: true },
      { transport: makeTransport(detailBatches) },
    );
    // 精标从 40 起跑（不先撞 80 墙），截断折半到 20 后稳定走 20
    expect(detailBatches).toEqual([40, 20, 20, 20, 20]);

    // 切回普通模式不受精标 20 上限拖累，仍以 80 起跑
    await annotateChapter(
      llm,
      { lines, knownNames: [], detailedDirecting: false },
      { transport: makeTransport(liteBatches) },
    );
    expect(liteBatches).toEqual([80]);
  });

  it('P2：精标模式按行检查覆盖率（空回包/只返回部分旁白均标未完成，允许返回无情绪标签的纯旁白行）', async () => {
    const narratorLines = ['夜色渐深。', '长街无声。'];
    const noDialogue = [false, false];

    // 1) 始终返回空 lines：主批次严格重试 1 次 + 定向补试 1 次（共 3 次），仍空则标 incompleteDetailed + partial
    let emptyCalls = 0;
    const emptyTransport = async (): Promise<HttpResponse> => {
      emptyCalls += 1;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '{"characters":[],"lines":[]}' } }],
        }),
      };
    };
    const emptyRes = await annotateChapter(
      llm,
      { lines: narratorLines, lineIsDialogue: noDialogue, knownNames: [], detailedDirecting: true },
      { transport: emptyTransport },
    );
    expect(emptyCalls).toBe(3);
    expect(emptyRes.incompleteDetailed).toBe(true);
    expect(emptyRes.omittedDetailedIndices).toEqual([0, 1]);
    expect(emptyRes.partial).toBe(true);
    expect(emptyRes.lines).toEqual([]);
    const diag = getDiagnostics().find((d) => d.event === 'ai.annotate.parse_failed');
    expect(diag?.detail).toMatchObject({ errorKind: 'empty_detailed_batch', batchSize: 2 });

    // 2) 两句旁白只返回第 1 句（漏掉第 2 句，补试也未返回第 2 句）：仍标 incompleteDetailed + partial，列出漏行 [1]
    let partialCalls = 0;
    const partialTransport = async (): Promise<HttpResponse> => {
      partialCalls += 1;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: [{ i: 0, speaker: '旁白', tag: '(轻缓)' }],
                }),
              },
            },
          ],
        }),
      };
    };
    const partialRes = await annotateChapter(
      llm,
      { lines: narratorLines, lineIsDialogue: noDialogue, knownNames: [], detailedDirecting: true },
      { transport: partialTransport },
    );
    expect(partialCalls).toBe(2);
    expect(partialRes.incompleteDetailed).toBe(true);
    expect(partialRes.omittedDetailedIndices).toEqual([1]);
    expect(partialRes.partial).toBe(true);
    expect(partialRes.lines).toEqual([{ i: 0, speaker: '旁白', tag: '(轻缓)' }]);

    // 3) 两句旁白全部返回，且第 2 句无情绪标签（仅 speaker: '旁白'）：覆盖完整，正常标完成
    let fullCalls = 0;
    const fullTransport = async (): Promise<HttpResponse> => {
      fullCalls += 1;
      const content =
        fullCalls === 1
          ? JSON.stringify({
              characters: [],
              lines: [{ i: 0, speaker: '旁白', tag: '(轻缓)' }],
            })
          : JSON.stringify({
              characters: [],
              lines: [{ i: 1, speaker: '旁白' }],
            });
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }),
      };
    };
    const recovered = await annotateChapter(
      llm,
      { lines: narratorLines, lineIsDialogue: noDialogue, knownNames: [], detailedDirecting: true },
      { transport: fullTransport },
    );
    expect(fullCalls).toBe(2);
    expect(recovered.incompleteDetailed).toBe(false);
    expect(recovered.omittedDetailedIndices).toEqual([]);
    expect(recovered.partial).toBe(false);
    expect(recovered.lines).toHaveLength(2);
  });

  it('行号不匹配时 parse_failed 记录纯数字与字段名诊断（不含正文），且不误把空串 i 当作行 0', async () => {
    // 确认空串 "" 不会被 Number("") 误解析为 0，带冒号 "002:" 可正常解析
    const norm = normalizeAnnotation(
      {
        characters: [],
        lines: [
          { i: '', speaker: '甲' },
          { i: '002:', speaker: '乙' },
        ],
      },
      5,
      [],
    );
    expect(norm.lines).toEqual([{ i: 2, speaker: '乙' }]);

    // 模拟第 2 批（40..49）全部返回 1-based 错位索引（1..10）且仅指向非对白行：不盲目平移，并记录完整数字诊断
    const lines = Array.from({ length: 50 }, (_, i) => `绝密正文句子${i}`);
    const lineIsDialogue = lines.map((_, i) => i >= 40 && i % 2 === 0);
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const nums = [...user.matchAll(/^(\d{3}):/gm)].map((m) => Number(m[1]));
      if ((nums[0] ?? 0) === 0) {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ characters: [], lines: [] }) } }],
          }),
        };
      }
      // 返回 1-based 偶数行（与 local 0-based 对白完全错开），且使用非标准字段名测试 sampleLineKeys
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [],
                  lines: [
                    { i: 1, speaker: '甲', tag: '(笑)' },
                    { i: 3, speaker: '甲' },
                    { i: 10, speaker: '甲' },
                  ],
                }),
              },
            },
          ],
        }),
      };
    };

    const res = await annotateChapter(
      llm,
      { lines, lineIsDialogue, knownNames: [], detailedDirecting: false, batchSize: 40 },
      { transport },
    );
    expect(res.partial).toBe(true);
    const diag = getDiagnostics().find((d) => d.event === 'ai.annotate.parse_failed');
    expect(diag?.detail).toMatchObject({
      errorKind: 'out_of_range_indices',
      batchStart: 40,
      rawLinesCount: 3,
      normalizedLinesCount: 3,
      inRangeLinesCount: 0,
      minLineIndex: 1,
      maxLineIndex: 10,
      sampleLineKeys: 'i,speaker,tag',
    });
    expect(JSON.stringify(diag)).not.toContain('绝密正文');
  });
});
