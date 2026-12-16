import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  mergeAnnotationLine,
  normalizeAnnotation,
  sanitizeChapterInlineTags,
  sanitizeInlineTag,
} from '../src/core/aiService';
import { buildCacheKey, getCachedAudio, putCachedAudio } from '../src/core/audioCache';
import {
  makeNarratorCharacter,
  resolveVoiceForLine,
} from '../src/core/characterBinding';
import { buildMimoPayload, composeAssistantContent } from '../src/core/mimoTts';
import { DEFAULT_SETTINGS } from '../src/storage/settings';
import { resetDbCacheForTest } from '../src/storage/db';
import type { Book, ClonedVoice, ScriptLine } from '../src/types/models';
import { NARRATOR_ID } from '../src/types/models';
import { validWav } from './audioFixtures';

describe('句内音频标签进入朗读正文', () => {
  it('normalizeAnnotation 从 hint 提取 [标签] 到 inlineTag 并清理 hint', () => {
    const res = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '顾念', hint: '[轻叹] 接电话，声音发颤' }] },
      1,
      [],
    );
    expect(res.lines[0].inlineTag).toBe('[轻叹]');
    expect(res.lines[0].hint).toBe('接电话，声音发颤');
  });

  it('inlinetag 字段直接生效', () => {
    const res = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '顾念', inlinetag: '[叹气]' }] },
      1,
      [],
    );
    expect(res.lines[0].inlineTag).toBe('[叹气]');
  });

  it('composeAssistantContent 把段首 tag 与 inlineTag 并入正文', () => {
    expect(composeAssistantContent('接电话', '(哽咽)', '[轻叹]')).toBe('(哽咽)[轻叹]接电话');
    expect(composeAssistantContent('接电话')).toBe('接电话');
  });

  it('inlinetag 与 hint 里同一个标签只保留一份', () => {
    const res = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '顾念', inlinetag: '[轻叹]', hint: '[轻叹] 接电话，声音发颤' }] },
      1,
      [],
    );
    expect(res.lines[0].inlineTag).toBe('[轻叹]');
    expect(res.lines[0].hint).toBe('接电话，声音发颤');
  });

  it('多个不同标签按出现顺序去重保留', () => {
    const res = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '顾念', inlinetag: '[轻叹] [沉默]', hint: '[沉默] 她没说话' }] },
      1,
      [],
    );
    expect(res.lines[0].inlineTag).toBe('[轻叹] [沉默]');
  });

  it('原文已带段首风格时不重复插入', () => {
    expect(composeAssistantContent('(哽咽)接电话', '(哽咽)', '[轻叹]')).toBe('(哽咽)[轻叹]接电话');
  });

  it('正文已有同名标签时不重复插入', () => {
    expect(composeAssistantContent('[轻叹]接电话', '', '[轻叹]')).toBe('[轻叹]接电话');
    expect(composeAssistantContent('接电话[轻叹]', '', '[轻叹]')).toBe('接电话[轻叹]');
  });

  it('buildMimoPayload 预置音色 assistant 正文包含句内音频标签', () => {
    const payload = buildMimoPayload(
      { mode: 'mimo_preset', text: '接电话', inlineTag: '[轻叹]', presetVoice: '茉莉' },
      { ...DEFAULT_SETTINGS.mimo },
    );
    const assistant = payload.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toContain('[轻叹]');
  });

  it('普通 hint 不会被当成标签（只有方括号才算）', () => {
    const res = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '旁白', hint: '压低声音，放慢语速。' }] },
      1,
      [],
    );
    expect(res.lines[0].inlineTag).toBeUndefined();
    expect(res.lines[0].hint).toBe('压低声音，放慢语速。');
  });

  it('显式 inlinetag 的裸词规范为方括号，指导语一律丢弃', () => {
    const bare = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '旁白', inlinetag: '轻叹', hint: '压低声音' }] },
      1,
      [],
    );
    expect(bare.lines[0].inlineTag).toBe('[轻叹]');

    const prose = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '旁白', inlinetag: '压低声音，放慢语速。' }] },
      1,
      [],
    );
    expect(prose.lines[0].inlineTag).toBeUndefined();
  });

  it('纯原声克隆：只有普通 hint 时正文不被污染且不产生 user 消息', () => {
    // 完整链路：标注结果 → 回填行 → 合成 payload
    const annotated = normalizeAnnotation(
      { lines: [{ i: 0, speaker: '旁白', hint: '压低声音，放慢语速。' }] },
      1,
      [],
    );
    const line = mergeAnnotationLine(
      { id: 'l1', index: 0, text: '天亮了。', isDialogue: false, speakerId: NARRATOR_ID },
      annotated.lines[0],
      NARRATOR_ID,
    );

    const payload = buildMimoPayload(
      {
        mode: 'mimo_clone',
        text: line.text,
        styleTag: line.styleTag,
        inlineTag: line.inlineTag,
        directingHint: line.directingHint,
        clonedVoice: {
          mimeType: 'audio/wav',
          base64Data: 'UklGRg==',
          defaultStyle: '',
          // 纯原声：不传 sceneMode，默认 pure
        },
      },
      { ...DEFAULT_SETTINGS.mimo },
    );
    const assistant = payload.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('天亮了。');
    expect(payload.messages.some((m) => m.role === 'user')).toBe(false);
  });

  it('composeAssistantContent 忽略非方括号的 inlineTag', () => {
    expect(composeAssistantContent('天亮了。', '', '压低声音，放慢语速。')).toBe('天亮了。');
  });
});

