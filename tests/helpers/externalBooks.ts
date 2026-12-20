import { applyExternalResult, computeChapterDigest, undoExternalImport } from '../../src/core/externalAnnotation';
import { getChapter, listCharacters, putChapter } from '../../src/storage/db';
import type { Chapter } from '../../src/types/models';

// Run only in a disposable browser context. Never clear an existing database.
export async function checkExternalBooks() {
  const prefix = crypto.randomUUID();
  function fixture(label: string) {
    const id = prefix + label;
    const chapter: Chapter = {
      id: id + ':0', bookId: id, index: 0, title: label, charCount: 8,
      lines: ['“到了。”', '灯亮了。'].map((text, index) => ({
        id: String(index), index, text, isDialogue: index === 0, speakerId: 'narrator',
      })),
    };
    const ctx = { book: { id, title: label }, chapters: [chapter], characters: [] };
    const result = { taskId: prefix, bookId: id, chapters: [{
      chapterId: chapter.id, chapterDigest: computeChapterDigest(chapter),
      characters: [{ id: 'shared', name: '林舟' }],
      annotations: [{ lineId: '0', speakerId: 'shared' }, { lineId: '1', speakerId: 'narrator' }],
    }] };
    return { id, chapter, ctx, result };
  }
  const a = fixture('A');
  const b = fixture('B');
  const apply = ({ result, ctx }: typeof a) => applyExternalResult(result, ctx);
  const snapshot = async () => JSON.stringify([await getChapter(b.chapter.id), await listCharacters(b.id)]);
  await putChapter(a.chapter);
  await putChapter(b.chapter);
  if (!(await apply(a)).applied || !(await apply(a)).idempotent) throw Error('重复导入');
  const original = await snapshot();
  if ((await apply(b)).errors?.[0]?.code !== 'TASK_CONFLICT' || original !== await snapshot()) throw Error('任务冲突');
  b.result.taskId += 'B';
  b.result.chapters[0]!.annotations.pop();
  if ((await apply(b)).ok || original !== await snapshot()) throw Error('缺行误写');
  if (!(await applyExternalResult(b.result, b.ctx, { allowPartial: true })).applied) throw Error('局部确认');
  const current = await getChapter(b.chapter.id);
  if (current?.aiAnnotationStatus !== 'partial' || (await listCharacters(b.id)).length !== 1) throw Error('局部导入');
  const imported = await snapshot();
  if (!(await undoExternalImport(prefix)).ok || imported !== await snapshot()) throw Error('跨书撤销');
  current.lines[0]!.manualSpeaker = true;
  await putChapter(current);
  const locked = await snapshot();
  if (!(await undoExternalImport(b.result.taskId)).conflict || locked !== await snapshot()) throw Error('覆盖人工锁');
  return 'V231 IndexedDB passed';
}
