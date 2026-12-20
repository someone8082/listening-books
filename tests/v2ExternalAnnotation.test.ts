import 'fake-indexeddb/auto';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyExternalResult,
  buildExternalPrompt,
  checkExternalStructure,
  computeChapterDigest,
  parseExternalResultText,
  planExternalTasks,
  sha256HexSync,
  undoExternalImport,
  validateExternalResult,
  type ExternalValidationContext,
} from '../src/core/externalAnnotation';
import { getChapter, getExternalTask, listCharacters, openDb, putCharacter, putChapter, resetDbCacheForTest } from '../src/storage/db';
import type { CharacterProfile, Chapter } from '../src/types/models';

const DIR = 'docs/v2/external-annotation';
const readJson = (name: string): any => JSON.parse(readFileSync(`${DIR}/${name}`, 'utf8'));
const task = readJson('示例小说-待解析.json');
const standard = readJson('普通解析标准结果.json');
const detailed = readJson('精标解析标准结果.json');
const errorCases = readJson('错误结果示例.json').cases;

function chapterFromTask(c: any): Chapter {
  return {
    id: c.chapterId,
    bookId: task.bookId,
    index: c.chapterIndex,
    title: c.chapterTitle,
    charCount: c.lines.reduce((a: number, l: any) => a + l.text.length, 0),
    lines: c.lines.map((l: any, i: number) => ({
      id: l.id,
      index: i,
      text: l.text,
      isDialogue: l.text.includes('“') || l.text.includes('”'),
      speakerId: 'narrator',
    })),
  };
}
const chapters: Chapter[] = task.chapters.map(chapterFromTask);
const characters: CharacterProfile[] = task.knownCharacters.map((c: any, i: number) => ({
  id: c.id,
  bookId: task.bookId,
  name: c.name,
  aliases: c.aliases ?? [],
  isNarrator: false,
  colorIndex: i,
  gender: c.gender,
  ageGroup: c.ageGroup,
  engine: 'system_tts',
  voiceDescription: '',
  sentenceCount: 0,
}));
const ctx: ExternalValidationContext = { book: { id: task.bookId, title: task.bookTitle }, chapters, characters };

async function clearAll(): Promise<void> {
  resetDbCacheForTest();
  const db = await openDb();
  const names = Array.from(db.objectStoreNames);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite');
    for (const name of names) tx.objectStore(name).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

beforeEach(async () => {
  await clearAll();
});

describe('M4 样本包与摘要', () => {
  it('sample 文本长度为 3000–5000 字，章节 3–5 章', () => {
    const text = readFileSync(`${DIR}/示例小说.txt`, 'utf8').replace(/\s/g, '');
    expect(text.length).toBeGreaterThanOrEqual(3000);
    expect(text.length).toBeLessThanOrEqual(5000);
    expect(task.chapters.length).toBeGreaterThanOrEqual(3);
    expect(task.chapters.length).toBeLessThanOrEqual(5);
  });

  it('sha256HexSync 与 Node crypto 一致；chapterDigest 可复算', () => {
    const probe = '轻咕听书';
    expect(sha256HexSync(probe)).toBe(createHash('sha256').update(probe).digest('hex'));
    expect(computeChapterDigest(chapters[0]!)).toBe(task.chapters[0].chapterDigest);
  });
});

describe('M4 标准结果校验（12 道门禁）', () => {
  it('普通解析标准结果校验通过', () => {
    const res = validateExternalResult(standard, ctx);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.preview?.updatedLines).toBeGreaterThan(0);
  });

  it('精标解析标准结果校验通过（含 emotion/action）', () => {
    const res = validateExternalResult(detailed, ctx);
    expect(res.ok).toBe(true);
  });

  it('允许 ```json 围栏与语法错误定位', () => {
    const wrapped = '```json\n' + JSON.stringify(standard) + '\n```';
    expect(parseExternalResultText(wrapped).ok).toBe(true);
    const bad = parseExternalResultText('{"a": ');
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe('JSON_SYNTAX');
  });

  it('错误结果示例逐个命中预期错误码', () => {
    for (const c of errorCases) {
      const res = validateExternalResult(c.payload, ctx);
      if (c.expectErrorCode) {
        expect(res.ok, c.name).toBe(false);
        expect(res.errors.map((e) => e.code), c.name).toContain(c.expectErrorCode);
      } else if (c.expectWarningCode) {
        expect(res.warnings.map((e) => e.code), c.name).toContain(c.expectWarningCode);
      }
    }
  });

  it('__proto__ 污染拦截', () => {
    const polluted = JSON.parse('{"bookId":"x","chapters":[],"__proto__":{"polluted":true}}');
    expect(checkExternalStructure(polluted).ok).toBe(false);
  });

  it('人工锁优先：manualSpeaker 行跳过覆盖', () => {
    const locked = chapters.map((c) =>
      c.id === chapters[0]!.id ? { ...c, lines: c.lines.map((l) => ({ ...l, manualSpeaker: true })) } : c,
    );
    const res = validateExternalResult(standard, { ...ctx, chapters: locked });
    expect(res.ok).toBe(true);
    expect(res.preview?.skippedByManualLock).toBeGreaterThan(0);
  });
});

