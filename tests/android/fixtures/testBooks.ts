/**
 * Deterministic test-book fixture (TS port) - self-contained so `npm test` works on a fresh checkout
 * (tmp/testdata is gitignored). Mirrors tests/android/gen-testdata.py.
 */
export interface TestBookSpec {
  letter: 'A' | 'B' | 'C';
  place: string;
  names: [string, string];
  seed: number;
  chapters: number;
  spots: string[];
  acts: string[];
  era: string;
}

export const TEST_BOOKS: Record<'A' | 'B' | 'C', TestBookSpec> = {
  A: { letter: 'A', place: '青岚镇', names: ['林夏', '陈默'], seed: 1103, chapters: 3, spots: ['石桥', '稻田', '旧祠堂', '溪边'], acts: ['割稻', '挑水', '磨豆腐', '赶集'], era: '清晨' },
  B: { letter: 'B', place: '星海城', names: ['顾川', '沈月'], seed: 2207, chapters: 20, spots: ['空港', '霓虹街', '轨道站', '天台'], acts: ['看列车', '修天线', '值夜班', '送快递'], era: '午后' },
  C: { letter: 'C', place: '暮雪国', names: ['陆沉', '白芷'], seed: 3301, chapters: 200, spots: ['冰原', '雪岭', '王城', '驿站'], acts: ['守夜', '煮茶', '练剑', '送信'], era: '黄昏' },
};

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeTestBook(letter: 'A' | 'B' | 'C'): string {
  const b = TEST_BOOKS[letter];
  const r = rng(b.seed);
  const out: string[] = [];
  for (let ci = 1; ci <= b.chapters; ci++) {
    out.push(`第${ci}章 ${b.place}纪事${ci}`);
    out.push('');
    for (let li = 1; li <= 12; li++) {
      const marker = `QG${letter}${String(ci).padStart(3, '0')}L${String(li).padStart(2, '0')}`;
      const name = b.names[Math.floor(r() * b.names.length)];
      const spot = b.spots[Math.floor(r() * b.spots.length)];
      const act = b.acts[Math.floor(r() * b.acts.length)];
      if (li % 2 === 1) {
        out.push(`${b.era}时分，${name}在${b.place}的${spot}${act}，心里记下了编号${marker}。`);
      } else {
        out.push(`“${name}小声说，${b.place}的${spot}今天真安静，记录编号${marker}。”`);
      }
    }
    out.push('');
  }
  return out.join('\n');
}

export function makeAllTestBooks(): Array<{ letter: 'A' | 'B' | 'C'; chapters: number; text: string }> {
  return (['A', 'B', 'C'] as const).map((letter) => ({ letter, chapters: TEST_BOOKS[letter].chapters, text: makeTestBook(letter) }));
}

export const TEST_BOOK_CHARACTERS: Record<'A' | 'B' | 'C', Array<{ name: string; gender: string; ageGroup: string }>> = {
  A: [{ name: '林夏', gender: 'female', ageGroup: 'youth' }, { name: '陈默', gender: 'male', ageGroup: 'youth' }],
  B: [{ name: '顾川', gender: 'male', ageGroup: 'youth' }, { name: '沈月', gender: 'female', ageGroup: 'youth' }],
  C: [{ name: '陆沉', gender: 'male', ageGroup: 'middle' }, { name: '白芷', gender: 'female', ageGroup: 'youth' }],
};
