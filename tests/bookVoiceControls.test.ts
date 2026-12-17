import { describe, expect, it } from 'vitest';
import type { Book, ClonedVoice } from '../src/types/models';
import { getBookDefaultVoiceState, resolveBookDefaultVoiceId } from '../src/pages/BookDetailPage';

describe('本书默认音色', () => {
  const voices: ClonedVoice[] = [
    {
      id: 'voice-a',
      name: 'A',
      gender: 'female',
      ageGroup: 'youth',
      tags: [],
      defaultStyle: '',
      mimeType: 'audio/wav',
      base64Data: 'a',
      durationSec: 10,
      sizeBytes: 1,
      createdAt: 1,
    },
    {
      id: 'voice-global',
      name: 'Global',
      gender: 'male',
      ageGroup: 'middle',
      tags: [],
      defaultStyle: '',
      mimeType: 'audio/wav',
      base64Data: 'b',
      durationSec: 10,
      sizeBytes: 1,
      createdAt: 2,
    },
  ];

  const book = (defaultClonedVoiceId?: string): Pick<Book, 'defaultClonedVoiceId'> => ({
    defaultClonedVoiceId,
  });

  it('prefers a valid book voice over the global default', () => {
    expect(resolveBookDefaultVoiceId(book('voice-a'), voices, 'voice-global')).toBe('voice-a');
  });

  it('falls back when the book voice was deleted', () => {
    expect(resolveBookDefaultVoiceId(book('deleted'), voices, 'voice-global')).toBe('voice-global');
  });

  it('returns no clone when both selections are invalid', () => {
    expect(resolveBookDefaultVoiceId(book('deleted'), voices, 'missing')).toBeUndefined();
  });

  it('选择框显示跟随全局时保留空 override，同时展示当前生效的全局音色', () => {
    const state = getBookDefaultVoiceState(book(undefined), voices, 'voice-global');
    expect(state.selectedValue).toBe('');
    expect(state.effectiveId).toBe('voice-global');
    expect(state.source).toBe('global');
  });

  it('允许显式固定与当前全局相同的音色，并与跟随全局区分', () => {
    const state = getBookDefaultVoiceState(book('voice-global'), voices, 'voice-global');
    expect(state.selectedValue).toBe('voice-global');
    expect(state.source).toBe('book');
  });

  it('删除本书音色后给出真实回退结果并清空失效选择', () => {
    const withGlobal = getBookDefaultVoiceState(book('deleted'), voices, 'voice-global');
    expect(withGlobal.selectedValue).toBe('');
    expect(withGlobal.effectiveId).toBe('voice-global');
    expect(withGlobal.fallbackNote).toContain('Global');
    const withoutGlobal = getBookDefaultVoiceState(book('deleted'), voices, undefined);
    expect(withoutGlobal.effectiveId).toBeUndefined();
    expect(withoutGlobal.fallbackNote).toContain('预置或系统音色');
  });
});
