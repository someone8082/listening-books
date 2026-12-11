import { describe, expect, it } from 'vitest';
import {
  MAX_LINE_LENGTH,
  SAMPLE_BOOK_TEXT,
  buildScriptLines,
  countChars,
  decodeTxtBuffer,
  fallbackSplit,
  inferBookTitle,
  splitChapters,
  splitLongText,
  splitParagraphSegments,
} from '../src/core/txtParser';
import { NARRATOR_ID, UNKNOWN_SPEAKER_ID } from '../src/types/models';

function toBuffer(bytes: number[]): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function utf8(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

describe('decodeTxtBuffer', () => {
  it('解码 UTF-8 并剥离 BOM', () => {
    const buffer = toBuffer([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('第一章 开端')]);
    const decoded = decodeTxtBuffer(buffer);
    expect(decoded.encoding).toBe('utf-8');
    expect(decoded.hadBom).toBe(true);
    expect(decoded.text).toBe('第一章 开端');
  });

  it('UTF-8 解码失败时回退 GBK', () => {
    // GBK: 中 = D6D0, 文 = CEC4
    const decoded = decodeTxtBuffer(toBuffer([0xd6, 0xd0, 0xce, 0xc4]));
    expect(decoded.encoding).toBe('gbk');
    expect(decoded.text).toBe('中文');
  });

  it('统一 CRLF / CR 为 LF', () => {
    const decoded = decodeTxtBuffer(utf8('a\r\nb\rc\n'));
    expect(decoded.text).toBe('a\nb\nc\n');
  });
});

describe('splitChapters', () => {
  it('按中文数字章节标题切分', () => {
    const chapters = splitChapters('第一章 开端\n\n正文甲。\n\n第二章 转折\n\n正文乙。\n\n第十章 收束\n\n正文丙。');
    expect(chapters.map((c) => c.title)).toEqual(['第一章 开端', '第二章 转折', '第十章 收束']);
    expect(chapters.map((c) => c.content)).toEqual(['正文甲。', '正文乙。', '正文丙。']);
    expect(chapters.map((c) => c.index)).toEqual([0, 1, 2]);
  });

  it('支持阿拉伯数字、空格与英文 Chapter', () => {
    const chapters = splitChapters('第 1 章 起\n甲\n\nChapter 2 The Road\n乙');
    expect(chapters.map((c) => c.title)).toEqual(['第 1 章 起', 'Chapter 2 The Road']);
  });

  it('支持序章 / 楔子 / 番外 等特殊标题', () => {
    const chapters = splitChapters('楔子 旧事\n甲\n\n序章 风起\n乙\n\n番外 后来\n丙');
    expect(chapters.map((c) => c.title)).toEqual(['楔子 旧事', '序章 风起', '番外 后来']);
  });

  it('书名页等短前言不单独成章', () => {
    const chapters = splitChapters('灯下长街\n作者：某人\n\n第一章 夜市\n正文。');
    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.title).toBe('第一章 夜市');
    expect(chapters[0]?.index).toBe(0);
  });

  it('长前言保留为独立章节', () => {
    const preface = '这是一段足够长的前言文字，用来交代故事的背景与人物关系，因此超过四十个字。';
    const chapters = splitChapters(`${preface}\n\n第一章 夜市\n正文。`);
    expect(chapters.map((c) => c.title)).toEqual(['前言', '第一章 夜市']);
    expect(chapters[1]?.index).toBe(1);
  });

  it('无章节标题时按字数兜底切分', () => {
    const paragraph = '无题长文。'.repeat(30); // 每段 150 字
    const text = Array.from({ length: 25 }, () => paragraph).join('\n\n'); // 3750 字
    const chapters = splitChapters(text);
    expect(chapters.length).toBeGreaterThan(1);
    expect(chapters[0]?.title).toBe('第 1 部分');
    expect(chapters.every((c) => c.content.length > 0)).toBe(true);
  });

  it('空文本返回空数组', () => {
    expect(splitChapters('   \n\n  ')).toEqual([]);
  });
});

describe('fallbackSplit', () => {
  it('在段落边界聚合到目标字数', () => {
    const text = ['甲'.repeat(120), '乙'.repeat(120), '丙'.repeat(120)].join('\n\n');
    const chapters = fallbackSplit(text, 200);
    expect(chapters).toHaveLength(3);
  });
});

