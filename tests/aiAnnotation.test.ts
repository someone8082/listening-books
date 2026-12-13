import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aiAnnotationProgress,
  cancelAiAnnotation,
  resetAiAnnotationForTest,
  startAnnotateBook,
} from '../src/state/aiAnnotation';
import { appStore, openBook } from '../src/state/store';
import {
  clearAllStores,
  listChapters,
  listCharacters,
  putCharacter,
  saveBookWithChapters,
} from '../src/storage/db';
import { makeNarratorCharacter } from '../src/core/characterBinding';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import type { Book, Chapter } from '../src/types/models';

function makeBook(id: string, title: string, chapterCount: number): Book {
  return {
    id,
    title,
    importedAt: 100,
    chapterCount,
    totalChars: chapterCount * 20,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: 0,
  };
}

function makeChapter(bookId: string, index: number, partial?: Partial<Chapter>): Chapter {
  return {
    id: `${bookId}:${index}`,
    bookId,
    index,
    title: `第${index + 1}章`,
    charCount: 20,
    lines: [
      { id: `${bookId}:${index}:0`, index: 0, text: '旁白句。', isDialogue: false, speakerId: 'narrator' },
      { id: `${bookId}:${index}:1`, index: 1, text: '「你好！」', isDialogue: true, speakerId: 'narrator' },
    ],
    ...partial,
  };
}

beforeEach(async () => {
  resetAiAnnotationForTest();
  await clearAllStores();
  appStore.set((prev) => ({
    ...prev,
    settings: {
      ...prev.settings,
      llm: {
        provider: 'custom',
        apiKey: 'sk-test-key',
        baseUrl: 'https://api.example.test/v1',
        model: 'test-model',
      },
    },
  }));
});

afterEach(() => {
  resetAiAnnotationForTest();
});

describe('应用级 AI 全书解析（切页不中断 + 断点续跑 + 切书安全）', () => {
  it('默认跳过已完成章节，仅续跑未解析与部分解析章节；中断/出错后保留已落盘章节并可续跑', async () => {
    const book = makeBook('book-a', '测试长篇', 3);
    const chapters = [
      makeChapter('book-a', 0, { aiAnnotated: true, aiAnnotationStatus: 'complete' }),
      makeChapter('book-a', 1, { aiAnnotated: false, aiAnnotationStatus: 'partial', aiOmittedDialogues: 1 }),
      makeChapter('book-a', 2),
    ];
    await saveBookWithChapters(book, chapters);
    await putCharacter(makeNarratorCharacter('book-a'));
    await openBook('book-a');

    let calls = 0;
    const failOnSecondCall = async (): Promise<HttpResponse> => {
      calls += 1;
      if (calls === 2) {
        throw new Error('模拟网络断开');
      }
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '沐想想', gender: 'female', ageGroup: 'teen' }],
                  lines: [{ i: 1, speaker: '沐想想' }],
                }),
              },
            },
          ],
        }),
      };
    };

    // 第一轮：跳过第 1 章，成功落盘第 2 章，第 3 章断网失败
    await startAnnotateBook({
      bookId: 'book-a',
      bookTitle: '测试长篇',
      deps: { transport: failOnSecondCall },
    });

    expect(calls).toBe(2);
    expect(aiAnnotationProgress.get()).toMatchObject({
      status: 'error',
      completedChapters: 1,
      skippedChapters: 1,
    });
    const afterFirst = await listChapters('book-a');
    expect(afterFirst[1].aiAnnotated).toBe(true);
    expect(afterFirst[2].aiAnnotated).toBeUndefined();

    // 第二轮续跑：自动跳过第 1、2 章，仅补第 3 章（1 次请求）
    let resumeCalls = 0;
    const okTransport = async (): Promise<HttpResponse> => {
      resumeCalls += 1;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '乔南', gender: 'male', ageGroup: 'teen' }],
                  lines: [{ i: 1, speaker: '乔南' }],
                }),
              },
            },
          ],
        }),
      };
    };
    await startAnnotateBook({
      bookId: 'book-a',
      bookTitle: '测试长篇',
      deps: { transport: okTransport },
    });

    expect(resumeCalls).toBe(1);
    expect(aiAnnotationProgress.get()).toMatchObject({
      status: 'done',
      completedChapters: 1,
      skippedChapters: 2,
    });
    const finalChapters = await listChapters('book-a');
    expect(finalChapters.every((c) => c.aiAnnotated)).toBe(true);
  });

  it('全书解析期间切到另一本书，结果仍正确落盘到原书，不污染当前打开的书籍', async () => {
    await saveBookWithChapters(makeBook('book-1', '第一本', 1), [makeChapter('book-1', 0)]);
    await putCharacter(makeNarratorCharacter('book-1'));
    await saveBookWithChapters(makeBook('book-2', '第二本', 1), [makeChapter('book-2', 0)]);
    await putCharacter(makeNarratorCharacter('book-2'));
    await openBook('book-1');

    let release: (res: HttpResponse) => void = () => {};
    const slowTransport = (): Promise<HttpResponse> =>
      new Promise((resolve) => {
        release = resolve;
      });

    const task = startAnnotateBook({
      bookId: 'book-1',
      bookTitle: '第一本',
      deps: { transport: slowTransport },
    });

    // 等待进入请求中后，模拟用户离开并打开另一本书
    await new Promise((r) => setTimeout(r, 15));
    await openBook('book-2');
    expect(appStore.get().activeBookId).toBe('book-2');

    release({
      status: 200,
      headers: {},
      text: JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                characters: [{ name: '主角甲', gender: 'male' }],
                lines: [{ i: 1, speaker: '主角甲' }],
              }),
            },
          },
        ],
      }),
    });
    await task;

    // 原书 book-1 已落盘主角甲与已标注状态；当前打开的 book-2 角色表干净未受污染
    const book1Chars = await listCharacters('book-1');
    const book2Chars = await listCharacters('book-2');
    expect(book1Chars.some((c) => c.name === '主角甲')).toBe(true);
    expect(book2Chars.some((c) => c.name === '主角甲')).toBe(false);
    expect(appStore.get().characters.some((c) => c.name === '主角甲')).toBe(false);
    expect((await listChapters('book-1'))[0].aiAnnotated).toBe(true);
  });

  it('支持在切页后通过全局 cancelAiAnnotation 中止正在运行的全书解析', async () => {
    await saveBookWithChapters(makeBook('book-c', '可取消', 2), [
      makeChapter('book-c', 0),
      makeChapter('book-c', 1),
    ]);
    await putCharacter(makeNarratorCharacter('book-c'));
    await openBook('book-c');

    const abortableTransport = (req: HttpRequest): Promise<HttpResponse> =>
      new Promise((_, reject) => {
        req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        });
      });

    const task = startAnnotateBook({
      bookId: 'book-c',
      bookTitle: '可取消',
      deps: { transport: abortableTransport },
    });
    await new Promise((r) => setTimeout(r, 15));
    cancelAiAnnotation('book-c');
    await task;

    expect(aiAnnotationProgress.get()?.status).toBe('cancelled');
  });
});
