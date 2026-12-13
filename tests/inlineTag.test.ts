import { describe, expect, it } from 'vitest';
import { normalizeAnnotation } from '../src/core/aiService';
import { buildMimoPayload, composeAssistantContent } from '../src/core/mimoTts';
import { DEFAULT_SETTINGS } from '../src/storage/settings';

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

  it('buildMimoPayload 预置音色 assistant 正文包含句内音频标签', () => {
    const payload = buildMimoPayload(
      { mode: 'mimo_preset', text: '接电话', inlineTag: '[轻叹]', presetVoice: '茉莉' },
      { ...DEFAULT_SETTINGS.mimo },
    );
    const assistant = payload.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toContain('[轻叹]');
  });
});
