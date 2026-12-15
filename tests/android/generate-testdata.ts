/**
 * Single-source test-data emitter: TS fixture -> tmp/testdata (gitignored) + manifest + expected annotations.
 * Run: npx vite-node tests/android/generate-testdata.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_BOOKS, TEST_BOOK_CHARACTERS, makeTestBook } from './fixtures/testBooks';

const outDir = path.resolve(process.cwd(), 'tmp', 'testdata');
fs.mkdirSync(outDir, { recursive: true });

const manifest: { generator: string; version: number; books: Array<Record<string, unknown>> } = {
  generator: 'tests/android/fixtures/testBooks.ts',
  version: 1,
  books: [],
};
const annotations: Record<string, unknown> = {};

for (const letter of ['A', 'B', 'C'] as const) {
  const spec = TEST_BOOKS[letter];
  const text = makeTestBook(letter);
  const file = `testbook_${letter}_${spec.chapters}ch.txt`;
  fs.writeFileSync(path.join(outDir, file), text, 'utf8');
  const sha = crypto.createHash('sha256').update(text, 'utf8').digest('hex');

  // expected annotations derived from the deterministic marker rule
  const lines: Array<{ i: number; text: string; dialogue: boolean; speaker: string }> = [];
  let i = 0;
  let narration = 0;
  let dialogue = 0;
  for (const raw of text.split('\n')) {
    const t = raw.trim();
    if (!t || /^第\d+章 /.test(t)) continue;
    const mk = t.match(/QG([ABC])(\d{3})L(\d{2})/);
    const isD = Boolean(mk && Number(mk[3]) % 2 === 0);
    const name = TEST_BOOK_CHARACTERS[letter].find((c) => t.includes(c.name))?.name ?? '';
    lines.push({ i, text: t, dialogue: isD, speaker: isD ? name : '旁白' });
    i++;
    if (isD) dialogue++; else narration++;
  }
  annotations[letter] = lines;
  manifest.books.push({
    letter, file, sha256: sha, chapters: spec.chapters, lines: lines.length,
    narration, dialogue, seed: spec.seed,
    characters: TEST_BOOK_CHARACTERS[letter],
  });
  console.log(file, text.length, 'bytes', spec.chapters, 'chapters', 'sha256=' + sha.slice(0, 16));
}
fs.writeFileSync(path.join(outDir, 'expected-annotations.json'), JSON.stringify(annotations, null, 1), 'utf8');
fs.writeFileSync(path.join(outDir, 'fixture-manifest.json'), JSON.stringify(manifest, null, 1), 'utf8');
console.log('wrote expected-annotations.json + fixture-manifest.json');
