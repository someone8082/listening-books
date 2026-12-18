import { describe, expect, it } from 'vitest';
import { buildScriptLines } from '../src/core/txtParser';
import {
  guardChapterLineSpeakers,
  isHardUnknownSpeakerLabel,
  isUnquotedScriptDialogue,
} from '../src/core/speakerGuard';
import { normalizeAnnotation } from '../src/core/aiService';
import { streamImportBookFromBlob } from '../src/core/bookImporter';
import type { Chapter } from '../src/types/models';

/**
 * §10 独立小说泛化语料（与原有 47 句金标完全无关，零共用角色名/句子）
 * 覆盖：都市多人对话、古风对话、悬疑匿名人物、第一人称叙述、无引号对白、
 * 心理活动与回忆、破折号/角色冒号体、连续多人插话、特殊代号角色、跨章别名。
 */
export const INDEPENDENT_GENERALIZATION_CHAPTERS = [
  {
    title: '第一章 玻璃幕墙与青玉案',
    body: [
      '雨丝敲打着陆家嘴四十二层的落地窗，室内只剩下投影仪风扇的低鸣。',
      '我把会议纪要推到桌角，心里暗想这次并购恐怕藏着更大的暗礁。',
      '周明轩松了松领带，沉声问：',
      '“法务部昨晚的尽调报告，你们谁先看完了？”',
      '“我通宵核对了三遍。”许清欢合上笔记本电脑，抬眼看向对面。',
      '“不对劲，第三页的担保条款被悄悄替换过。”',
      '“先别急着下结论，”周明轩敲了敲桌面，“把原件调出来比对。”',
      '我忽然想起三年前在旧金山那个雨夜，导师也曾用一模一样的语气提醒我留好底稿。',
      '会议室门被轻轻推开，一阵低沉的脚步声停在门边。',
      '——你确定要当着外人的面拆开那份封存档案吗？',
      '回声：十点整，地下车库 B2 层见，别带手机。',
      '众人面面相觑，窗外的霓虹把每个人的侧脸映得忽明忽暗。',
    ].join('\n'),
  },
  {
    title: '第二章 霜桥夜话',
    body: [
      '长街积雪未消，檐下铜铃在寒风里轻轻作响。',
      '谢无咎按住剑柄，低声吩咐道：',
      '“沈医官，今夜城门将闭，药箱务必随身带着。”',
      '沈知微替他拢了拢披风，轻笑一声。',
      '“谢大人放心，止血散与银针我都收在夹层里了。”',
      '街角茶摊旁，路人甲压低斗笠插嘴道：',
      '“两位客官莫往西市去，方才雾中人又在石桥边截了官轿。”',
      '雾中人冷笑一声，从灯影里缓步走出：',
      '“官轿里装的本就不是药材，谢无咎，你还要替他们遮掩多久？”',
      '远处巷口传来一阵急促的马蹄声与杂乱的呼喊声，很快又被风雪吞没。',
      '神秘人始终没有摘下面具，只朝桥下抛出一枚青铜令牌：',
      '“子时之前，带令牌去城隍庙后殿。”',
    ].join('\n'),
  },
];