describe('历史脏数据清洗', () => {
  it('sanitizeInlineTag 只保留方括号标签', () => {
    expect(sanitizeInlineTag('压低声音，放慢语速。')).toBeUndefined();
    expect(sanitizeInlineTag('[轻叹] [轻叹]')).toBe('[轻叹]');
    expect(sanitizeInlineTag('压低声音 [轻叹]')).toBe('[轻叹]');
    expect(sanitizeInlineTag(undefined)).toBeUndefined();
  });

  it('sanitizeChapterInlineTags 清掉脏值且不改动干净章节', () => {
    const base = {
      id: 'b1:0',
      bookId: 'b1',
      index: 0,
      title: '第一章',
      charCount: 10,
    };
    const dirty = sanitizeChapterInlineTags({
      ...base,
      lines: [
        { id: 'l1', index: 0, text: '天亮了。', isDialogue: false, speakerId: NARRATOR_ID, inlineTag: '压低声音，放慢语速。' },
        { id: 'l2', index: 1, text: '她抬头。', isDialogue: false, speakerId: NARRATOR_ID, inlineTag: '[轻叹]' },
      ],
    });
    expect(dirty.lines[0].inlineTag).toBeUndefined();
    expect(dirty.lines[1].inlineTag).toBe('[轻叹]');

    const clean = {
      ...base,
      lines: [{ id: 'l1', index: 0, text: '天亮了。', isDialogue: false, speakerId: NARRATOR_ID }],
    };
    // 无脏值时返回同一引用，避免无意义重渲染
    expect(sanitizeChapterInlineTags(clean)).toBe(clean);
  });

  it('重新标注时缺省 inlineTag 会清掉旧值', () => {
    const line: ScriptLine = {
      id: 'l1',
      index: 0,
      text: '天亮了。',
      isDialogue: false,
      speakerId: NARRATOR_ID,
      inlineTag: '压低声音，放慢语速。',
      styleTag: '(哽咽)',
    };
    const merged = mergeAnnotationLine(line, { i: 0, speaker: '旁白' }, NARRATOR_ID);
    expect(merged.inlineTag).toBeUndefined();
    expect(merged.styleTag).toBe('(哽咽)');
  });
});

describe('句内标签参与音频缓存键', () => {
  const voice: ClonedVoice = {
    id: 'v1',
    name: '旁白',
    gender: 'female',
    ageGroup: 'youth',
    tags: [],
    defaultStyle: '',
    mimeType: 'audio/wav',
    base64Data: 'UklGRg==',
    durationSec: 10,
    sizeBytes: 900,
    createdAt: 1,
  };
  const book: Book = {
    id: 'b1',
    title: '测试书',
    importedAt: 1,
    chapterCount: 1,
    totalChars: 10,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 1,
  };
  const settings = {
    ...DEFAULT_SETTINGS,
    globalDefaultClonedVoiceId: 'v1',
    mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-test' },
  };

  function keyOf(line: ScriptLine): string {
    const plan = resolveVoiceForLine({
      line,
      book,
      characters: [makeNarratorCharacter('b1', { clonedVoiceId: 'v1' })],
      clonedVoices: [voice],
      settings,
    });
    return buildCacheKey({
      engine: plan.engine,
      voiceKey: plan.voiceKey,
      style: plan.styleKey,
      text: line.text,
    });
  }

  it('加了 [轻叹] 后不会命中无标签的旧音频，原有缓存仍可用', async () => {
    resetDbCacheForTest();
    const plain: ScriptLine = {
      id: 'l1',
      index: 0,
      text: '接电话',
      isDialogue: false,
      speakerId: NARRATOR_ID,
    };
    const tagged: ScriptLine = { ...plain, inlineTag: '[轻叹]' };

    const plainKey = keyOf(plain);
    expect(keyOf(tagged)).not.toBe(plainKey);

    await putCachedAudio({
      key: plainKey,
      bookId: book.id,
      bytes: validWav(16),
      mimeType: 'audio/wav',
    });

    expect(await getCachedAudio(plainKey)).toBeTruthy();
    // 关键断言：加标签后必须重新合成，而不是返回旧音频
    expect(await getCachedAudio(keyOf(tagged))).toBeUndefined();
  });
});
