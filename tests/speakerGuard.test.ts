/**
 * 本地说话人归属校验与伪角色分类专项回归（Build 25 后续整改 §4.2 & §4.3）
 *
 * 覆盖：
 * 1. 高置信度本地旁白保护（说话引导句、对白插叙桥接、动作/神态/心理描写、环境描写），且保留精标情绪/动作/导演提示；
 * 2. 禁止粗暴覆盖所有 isDialogue=false：保护无引号剧本冒号体、破折号对白、未加引号直接问叹句与第一人称内心独白；
 * 3. 人工锁定（manualSpeaker / manualDirecting）最高优先级；
 * 4. 伪角色反例 6 项：持续登场的神秘人、实际对白的路人甲、人物代号回声、真实角色雾中人、远处无身份喊声、手工确认特殊角色名。
 */

import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  classifyHighConfidenceNarration,
  guardChapterLineSpeakers,
  isHardUnknownSpeakerLabel,
  isUnquotedScriptDialogue,
} from '../src/core/speakerGuard';
import { normalizeAnnotation } from '../src/core/aiService';
import { M1_NARRATION_BOUNDARY } from './fixtures/m1NarrationBoundary';
import { clearAllStores, listChapters, listCharacters, saveBookWithChapters } from '../src/storage/db';
import { applyAnnotation, openBook } from '../src/state/store';
import { makeCharacterProfile, makeNarratorCharacter } from '../src/core/characterBinding';
import type { Book, Chapter } from '../src/types/models';

beforeEach(async () => {
  await clearAllStores();
});

