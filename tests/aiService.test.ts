import { describe, expect, it } from 'vitest';
import {
  buildAnnotationMessages,
  buildBm25Index,
  extractJsonObject,
  matchVoicesToCharacters,
  normalizeAnnotation,
  searchBm25,
} from '../src/core/aiService';
import type { CharacterProfile, ClonedVoice } from '../src/types/models';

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
});

describe('normalizeAnnotation 规整', () => {
  it('未知角色回退旁白、越界行号丢弃、非法枚举忽略', () => {
    const raw = {
      characters: [
        { name: '顾念', gender: 'female', ageGroup: 'youth' },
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
