import { describe, it, expect } from 'vitest';
import { buildBookFromText, countNamedCharacters } from '../../src/core/bookImporter';
import { TEST_BOOKS, makeTestBook } from './fixtures/testBooks';

describe('generated test books import through the real TXT importer (TS fixture, no tmp files)', () => {
  for (const letter of ['A', 'B', 'C'] as const) {
    const n = TEST_BOOKS[letter].chapters;
    it(`book ${letter}: ${n} chapters, no fake characters, all markers preserved`, () => {
      const text = makeTestBook(letter);
      const { chapters } = buildBookFromText(text, `testbook_${letter}_${n}ch.txt`, {
        newBookId: () => `book-${letter}`,
        now: () => 1,
      });
      expect(chapters.length).toBe(n);

      const allLines = chapters.flatMap((c) => c.lines);
      const dialogue = allLines.filter((l) => l.isDialogue).length;
      expect(dialogue).toBe(n * 6); // 12 lines per chapter -> 6 dialogue
      expect(countNamedCharacters(allLines)).toBe(0); // must not auto-create characters

      const markers = text.match(new RegExp(`QG${letter}\\d{3}L\\d{2}`, 'g')) ?? [];
      expect(new Set(markers).size).toBe(n * 12);
      const withMarker = allLines.filter((l) => /QG[A-Z]\d{3}L\d{2}/.test(l.text)).length;
      expect(withMarker).toBe(allLines.length);

      const badSpeakers = allLines.filter((l) => /^[A-Z]-\d{3}-\d{2}$/.test(l.speakerId));
      expect(badSpeakers.length).toBe(0);

      // deterministic: same fixture twice -> identical
      expect(makeTestBook(letter)).toBe(text);
    });
  }
});