describe('M4 长篇分批规划器', () => {
  it('百万字小说按字数自动拆批，绝不塞进单个任务', () => {
    const many: Chapter[] = Array.from({ length: 200 }, (_, i) => ({
      id: `b:${i}`,
      bookId: 'b',
      index: i,
      title: `第${i}章`,
      charCount: 5000,
      lines: [{ id: `b:${i}:0`, index: 0, text: '字'.repeat(5000), isDialogue: false, speakerId: 'narrator' }],
    }));
    const payloads = planExternalTasks({ book: { id: 'b', title: '百万字' }, chapters: many, mode: 'normal', strategy: 'chars', maxChars: 12000, knownCharacters: [] });
    expect(payloads.length).toBeGreaterThan(20);
    for (const p of payloads) {
      const total = p.chapters.reduce((a, c) => a + c.lines.reduce((x, l) => x + l.text.length, 0), 0);
      expect(total).toBeLessThanOrEqual(12000);
      expect(p.batchTotal).toBe(payloads.length);
      expect(p.chapters.length).toBeGreaterThan(0);
    }
    expect(new Set(payloads.map((p) => p.taskId)).size).toBe(payloads.length);
  });

  it('按章节数 / token 分批与 knownCharacters 携带', () => {
    const p = planExternalTasks({ book: { id: 'b', title: 't' }, chapters, mode: 'detailed', strategy: 'chapters', chaptersPerBatch: 2, knownCharacters: task.knownCharacters });
    expect(p.length).toBe(3);
    expect(p[0]!.knownCharacters.length).toBe(4);
    const pt = planExternalTasks({ book: { id: 'b', title: 't' }, chapters, mode: 'normal', strategy: 'tokens', maxTokens: 500 });
    expect(pt.length).toBeGreaterThan(1);
  });

  it('buildExternalPrompt 含防 Prompt 注入规则', () => {
    const p = planExternalTasks({ book: { id: 'b', title: 't' }, chapters: [chapters[0]!], mode: 'normal', strategy: 'chapter' })[0]!;
    const prompt = buildExternalPrompt(p);
    expect(prompt).toContain('Prompt 注入');
    expect(prompt).toContain(p.taskId);
  });
});

