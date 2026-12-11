import { describe, expect, it } from 'vitest';
import { buildBookFromBuffer, buildBookFromText, countNamedCharacters } from '../src/core/bookImporter';
import { SAMPLE_BOOK_TEXT } from '../src/core/txtParser';
import { NARRATOR_ID } from '../src/types/models';

const fixedDeps = {
  newBookId: () => 'book-fixed',
  now: () => 1_700_000_000_000,
};

describe('buildBookFromText', () => {
  it('生成稳定的 Book 与 Chapter 实体', () => {
    const { book, chapters } = buildBookFromText(
      '第一章 开端\n\n夜色渐深。“你来了。”\n\n第二章 转折\n\n他走了。',
      '灯下长街.txt',
      fixedDeps,
    );

    expect(book).toMatchObject({
      id: 'book-fixed',
      title: '灯下长街',
      chapterCount: 2,
      totalLines: 3,
      lastChapterIndex: 0,
      lastLineIndex: 0,
      castMode: 'multi',
      aiParsedChapters: 0,
      importedAt: 1_700_000_000_000,
    });

    expect(chapters.map((c) => c.id)).toEqual(['book-fixed:0', 'book-fixed:1']);
    expect(chapters.map((c) => c.index)).toEqual([0, 1]);
    expect(chapters[0]?.lines.map((l) => l.id)).toEqual(['book-fixed:0:L0', 'book-fixed:0:L1']);
    expect(chapters[1]?.lines).toHaveLength(1);
  });

  it('总字数等于各章字数之和', () => {
    const { book, chapters } = buildBookFromText('第一章 甲\n\n一二三。', 'x.txt', fixedDeps);
    expect(book.totalChars).toBe(chapters.reduce((sum, c) => sum + c.charCount, 0));
    expect(book.totalChars).toBe(4);
  });

  it('空白文本抛出可读错误', () => {
    expect(() => buildBookFromText('   \n\n', 'empty.txt', fixedDeps)).toThrow(/没有解析到任何内容/);
  });
});

describe('buildBookFromBuffer', () => {
  it('解码 UTF-8 字节并保留编码信息', () => {
    const buffer = new TextEncoder().encode('第一章 甲\n\n正文。').buffer as ArrayBuffer;
    const result = buildBookFromBuffer(buffer, 'utf8.txt', fixedDeps);
    expect(result.encoding).toBe('utf-8');
    expect(result.hadBom).toBe(false);
    expect(result.book.chapterCount).toBe(1);
  });

  it('可导入内置示例小说', () => {
    const buffer = new TextEncoder().encode(SAMPLE_BOOK_TEXT).buffer as ArrayBuffer;
    const result = buildBookFromBuffer(buffer, '灯下长街（示例）.txt', fixedDeps);
    expect(result.book.chapterCount).toBe(2);
    expect(result.book.title).toBe('灯下长街');
    expect(result.chapters.every((c) => c.lines.length > 0)).toBe(true);
  });
});

describe('countNamedCharacters', () => {
  it('仅统计已绑定角色，排除旁白与未知', () => {
    expect(
      countNamedCharacters([
        { id: 'a', index: 0, text: '旁白', isDialogue: false, speakerId: NARRATOR_ID },
        { id: 'b', index: 1, text: '对白', isDialogue: true, speakerId: 'unknown' },
        { id: 'c', index: 2, text: '对白', isDialogue: true, speakerId: 'char-1' },
        { id: 'd', index: 3, text: '对白', isDialogue: true, speakerId: 'char-2' },
      ]),
    ).toBe(2);
  });
});
