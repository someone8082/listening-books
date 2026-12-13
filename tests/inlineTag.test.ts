import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { normalizeAnnotation } from '../src/core/aiService';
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
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/mpeg',
    });

    expect(await getCachedAudio(plainKey)).toBeTruthy();
    // 关键断言：加标签后必须重新合成，而不是返回旧音频
    expect(await getCachedAudio(keyOf(tagged))).toBeUndefined();
  });
});