describe('RC1 §10: Independent Novel Generalization (Local Guard & Pseudo-Role Filter)', () => {
  it('protects narration/attribution/inner-thought without harming quoted, dash, colon, or rapid dialogues', () => {
    const ch1Lines = buildScriptLines('gen-ch1', INDEPENDENT_GENERALIZATION_CHAPTERS[0].body);

    const annotated1 = ch1Lines.map((line, i) => {
      let speaker = '旁白';
      if (line.text.includes('陆家嘴') || line.text.includes('沉声问')) speaker = '周明轩';
      else if (line.text.includes('法务部')) speaker = '周明轩';
      else if (line.text.includes('通宵核对')) speaker = '许清欢';
      else if (line.text.includes('合上笔记本')) speaker = '许清欢';
      else if (line.text.includes('担保条款')) speaker = '许清欢';
      else if (line.text.includes('别急着下结论') || line.text.includes('调出来比对')) speaker = '周明轩';
      else if (line.text.includes('敲了敲桌面')) speaker = '周明轩';
      else if (line.text.includes('旧金山')) speaker = '许清欢';
      else if (line.text.includes('脚步声')) speaker = '回声';
      else if (line.text.includes('——你确定')) speaker = '回声';
      else if (line.text.includes('回声：')) speaker = '回声';
      else if (line.text.includes('霓虹')) speaker = '周明轩';
      return { i, speaker, skip: false };
    });

    const guarded1 = guardChapterLineSpeakers({
      chapterLines: ch1Lines,
      annotatedLines: annotated1,
      annotatedCharacters: [
        { name: '周明轩', aliases: [], gender: 'male', ageGroup: 'middle' },
        { name: '许清欢', aliases: [], gender: 'female', ageGroup: 'youth' },
        { name: '回声', aliases: [] },
      ],
    });

    const bySub = (sub: string) => {
      const idx = ch1Lines.findIndex((l) => l.text.includes(sub));
      expect(idx).toBeGreaterThanOrEqual(0);
      return guarded1.lines.find((l) => l.i === idx)?.speaker;
    };

    // High-confidence narration/attribution/action/scenery must be guarded to 旁白
    expect(bySub('陆家嘴')).toBe('旁白');
    expect(bySub('沉声问')).toBe('旁白');
    expect(bySub('合上笔记本')).toBe('旁白');
    expect(bySub('敲了敲桌面')).toBe('旁白');
    expect(bySub('脚步声')).toBe('旁白');
    expect(bySub('霓虹')).toBe('旁白');
    // First-person inner-thought/flashback MUST NOT be destructively forced when assigned to protagonist
    expect(bySub('心里暗想')).toBe('旁白');
    expect(bySub('旧金山')).toBe('许清欢');

    // Real dialogues (quoted, split, em-dash, character-colon) MUST NOT be harmed
    expect(bySub('法务部')).toBe('周明轩');
    expect(bySub('通宵核对')).toBe('许清欢');
    expect(bySub('担保条款')).toBe('许清欢');
    expect(bySub('别急着下结论')).toBe('周明轩');
    expect(bySub('调出来比对')).toBe('周明轩');
    expect(bySub('——你确定')).toBe('回声');
    expect(bySub('回声：')).toBe('回声');
    expect(isUnquotedScriptDialogue('回声：十点整，地下车库 B2 层见，别带手机。')).toBe(true);
  });

  it('keeps codename characters (回声/路人甲/雾中人/神秘人) while filtering anonymous acoustic noise', () => {
    const ch2Lines = buildScriptLines('gen-ch2', INDEPENDENT_GENERALIZATION_CHAPTERS[1].body);
    const knownNames = ['谢无咎', '沈知微', '雾中人'];

    expect(isHardUnknownSpeakerLabel('回声', ['回声'])).toBe(false);
    expect(isHardUnknownSpeakerLabel('路人甲', ['路人甲'])).toBe(false);
    expect(isHardUnknownSpeakerLabel('雾中人', knownNames)).toBe(false);
    expect(isHardUnknownSpeakerLabel('神秘人', ['神秘人'])).toBe(false);
    expect(isHardUnknownSpeakerLabel('远处喊声')).toBe(true);
    expect(isHardUnknownSpeakerLabel('未知声音')).toBe(true);

    const rawLines = ch2Lines.map((line, i) => {
      let speaker = '旁白';
      if (line.text.includes('药箱务必')) speaker = '谢大人';
      else if (line.text.includes('止血散')) speaker = '沈医官';
      else if (line.text.includes('两位客官')) speaker = '路人甲';
      else if (line.text.includes('官轿里装的')) speaker = '雾中人';
      else if (line.text.includes('马蹄声')) speaker = '远处喊声';
      else if (line.text.includes('子时之前')) speaker = '神秘人';
      else if (line.text.includes('轻笑一声')) speaker = '沈知微';
      return { i, speaker, skip: false };
    });

    const normalized = normalizeAnnotation(
      {
        characters: [
          { name: '谢无咎', aliases: ['谢大人'], gender: 'male', ageGroup: 'youth' },
          { name: '沈知微', aliases: ['沈医官'], gender: 'female', ageGroup: 'youth' },
          { name: '路人甲', aliases: [], gender: 'male', ageGroup: 'middle' },
          { name: '雾中人', aliases: [] },
          { name: '神秘人', aliases: [] },
        ],
        lines: rawLines,
      },
      ch2Lines.length,
      ['谢无咎', '沈知微', '路人甲', '雾中人', '神秘人'],
    );

    const guarded2 = guardChapterLineSpeakers({
      chapterLines: ch2Lines,
      annotatedLines: normalized.lines,
      annotatedCharacters: normalized.characters,
      knownNames: ['谢无咎', '沈知微', '路人甲', '雾中人', '神秘人'],
    });

    const bySub2 = (sub: string) => {
      const idx = ch2Lines.findIndex((l) => l.text.includes(sub));
      expect(idx).toBeGreaterThanOrEqual(0);
      return guarded2.lines.find((l) => l.i === idx)?.speaker;
    };

    expect(guarded2.characters.map((c) => c.name)).toEqual(
      expect.arrayContaining(['谢无咎', '沈知微', '路人甲', '雾中人', '神秘人']),
    );
    expect(bySub2('药箱务必')).toBe('谢大人');
    expect(bySub2('止血散')).toBe('沈医官');
    expect(bySub2('两位客官')).toBe('路人甲');
    expect(bySub2('官轿里装的')).toBe('雾中人');
    expect(bySub2('子时之前')).toBe('神秘人');
    expect(bySub2('轻笑一声')).toBe('旁白');
    expect(bySub2('马蹄声')).toBe('旁白');
  });
});

