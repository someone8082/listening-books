/**
 * TS mirror of mock_llm_server.ann_for(): deterministic annotation derived from the QG markers.
 * Dialogue = even line number (per test-book generator: odd=prose/narration, even=quoted dialogue).
 */
import { TEST_BOOK_CHARACTERS } from './testBooks';

export interface MockAnnotation {
  characters: Array<{ name: string; aliases: string[]; gender: string; ageGroup: string; voiceDescription: string }>;
  lines: Array<{ i: number; speaker: string; tag?: string; hint?: string; inlinetag?: string; skip: boolean }>;
}

export function mockAnnotationForPrompt(prompt: string): MockAnnotation {
  const mm = prompt.match(/QG([ABC])\d{3}L\d{2}/);
  const letter = (mm ? mm[1] : 'A') as 'A' | 'B' | 'C';
  const chars = TEST_BOOK_CHARACTERS[letter];
  const items = [...prompt.matchAll(/^\s*(\d+)\s*[.、．:：]\s*(.+)$/gm)];
  const lines: MockAnnotation['lines'] = [];
  for (const m of items) {
    const i = Number(m[1]);
    const text = m[2];
    const mk = text.match(/QG([ABC])(\d{3})L(\d{2})/);
    const isDialogue = Boolean(mk && Number(mk[3]) % 2 === 0);
    let speaker = '旁白';
    if (isDialogue) {
      const hit = chars.find((c) => text.includes(c.name));
      speaker = hit ? hit.name : chars[0].name;
    }
    const rec: MockAnnotation['lines'][number] = { i, speaker, skip: false };
    if (isDialogue) {
      rec.tag = '(轻声)';
      rec.hint = '语气舒缓';
      rec.inlinetag = '';
    }
    lines.push(rec);
  }
  return {
    characters: chars.map((c) => ({ name: c.name, aliases: [], gender: c.gender, ageGroup: c.ageGroup, voiceDescription: '' })),
    lines,
  };
}