describe('splitParagraphSegments', () => {
  it('拆出旁白与中文引号对白', () => {
    const segments = splitParagraphSegments('夜色渐深。“你来了。”他说。');
    expect(segments).toEqual([
      { text: '夜色渐深。', isDialogue: false },
      { text: '你来了。', isDialogue: true },
      { text: '他说。', isDialogue: false },
    ]);
  });

  it('支持「」与英文双引号对白', () => {
    expect(splitParagraphSegments('「好。」')).toEqual([{ text: '好。', isDialogue: true }]);
    expect(splitParagraphSegments('He said "hi" loudly.')).toEqual([
      { text: 'He said', isDialogue: false },
      { text: 'hi', isDialogue: true },
      { text: 'loudly.', isDialogue: false },
    ]);
  });

  it('『』 作为书名 / 嵌套引语时不拆成对白', () => {
    expect(splitParagraphSegments('『书』')).toEqual([{ text: '『书』', isDialogue: false }]);
    expect(splitParagraphSegments('他把『山海经』摊在膝头。')).toEqual([
      { text: '他把『山海经』摊在膝头。', isDialogue: false },
    ]);
  });

  it('「」 内嵌的 『』 原样保留在同一句对白里', () => {
    expect(splitParagraphSegments('「他说『好』。」')).toEqual([
      { text: '他说『好』。', isDialogue: true },
    ]);
  });

  it('未闭合引号按对白宽容处理，不丢字', () => {
    expect(splitParagraphSegments('“没说完的话')).toEqual([{ text: '没说完的话', isDialogue: true }]);
  });
});

describe('splitLongText', () => {
  it('短句原样返回', () => {
    expect(splitLongText('短句。')).toEqual(['短句。']);
  });

  it('超长句按标点拆分为不超过上限的子句', () => {
    const text = '这是一个很长的句子。'.repeat(30);
    const pieces = splitLongText(text, MAX_LINE_LENGTH);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => p.length <= MAX_LINE_LENGTH)).toBe(true);
    expect(pieces.every((p) => p.endsWith('。'))).toBe(true);
    expect(pieces.join('')).toBe(text);
  });

  it('无标点超长文本硬切且不丢字', () => {
    const text = '字'.repeat(500);
    const pieces = splitLongText(text, MAX_LINE_LENGTH);
    expect(pieces.every((p) => p.length <= MAX_LINE_LENGTH)).toBe(true);
    expect(pieces.join('')).toBe(text);
  });
});

describe('buildScriptLines', () => {
  it('旁白归 narrator，对白归 unknown，索引连续', () => {
    const lines = buildScriptLines('book:0', '夜色渐深。“你来了。”他说。');
    expect(lines.map((l) => l.speakerId)).toEqual([
      NARRATOR_ID,
      UNKNOWN_SPEAKER_ID,
      NARRATOR_ID,
    ]);
    expect(lines.map((l) => l.isDialogue)).toEqual([false, true, false]);
    expect(lines.map((l) => l.index)).toEqual([0, 1, 2]);
    expect(lines.map((l) => l.id)).toEqual(['book:0:L0', 'book:0:L1', 'book:0:L2']);
  });

  it('空章节返回空数组', () => {
    expect(buildScriptLines('book:1', '\n\n   \n')).toEqual([]);
  });
});

describe('inferBookTitle', () => {
  it('优先使用文件名并去掉扩展名与括注', () => {
    expect(inferBookTitle('灯下长街（示例）.txt', [])).toBe('灯下长街');
  });

  it('无文件名时回退首个章节标题', () => {
    const chapters = splitChapters('第一章 夜市\n正文。');
    expect(inferBookTitle(undefined, chapters)).toBe('第一章 夜市');
  });

  it('无文件名且章节为兜底标题时给出默认书名', () => {
    const chapters = fallbackSplit('一段没有标题的正文。');
    expect(inferBookTitle(undefined, chapters)).toBe('未命名小说');
  });
});

describe('内置示例小说', () => {
  const chapters = splitChapters(SAMPLE_BOOK_TEXT);

  it('包含 2 章正文', () => {
    expect(chapters).toHaveLength(2);
    expect(chapters[0]?.title).toContain('夜市初遇');
    expect(chapters[1]?.title).toContain('灯影里的信');
  });

  it('两章都同时包含旁白与对白句子', () => {
    for (const chapter of chapters) {
      const lines = buildScriptLines(`sample:${chapter.index}`, chapter.content);
      expect(lines.some((l) => !l.isDialogue)).toBe(true);
      expect(lines.some((l) => l.isDialogue)).toBe(true);
      expect(lines.every((l) => l.text.length <= MAX_LINE_LENGTH)).toBe(true);
    }
  });

  it('字数统计忽略空白', () => {
    expect(countChars(' 一 二\n三 ')).toBe(3);
  });

  it('示例小说中的 『山海经』 保留在旁白里，不会变成独立对白', () => {
    const chapter = chapters[0];
    expect(chapter).toBeDefined();
    if (!chapter) return;

    const lines = buildScriptLines('sample:0', chapter.content);
    const hits = lines.filter((line) => line.text.includes('山海经'));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((line) => !line.isDialogue && line.speakerId === NARRATOR_ID)).toBe(true);
  });
});
