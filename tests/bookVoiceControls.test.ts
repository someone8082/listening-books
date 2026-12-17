import { describe, expect, it } from 'vitest';
import type { Book, ClonedVoice } from '../src/types/models';
import { resolveBookDefaultVoiceId } from '../src/pages/BookDetailPage';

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
});
