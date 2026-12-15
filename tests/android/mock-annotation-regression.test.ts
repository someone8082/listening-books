import { describe, it, expect } from 'vitest';
import { buildBookFromText } from '../../src/core/bookImporter';
import { buildAnnotationMessages, normalizeAnnotation, applyAnnotationToLines } from '../../src/core/aiService';
import { TEST_BOOKS, TEST_BOOK_CHARACTERS, makeTestBook } from './fixtures/testBooks';
import { mockAnnotationForPrompt } from './fixtures/mockAnnotation';

describe('real prompt-level annotation regression (buildBookFromText -> buildAnnotationMessages -> mock -> normalize -> apply)', () => {
  for (const letter of ['A', 'B', 'C'] as const) {
    for (const detailed of [false, true]) {
      it(`book ${letter} detailed=${detailed}: every narrator/dialogue speaker is correct after real apply`, () => {
        const { chapters } = buildBookFromText(makeTestBook(letter), `t-${letter}.txt`, {
          newBookId: () => `b-${letter}`,
          now: () => 1,
        });
        const chars = TEST_BOOK_CHARACTERS[letter];
        const nameToId = new Map(chars.map((c) => [c.name, c.name]));
        let narration = 0;
        let dialogue = 0;
        let wrong = 0;
        for (const chapter of chapters) {
          const lines = chapter.lines;
          const messages = buildAnnotationMessages({
            lines: lines.map((l) => l.text),
            knownNames: [],
            detailedDirecting: detailed,
            lineIsDialogue: lines.map((l) => l.isDialogue),
          });
          const prompt = messages[messages.length - 1].content;
          const raw = mockAnnotationForPrompt(prompt);
          const norm = normalizeAnnotation(raw, lines.length, []);
          const applied = applyAnnotationToLines(lines, norm, nameToId, 'narrator-id');
          lines.forEach((line, i) => {
            const text = line.text;
            const mk = text.match(/QG[A-C](\d{3})L(\d{2})/);
            const expectDialogue = Boolean(mk && Number(mk[2]) % 2 === 0);
            const name = chars.find((c) => text.includes(c.name))?.name ?? chars[0].name;
            const expectedSpeaker = expectDialogue ? name : '旁白';
            const got = applied.lines[i].speakerId;
            const expectedId = expectDialogue ? nameToId.get(expectedSpeaker) : 'narrator-id';
            if (got !== expectedId) wrong++;
            if (expectDialogue) dialogue++; else narration++;
          });
        }
        expect(wrong).toBe(0);
        expect(narration).toBe(TEST_BOOKS[letter].chapters * 6);
        expect(dialogue).toBe(TEST_BOOKS[letter].chapters * 6);
      });
    }
  }
});