describe('RC1 §8.1: Large-Book Streaming Import Integrity & Orphan Cleanup (100k+ chars)', () => {
  it('imports 100k-char multi-chapter UTF-8 book cleanly across 256KB chunk boundaries without mojibake', async () => {
    const chCount = 40;
    const parts: string[] = [];
    const samplePara = '雨夜的长街灯光微弱，林晚合上笔记本，低声道：“第二批数据已经核验完成。”\n';
    for (let c = 1; c <= chCount; c += 1) {
      parts.push(`第${c}章 性能验证卷${c}\n`);
      parts.push(samplePara.repeat(70));
    }
    const text = parts.join('');
    expect(text.length).toBeGreaterThan(100_000);

    const blob = new Blob([new TextEncoder().encode(text)], { type: 'text/plain' });
    const persisted = new Map<string, Chapter>();
    const res = await streamImportBookFromBlob(blob, 'perf_100k.txt', {
      batchSize: 10,
      onChapterBatch: (batch) => {
        for (const ch of batch) persisted.set(ch.id, ch);
      },
    });

    expect(res.book.chapterCount).toBe(chCount);
    expect(persisted.size).toBe(chCount);
    expect(res.encoding).toBe('utf-8');

    let hasReplacementChar = false;
    for (const ch of persisted.values()) {
      for (const l of ch.lines) {
        if (l.text.includes('\uFFFD')) hasReplacementChar = true;
      }
    }
    expect(hasReplacementChar).toBe(false);
  });

  it('cleans up all written orphan chapters when streaming import fails midway', async () => {
    const parts: string[] = [];
    for (let c = 1; c <= 120; c += 1) {
      parts.push(`第${c}章 短章测试${c}\n这是一段用于触发分批落盘并测试异常回滚的正文内容。\n`);
    }
    const blob = new Blob([new TextEncoder().encode(parts.join(''))], { type: 'text/plain' });
    const persisted = new Map<string, Chapter>();
    let batchCount = 0;

    await expect(
      streamImportBookFromBlob(blob, 'orphan_check.txt', {
        batchSize: 20,
        onChapterBatch: (batch) => {
          batchCount += 1;
          if (batchCount === 2) throw new Error('simulated disk quota exceeded');
          for (const ch of batch) persisted.set(ch.id, ch);
        },
        onAbortCleanup: (bookId) => {
          for (const [id, ch] of [...persisted.entries()]) {
            if (ch.bookId === bookId) persisted.delete(id);
          }
        },
      }),
    ).rejects.toThrow('simulated disk quota exceeded');

    expect(persisted.size).toBe(0);
  });
});
