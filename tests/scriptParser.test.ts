import { describe, expect, it } from 'vitest';
import {
  buildScriptBook,
  detectScriptFormat,
  parseScriptContent,
  parseScriptLine,
} from '../src/core/scriptParser';

const V4 = `# 角色：顾念 | female | youth | 冰糖 | 清冷慵懒
第一章 夜市初遇
001 | [旁白] 长街的夜市在落雨之后才真正热闹起来。
002 | [顾念] (慵懒)你怎么才来？
003 | [阿棠] (轻笑)路上堵了一会儿。
004 | [音效] 叮当作响。
005 | [旁白] ……  | 跳过
`;

describe('detectScriptFormat 自动探测', () => {
  it('v4 范式命中，普通小说不误判', () => {
    expect(detectScriptFormat(V4)).toBe('v4');
    const novel = '第一章 测试\n这是普通小说正文。他说：「你好。」\n她笑了笑。';
    expect(detectScriptFormat(novel)).toBeNull();
  });

  it('标准 [角色] 范式识别为 standard', () => {
    const standard = '[旁白] 第一章 开始\n[顾念] 你骗我！\n[旁白] 夜色渐深。';
    expect(detectScriptFormat(standard)).toBe('standard');
  });
});

describe('parseScriptLine 单行解析', () => {
  it('v4：去序号、拆角色/情绪/配音指导', () => {
    expect(parseScriptLine('001 | [顾念] (慵懒)你怎么才来？ | 接电话')).toEqual({
      text: '你怎么才来？',
      speakerName: '顾念',
      styleTag: '(慵懒)',
      directingHint: '接电话',
      skip: false,
    });
  });

  it('标准：[角色] 可选情绪', () => {
    const p = parseScriptLine('[顾念] （愤怒）你骗我！');
    expect(p?.speakerName).toBe('顾念');
    expect(p?.styleTag).toBe('(愤怒)');
    expect(p?.text).toBe('你骗我！');
  });

  it('音效 / 跳过 / 纯标点标 skip', () => {
    expect(parseScriptLine('[音效] 叮当')?.skip).toBe(true);
    expect(parseScriptLine('[旁白] 文字 | 跳过')?.skip).toBe(true);
    expect(parseScriptLine('[旁白] ……')?.skip).toBe(true);
  });

  it('无法识别返回 null', () => {
    expect(parseScriptLine('')).toBeNull();
  });
});

describe('parseScriptContent 分章与角色提示', () => {
  it('识别章节标题、忽略注释、收集角色提示', () => {
    const parsed = parseScriptContent(V4);
    expect(parsed.format).toBe('v4');
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0].title).toBe('第一章 夜市初遇');
    // 注释不产生台词行：4 条可朗读/音效行
    expect(parsed.chapters[0].lines).toHaveLength(5);
    const gu = parsed.characters.find((c) => c.name === '顾念');
    expect(gu?.gender).toBe('female');
    expect(gu?.presetVoice).toBe('冰糖');
  });
});

describe('buildScriptBook 构建书籍/角色/跳过', () => {
  it('自动建角色（旁白 + 顾念 + 阿棠），音效/纯标点/跳过行标 skip', () => {
    const { book, chapters, characters } = buildScriptBook(V4, '夜市.txt', {
      bookId: 'b1',
      now: 1_000,
    });
    expect(book.title).toBe('夜市');
    expect(book.chapterCount).toBe(1);
    expect(characters.map((c) => c.name).sort()).toEqual(['旁白', '阿棠', '顾念'].sort());
    const lines = chapters[0].lines;
    expect(lines).toHaveLength(5);
    expect(lines[0].skip).toBeUndefined();
    expect(lines[3].skip).toBe(true); // 音效
    expect(lines[4].skip).toBe(true); // …… + 跳过
  });

  it('同名克隆音色自动绑定 mimo_clone', () => {
    const { characters } = buildScriptBook(V4, '夜市.txt', {
      bookId: 'b2',
      now: 1,
      clonedVoices: [{ id: 'v1', name: '顾念' }],
    });
    const gu = characters.find((c) => c.name === '顾念');
    expect(gu?.engine).toBe('mimo_clone');
    expect(gu?.clonedVoiceId).toBe('v1');
  });

  it('旁白继承全局默认克隆音色；头部注释 presetVoice 激活预置引擎', () => {
    const { characters } = buildScriptBook(V4, '夜市.txt', {
      bookId: 'b3',
      now: 1,
      clonedVoices: [{ id: 'gv', name: '全局默认' }],
      globalDefaultClonedVoiceId: 'gv',
    });
    const narrator = characters.find((c) => c.isNarrator);
    expect(narrator?.engine).toBe('mimo_clone');
    expect(narrator?.clonedVoiceId).toBe('gv');
    const gu = characters.find((c) => c.name === '顾念');
    expect(gu?.engine).toBe('mimo_preset');
    expect(gu?.presetVoice).toBe('冰糖');
  });
});
