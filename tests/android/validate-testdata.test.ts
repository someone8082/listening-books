import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildBookFromText, countNamedCharacters } from '../../src/core/bookImporter';

const CASES: Array<[string, number]> = [
  ['A', 3],
  ['B', 20],
  ['C', 200],
];

describe('generated test books import through the real TXT importer', () => {
  for (const [letter, n] of CASES) {
    it(`book ${letter}: ${n} chapters, 2 named characters, all markers preserved, no bracket-speaker false positives`, () => {
      const file = path.resolve(process.cwd(), 'tmp', 'testdata', `testbook_${letter}_${n}ch.txt`);
      const text = fs.readFileSync(file, 'utf8');
      const { chapters } = buildBookFromText(text, `testbook_${letter}_${n}ch.txt`, {
        newBookId: () => `book-${letter}`,
        now: () => 1,
      });
      expect(chapters.length).toBe(n);

      const allLines = chapters.flatMap((c) => c.lines);
      const dialogue = allLines.filter((l) => l.isDialogue).length;
      const names = countNamedCharacters(allLines);
      // normal-novel import must NOT auto-create characters (the old bracketed design created 61/401/4001 fakes)
      expect(names).toBe(0);

      const markers = text.match(new RegExp(`QG${letter}\\d{3}L\\d{2}`, 'g')) ?? [];
      const unique = new Set(markers);
      expect(unique.size).toBe(n * 12);
      const withMarker = allLines.filter((l) => /QG[A-Z]\d{3}L\d{2}/.test(l.text)).length;
      expect(withMarker).toBe(allLines.length);

      // no speaker id may look like an old bracketed marker
      const badSpeakers = allLines.filter((l) => /^[A-Z]-\d{3}-\d{2}$/.test(l.speakerId));
      expect(badSpeakers.length).toBe(0);

      console.log(JSON.stringify({ letter, chapters: chapters.length, lines: allLines.length, dialogue, names }));
      expect(dialogue).toBeGreaterThan(0);
    });
  }
});