describe('§4.2 高置信度本地旁白保护与无引号对白兼容', () => {
  it('纠正精标模式下误判给角色的 7 类典型叙述句，同时完整保留情绪/动作/导演提示', () => {
    const chapterLines = [
      { index: 0, text: '深夜十一点，老站台亮着两盏昏黄的信号灯，细雨往下滴。', isDialogue: false },
      { index: 1, text: '沈舟拎起手电筒检查车门，低声问：', isDialogue: false },
      { index: 2, text: '今晚末班车还是走南线吗？', isDialogue: true },
      { index: 3, text: '苏晴抬头看了一眼发车表，答道：', isDialogue: false },
      { index: 4, text: '对，北桥在修路。', isDialogue: true },
      { index: 5, text: '苏晴轻轻点了点头，手指在调度本上划下一行红线。', isDialogue: false },
      { index: 6, text: '放心吧，我每隔十分钟对一次点。', isDialogue: true },
      { index: 7, text: '她合上本子，朝车厢里抬了抬下巴，', isDialogue: false },
      { index: 8, text: '不过今晚雾浓，你慢点开。', isDialogue: true },
      { index: 9, text: '沈舟揉了揉发酸的眉心：', isDialogue: false },
      { index: 10, text: '陈伯提着暖水瓶走进调度室，乐呵呵地说：', isDialogue: false },
    ];
    const modelLines = [
      { i: 0, speaker: '沈舟', tag: '(沉静)', hint: '铺陈氛围' },
      { i: 1, speaker: '沈舟', tag: '(低声)', hint: '动作描写' },
      { i: 2, speaker: '沈舟', tag: '(询问)' },
      { i: 3, speaker: '苏晴', hint: '抬头查看' },
      { i: 4, speaker: '苏晴', tag: '(干练)' },
      { i: 5, speaker: '苏晴', inlineTag: '[轻叹]', hint: '轻点头' },
      { i: 6, speaker: '苏晴' },
      { i: 7, speaker: '苏晴', hint: '抬下巴示意' },
      { i: 8, speaker: '苏晴', tag: '(关切)' },
      { i: 9, speaker: '沈舟', hint: '疲惫动作' },
      { i: 10, speaker: '陈伯', hint: '走进屋里' },
    ];

    const res = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: modelLines,
      annotatedCharacters: [
        { name: '沈舟', gender: 'male' },
        { name: '苏晴', gender: 'female' },
        { name: '陈伯', gender: 'male' },
      ],
    });

    // 所有引号外叙述句全部纠正为旁白
    for (const idx of [0, 1, 3, 5, 7, 9, 10]) {
      expect(res.lines[idx].speaker).toBe('旁白');
      expect(res.decisions.get(idx)?.changed).toBe(true);
    }
    // 情绪/动作/导演提示完整保留，不因说话人纠偏而丢失
    expect(res.lines[0]).toMatchObject({ speaker: '旁白', tag: '(沉静)', hint: '铺陈氛围' });
    expect(res.lines[5]).toMatchObject({ speaker: '旁白', inlineTag: '[轻叹]', hint: '轻点头' });

    // 所有引号内对白原样保留角色归属
    expect(res.lines[2].speaker).toBe('沈舟');
    expect(res.lines[4].speaker).toBe('苏晴');
    expect(res.lines[6].speaker).toBe('苏晴');
    expect(res.lines[8].speaker).toBe('苏晴');
  });

  it('独立边界样本 M1_NARRATION_BOUNDARY 全部 9 句精准命中，不依赖原金标硬编码', () => {
    const chapterLines = M1_NARRATION_BOUNDARY.map((item, index) => ({
      index,
      text: item.text.replace(/^[「“]|[」”]$/g, ''),
      isDialogue: item.text.startsWith('「') || item.text.startsWith('“'),
    }));
    // 模拟模型把所有句子都错派给了角色
    const modelLines = chapterLines.map((_line, i) => ({
      i,
      speaker: M1_NARRATION_BOUNDARY[i].expectedSpeaker === '旁白' ? '顾沉' : M1_NARRATION_BOUNDARY[i].expectedSpeaker,
    }));

    const res = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: modelLines,
      annotatedCharacters: [{ name: '顾沉' }, { name: '林晚' }],
    });

    for (let i = 0; i < M1_NARRATION_BOUNDARY.length; i += 1) {
      expect(res.lines[i].speaker).toBe(M1_NARRATION_BOUNDARY[i].expectedSpeaker);
    }
  });

  it('绝不粗暴将所有 isDialogue=false 归旁白：保留剧本冒号体、破折号对白、无引号直接发言与内心独白', () => {
    expect(isUnquotedScriptDialogue('沈舟：今晚必须赶在涨潮前离港。')).toBe(true);
    expect(isUnquotedScriptDialogue('沈舟低声问：')).toBe(false);
    expect(isUnquotedScriptDialogue('第一章：夜雾')).toBe(false);

    const chapterLines = [
      { index: 0, text: '沈舟：今晚必须赶在涨潮前离港。', isDialogue: false },
      { index: 1, text: '——我跟你一起去，别丢下我。', isDialogue: false },
      { index: 2, text: '今晚雾这么大，真的还要发车吗？', isDialogue: false },
      { index: 3, text: '快点上车吧！', isDialogue: false },
      { index: 4, text: '我绝不能在这里认输。', isDialogue: false },
      { index: 5, text: '沈舟拎起手电筒检查车门，低声问：', isDialogue: false, manualSpeaker: true },
    ];
    const modelLines = [
      { i: 0, speaker: '沈舟' },
      { i: 1, speaker: '苏晴' },
      { i: 2, speaker: '沈舟' },
      { i: 3, speaker: '苏晴' },
      { i: 4, speaker: '沈舟' },
      { i: 5, speaker: '沈舟' },
    ];

    const res = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: modelLines,
      annotatedCharacters: [{ name: '沈舟' }, { name: '苏晴' }],
    });

    expect(res.lines[0].speaker).toBe('沈舟');
    expect(res.decisions.get(0)?.reason).toBe('unquoted_script_dialogue');
    expect(res.lines[1].speaker).toBe('苏晴');
    expect(res.decisions.get(1)?.reason).toBe('dash_dialogue');
    expect(res.lines[2].speaker).toBe('沈舟');
    expect(res.decisions.get(2)?.reason).toBe('preserved_model_speaker');
    expect(res.lines[3].speaker).toBe('苏晴');
    expect(res.lines[4].speaker).toBe('沈舟');
    // manualSpeaker 最高优先级
    expect(res.lines[5].speaker).toBe('沈舟');
    expect(res.decisions.get(5)?.reason).toBe('manual_speaker_locked');
  });

  it('classifyHighConfidenceNarration 不误伤无引号对白', () => {
    expect(
      classifyHighConfidenceNarration({ index: 0, text: '你刚才为什么不接电话？', isDialogue: false }),
    ).toBeNull();
    expect(
      classifyHighConfidenceNarration({ index: 0, text: '陆遥：这封信是谁寄来的？', isDialogue: false }),
    ).toBeNull();
  });
});