describe('M4 原子写入 / 幂等 / 一键撤销', () => {
  it('双书同任务号不覆盖撤销记录，换任务号后可独立导入并交叉撤销', async () => {
    const bookId = 'book-B';
    const other = { book: { ...ctx.book, id: bookId },
      chapters: chapters.map(c => ({ ...c, bookId, id: bookId + ':' + c.index })),
      characters: characters.map(c => ({ ...c, bookId })) };
    const payload = structuredClone(standard);
    payload.bookId = bookId;
    other.chapters.forEach((c, i) => { payload.chapters[i].chapterId = c.id; });
    const first = await applyExternalResult(standard, ctx);
    expect(first.applied).toBe(true);
    const snapshot = await getExternalTask(first.taskId!);
    expect((await applyExternalResult(payload, other)).errors?.[0]?.code).toBe('TASK_CONFLICT');
    expect(await getExternalTask(first.taskId!)).toEqual(snapshot);
    expect(await getChapter(other.chapters[0]!.id)).toBeUndefined();
    payload.taskId = 'task-B';
    expect((await applyExternalResult(payload, other)).applied).toBe(true);
    const roles = await listCharacters(bookId);
    expect(roles.length).toBeGreaterThan(0);
    const before = await getChapter(other.chapters[0]!.id);
    expect((await undoExternalImport(first.taskId!)).ok).toBe(true);
    expect(await listCharacters(bookId)).toEqual(roles);
    expect(await getChapter(other.chapters[0]!.id)).toEqual(before);
    expect((await undoExternalImport(payload.taskId)).ok).toBe(true);
    expect(await listCharacters(bookId)).toEqual([]);
  });

  it('apply 两次：第二次幂等；undo 还原原章节', async () => {
    const first = await applyExternalResult(standard, ctx);
    expect(first.ok).toBe(true);
    expect(first.applied).toBe(true);

    // 第一次导入后章节应更新（speakerId 改变）
    const importedChapter = await getChapter('book-demo-wugang:0');
    expect(importedChapter).toBeDefined();
    expect(importedChapter!.lines.some((l) => l.speakerId !== 'narrator')).toBe(true);

    const second = await applyExternalResult(standard, ctx);
    expect(second.idempotent).toBe(true);
    expect(second.applied).toBe(false);

    const undone = await undoExternalImport(first.taskId!);
    expect(undone.ok).toBe(true);
    const afterUndo = await getChapter('book-demo-wugang:0');
    expect(afterUndo!.lines.every((l) => l.speakerId === 'narrator')).toBe(true);
    expect((await getExternalTask(first.taskId!))?.status).toBe('undone');
  });

  it('同一外部角色 id 会生成书籍范围内部 id，且撤销不会误删其他书角色', async () => {
    const otherBookCharacter: CharacterProfile = {
      id: 'ext:placeholder',
      bookId: 'other-book',
      name: '另一书角色',
      aliases: [],
      isNarrator: false,
      colorIndex: 0,
      engine: 'system_tts',
      voiceDescription: '',
      sentenceCount: 0,
    };
    // 先导入一次取得稳定的内部 ID，再把同 ID 角色放入另一书，复现全局主键冲突场景。
    const first = await applyExternalResult(standard, ctx);
    expect(first.ok).toBe(true);
    const importedChars = await listCharacters(task.bookId);
    const imported = importedChars.find((character) => character.name !== '旁白' && !characters.some((known) => known.id === character.id));
    expect(imported).toBeDefined();
    await putCharacter({ ...otherBookCharacter, id: imported!.id });
    const undone = await undoExternalImport(first.taskId!);
    expect(undone.ok).toBe(true);
    expect((await listCharacters('other-book')).some((character) => character.id === imported!.id)).toBe(true);
  });

  it('本次导入新增角色会在撤销时精确删除', async () => {
    for (const character of characters) await putCharacter(character);
    const applied = await applyExternalResult(standard, ctx);
    expect(applied.ok).toBe(true);
    const beforeUndo = await listCharacters(task.bookId);
    expect(beforeUndo.length).toBeGreaterThan(characters.length);
    expect((await undoExternalImport(applied.taskId!)).ok).toBe(true);
    const afterUndo = await listCharacters(task.bookId);
    expect(afterUndo.map((character) => character.id).sort()).toEqual(characters.map((character) => character.id).sort());
  });

  it('缺行默认拒绝，显式允许局部应用时标记 partial', async () => {
    const partialPayload = structuredClone(standard) as any;
    partialPayload.chapters[0].annotations = partialPayload.chapters[0].annotations.slice(1);
    const rejected = validateExternalResult(partialPayload, ctx);
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.map((issue) => issue.code)).toContain('MISSING_LINES');

    const allowed = validateExternalResult(partialPayload, ctx, { allowPartial: true });
    expect(allowed.ok).toBe(true);
    expect(allowed.normalized?.partialChapterIds).toContain(partialPayload.chapters[0].chapterId);
    const applied = await applyExternalResult(partialPayload, ctx, { allowPartial: true });
    expect(applied.ok).toBe(true);
    expect((await getChapter(partialPayload.chapters[0].chapterId))?.aiAnnotationStatus).toBe('partial');
  });

  it('导入后章节被人工修改时，撤销返回冲突并保留当前修改', async () => {
    const applied = await applyExternalResult(standard, ctx);
    expect(applied.ok).toBe(true);
    const current = await getChapter(chapters[0]!.id);
    expect(current).toBeDefined();
    await putChapter({ ...current!, lines: current!.lines.map((line, index) => index === 0 ? { ...line, manualSpeaker: true } : line) });
    const undone = await undoExternalImport(applied.taskId!);
    expect(undone.ok).toBe(false);
    expect(undone.conflict).toBe(true);
    expect((await getChapter(chapters[0]!.id))?.lines[0]?.manualSpeaker).toBe(true);
  });
});