describe('§4.3 伪角色过滤反例测试（6 项独立反例）', () => {
  it('反例 1：神秘人作为持续登场角色（>=2 句对白）必须保留为角色', () => {
    const chapterLines = [
      { index: 0, text: '黑衣人推门而入。', isDialogue: false },
      { index: 1, text: '把钥匙交出来。', isDialogue: true },
      { index: 2, text: '我只给你三秒钟。', isDialogue: true },
    ];
    const res = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: [
        { i: 0, speaker: '旁白' },
        { i: 1, speaker: '神秘人' },
        { i: 2, speaker: '神秘人' },
      ],
      annotatedCharacters: [{ name: '神秘人', gender: 'male', voiceDescription: '嘶哑低沉' }],
    });
    expect(res.lines[1].speaker).toBe('神秘人');
    expect(res.lines[2].speaker).toBe('神秘人');
    expect(res.characters.map((c) => c.name)).toContain('神秘人');
  });

  it('反例 2：路人甲作为实际对白人物（具明确对白而非不可辨识噪声）必须保留', () => {
    const chapterLines = [
      { index: 0, text: '门口排队的路人甲探头问道：', isDialogue: false },
      { index: 1, text: '请问这里还能买到去南港的票吗？', isDialogue: true },
    ];
    const res = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: [
        { i: 0, speaker: '路人甲' },
        { i: 1, speaker: '路人甲' },
      ],
      annotatedCharacters: [{ name: '路人甲', gender: 'male' }],
    });
    expect(res.lines[0].speaker).toBe('旁白');
    expect(res.lines[1].speaker).toBe('路人甲');
    expect(res.characters.map((c) => c.name)).toContain('路人甲');
  });

  it('反例 3：回声作为人物代号必须保留，不得被声源黑名单误杀', () => {
    expect(isHardUnknownSpeakerLabel('回声')).toBe(false);
    const norm = normalizeAnnotation(
      {
        characters: [{ name: '回声', gender: 'female', voiceDescription: '冷静克制的特工代号' }],
        lines: [{ i: 0, speaker: '回声' }],
      },
      1,
      [],
    );
    expect(norm.characters.map((c) => c.name)).toEqual(['回声']);
    expect(norm.lines[0].speaker).toBe('回声');
  });

  it('反例 4：雾中人作为真实持续角色（或已建档角色）必须保留', () => {
    const chapterLines = [
      { index: 0, text: '雾中人缓缓摘下兜帽。', isDialogue: false },
      { index: 1, text: '我等了你十年。', isDialogue: true },
      { index: 2, text: '现在该算清旧账了。', isDialogue: true },
    ];
    const res = guardChapterLineSpeakers({
      chapterLines,
      annotatedLines: [
        { i: 0, speaker: '旁白' },
        { i: 1, speaker: '雾中人' },
        { i: 2, speaker: '雾中人' },
      ],
      annotatedCharacters: [{ name: '雾中人', gender: 'male', voiceDescription: '低沉沧桑' }],
    });
    expect(res.lines[1].speaker).toBe('雾中人');
    expect(res.lines[2].speaker).toBe('雾中人');
    expect(res.characters.map((c) => c.name)).toContain('雾中人');
  });

  it('反例 5：远处无明确身份的喊声（含 雾中人/神秘喊声/未知船工 单次不可辨识语境）安全回退旁白且不造伪角色', () => {
    const chapterLines = [
      { index: 0, text: '浓雾深处忽然飘来一句含糊不清的喊声，辨不出男女也看不见人影：', isDialogue: false },
      { index: 1, text: '前面谁把闸门拉下来了？', isDialogue: true },
      { index: 2, text: '窗外泊位方向隐约传来一阵杂乱的低语，混在汽笛声里分不清说话人：', isDialogue: false },
      { index: 3, text: '听说东码头的雾快散了。', isDialogue: true },
    ];
    for (const badLabel of ['雾中人', '神秘喊声', '未知船工', '喊声', '远处喊声']) {
      const res = guardChapterLineSpeakers({
        chapterLines,
        annotatedLines: [
          { i: 0, speaker: '旁白' },
          { i: 1, speaker: badLabel },
          { i: 2, speaker: '旁白' },
          { i: 3, speaker: '杂乱低语' },
        ],
        annotatedCharacters: [{ name: badLabel }],
      });
      expect(res.lines[1].speaker).toBe('旁白');
      expect(res.lines[3].speaker).toBe('旁白');
      expect(res.characters.map((c) => c.name)).not.toContain(badLabel);
    }
  });

  it('反例 6：手工确认/已建档的特殊角色名称（如 黑影 / 广播 / 神秘人）在重跑解析时必须保留', async () => {
    const bookId = 'book-special-char';
    const narrator = makeNarratorCharacter(bookId);
    const shadow = makeCharacterProfile(bookId, '黑影', 1);
    shadow.id = `${bookId}:char:shadow`;
    const broadcast = makeCharacterProfile(bookId, '广播', 2);
    broadcast.id = `${bookId}:char:broadcast`;

    const book: Book = {
      id: bookId,
      title: '特例测试',
      importedAt: 1,
      chapterCount: 1,
      totalChars: 40,
      lastChapterIndex: 0,
      lastLineIndex: 0,
      castMode: 'multi',
      aiParsedChapters: 0,
    };
    const chapter: Chapter = {
      id: `${bookId}:0`,
      bookId,
      index: 0,
      title: '第一章',
      charCount: 40,
      lines: [
        { id: 'l0', index: 0, text: '请所有乘客前往二号站台。', isDialogue: true, speakerId: 'unknown' },
        { id: 'l1', index: 1, text: '不要回头看。', isDialogue: true, speakerId: 'unknown' },
      ],
    };

    await saveBookWithChapters(book, [chapter], [narrator, shadow, broadcast]);
    await openBook(bookId);

    // 即使在 normalizeAnnotation 阶段传入 knownNames，手工角色也不会被过滤
    expect(isHardUnknownSpeakerLabel('广播', ['广播', '黑影'])).toBe(false);
    expect(isHardUnknownSpeakerLabel('黑影', ['广播', '黑影'])).toBe(false);

    await applyAnnotation(bookId, `${bookId}:0`, {
      characters: [
        { name: '广播', gender: 'female' },
        { name: '黑影', gender: 'male' },
      ],
      lines: [
        { i: 0, speaker: '广播' },
        { i: 1, speaker: '黑影' },
      ],
    });

    const chs = await listChapters(bookId);
    const chars = await listCharacters(bookId);
    expect(chs[0].lines[0].speakerId).toBe(broadcast.id);
    expect(chs[0].lines[1].speakerId).toBe(shadow.id);
    expect(chars.map((c) => c.name)).toEqual(expect.arrayContaining(['广播', '黑影']));
  });
});
