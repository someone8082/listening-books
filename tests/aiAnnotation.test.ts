import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aiAnnotationProgress,
  aiDetailedDirectingStore,
  cancelAiAnnotation,
  pendingBookReparseStore,
  resetAiAnnotationForTest,
  resumeBookReparse,
  setAiDetailedDirecting,
  startAnnotateBook,
} from '../src/state/aiAnnotation';
import { appStore, applyAnnotation, openBook, removeBook } from '../src/state/store';
import {
  clearAllStores,
  deleteBook,
  getBook,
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

  it('P1：运行中途修改 LLM 端点/模型时暂停任务，绝不把下一章书稿自动发往新服务', async () => {
    await saveBookWithChapters(makeBook('book-p1', '端点隔离测试', 2), [
      makeChapter('book-p1', 0),
      makeChapter('book-p1', 1),
    ]);
    await putCharacter(makeNarratorCharacter('book-p1'));
    await openBook('book-p1');

    const requestedUrls: string[] = [];
    let releaseFirst: (res: HttpResponse) => void = () => {};
    const transport = (req: HttpRequest): Promise<HttpResponse> => {
      requestedUrls.push(req.url);
      if (requestedUrls.length === 1) {
        return new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve({
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '主角乙', gender: 'female' }],
                  lines: [{ i: 1, speaker: '主角乙' }],
                }),
              },
            },
          ],
        }),
      });
    };

    setAiDetailedDirecting(true);
    const task = startAnnotateBook({
      bookId: 'book-p1',
      bookTitle: '端点隔离测试',
      deps: { transport },
    });

    await new Promise((r) => setTimeout(r, 15));
    // 模拟用户在第 1 章请求期间切换了设置页 LLM 端点 B
    appStore.set((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        llm: {
          provider: 'custom',
          apiKey: 'sk-provider-b',
          baseUrl: 'https://api.provider-b.test/v1',
          model: 'model-b',
        },
      },
    }));

    releaseFirst({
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

    // 仅第 1 章发往原端点 A，绝不把第 2 章发往新端点 B，且任务进入 paused 并保留第 1 章成果
    expect(requestedUrls).toEqual(['https://api.example.test/v1/chat/completions']);
    expect(aiAnnotationProgress.get()).toMatchObject({
      status: 'paused',
      completedChapters: 1,
      detailedDirecting: true,
    });
    // 模拟切页重挂后「精标模式」偏好仍保留为 true
    expect(aiDetailedDirectingStore.get()).toBe(true);

    // 用户确认后再次点击续跑：此时才把第 2 章发往新端点 B
    await startAnnotateBook({
      bookId: 'book-p1',
      bookTitle: '端点隔离测试',
      deps: { transport },
    });
    expect(requestedUrls).toEqual([
      'https://api.example.test/v1/chat/completions',
      'https://api.provider-b.test/v1/chat/completions',
    ]);
    expect(aiAnnotationProgress.get()?.status).toBe('done');
  });

  it('P2：解析中途删除书籍时立即终止任务且单事务原子放弃回写，IndexedDB 零残留孤儿章节与角色', async () => {
    await saveBookWithChapters(makeBook('book-del', '待删测试书', 2), [
      makeChapter('book-del', 0),
      makeChapter('book-del', 1),
    ]);
    await putCharacter(makeNarratorCharacter('book-del'));
    await openBook('book-del');

    // 1) 并发删书：removeBook 应先取消并等待任务退出，再级联删除
    const hangingTransport = (req: HttpRequest): Promise<HttpResponse> =>
      new Promise((_, reject) => {
        req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        });
      });
    const task = startAnnotateBook({
      bookId: 'book-del',
      bookTitle: '待删测试书',
      deps: { transport: hangingTransport },
    });
    await new Promise((r) => setTimeout(r, 15));
    await removeBook('book-del');
    await task;

    expect(aiAnnotationProgress.get()?.status).toBe('cancelled');
    expect(await getBook('book-del')).toBeUndefined();
    expect(await listChapters('book-del')).toEqual([]);
    expect(await listCharacters('book-del')).toEqual([]);

    // 2) 迟到的标注提交（即便已拿到响应体，在落库前书已被删）：单事务原子校验必须拒绝写入，零残留
    await saveBookWithChapters(makeBook('book-late', '迟到回写测试', 1), [makeChapter('book-late', 0)]);
    await putCharacter(makeNarratorCharacter('book-late'));
    await openBook('book-late');
    await deleteBook('book-late');

    const outcome = await applyAnnotation('book-late', 'book-late:0', {
      characters: [{ name: '幽灵角色', gender: 'female' }],
      lines: [{ i: 1, speaker: '幽灵角色' }],
    });
    expect(outcome.bookDeleted).toBe(true);
    expect(await getBook('book-late')).toBeUndefined();
    expect(await listChapters('book-late')).toEqual([]);
    expect(await listCharacters('book-late')).toEqual([]);
  });

  it('P2：精标模式纯旁白章收到空回包时保留原数据并标未完成，下次续跑不会跳过该章', async () => {
    const narratorChapter: Chapter = {
      id: 'book-detail-empty:0',
      bookId: 'book-detail-empty',
      index: 0,
      title: '纯旁白序章',
      charCount: 16,
      lines: [
        {
          id: 'book-detail-empty:0:0',
          index: 0,
          text: '夜色渐深。',
          isDialogue: false,
          speakerId: 'narrator',
          styleTag: '(旧旁白)',
        },
        {
          id: 'book-detail-empty:0:1',
          index: 1,
          text: '长街无声。',
          isDialogue: false,
          speakerId: 'narrator',
        },
      ],
    };
    await saveBookWithChapters(makeBook('book-detail-empty', '纯旁白测试', 1), [narratorChapter]);
    await putCharacter(makeNarratorCharacter('book-detail-empty'));
    await openBook('book-detail-empty');

    // 第一轮：精标收到空 lines（自动重试 1 次共 2 次），应保留原 styleTag 并标为未完成
    let emptyCalls = 0;
    await startAnnotateBook({
      bookId: 'book-detail-empty',
      bookTitle: '纯旁白测试',
      detailedDirecting: true,
      deps: {
        transport: async () => {
          emptyCalls += 1;
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { content: '{"characters":[],"lines":[]}' } }],
            }),
          };
        },
      },
    });
    expect(emptyCalls).toBe(2);
    const afterEmpty = (await listChapters('book-detail-empty'))[0];
    expect(afterEmpty.aiAnnotated).toBe(false);
    expect(afterEmpty.aiAnnotationStatus).toBe('partial');
    expect(afterEmpty.lines[0].styleTag).toBe('(旧旁白)');
    expect(aiAnnotationProgress.get()?.partialChapters).toBe(1);

    // 第二轮点续跑：绝不跳过这章，成功拿到精标后才标为 aiAnnotated: true
    let resumeCalls = 0;
    await startAnnotateBook({
      bookId: 'book-detail-empty',
      bookTitle: '纯旁白测试',
      detailedDirecting: true,
      deps: {
        transport: async () => {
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
                      characters: [],
                      lines: [
                        { i: 0, speaker: '旁白', tag: '(轻缓)' },
                        { i: 1, speaker: '旁白', tag: '(低沉)' },
                      ],
                    }),
                  },
                },
              ],
            }),
          };
        },
      },
    });
    expect(resumeCalls).toBe(1);
    const afterResume = (await listChapters('book-detail-empty'))[0];
    expect(afterResume.aiAnnotated).toBe(true);
    expect(afterResume.aiAnnotationStatus).toBe('complete');
    expect(afterResume.lines[0].styleTag).toBe('(轻缓)');
  });

  it('P2：三章全已标注的书重跑全书并在第 1 章后换模型暂停，继续本轮重跑只发剩余 2 章且保留原标注', async () => {
    const completedBook = { ...makeBook('book-reparse', '重跑续跑测试', 3), aiParsedChapters: 3 };
    const chapters = [0, 1, 2].map((idx) =>
      makeChapter('book-reparse', idx, {
        aiAnnotated: true,
        aiAnnotationStatus: 'complete',
        lines: [
          { id: `book-reparse:${idx}:0`, index: 0, text: `第${idx + 1}章旁白。`, isDialogue: false, speakerId: 'narrator' },
          { id: `book-reparse:${idx}:1`, index: 1, text: `「第${idx + 1}章对白！」`, isDialogue: true, speakerId: 'old-speaker' },
        ],
      }),
    );
    await saveBookWithChapters(completedBook, chapters);
    await putCharacter(makeNarratorCharacter('book-reparse'));
    await openBook('book-reparse');

    const sentLog: Array<{ url: string; userSnippet: string }> = [];
    let releaseFirst: (res: HttpResponse) => void = () => {};
    const transport = (req: HttpRequest): Promise<HttpResponse> => {
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const match = user.match(/第\d章对白/);
      sentLog.push({ url: req.url, userSnippet: match?.[0] ?? '' });
      if (sentLog.length === 1) {
        return new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve({
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '新模型角色', gender: 'female' }],
                  lines: [{ i: 1, speaker: '新模型角色' }],
                }),
              },
            },
          ],
        }),
      });
    };

    // 1) 重跑全书：第 1 章请求期间切换模型 B
    const run1 = startAnnotateBook({
      bookId: 'book-reparse',
      bookTitle: '重跑续跑测试',
      forceReparseAll: true,
      deps: { transport },
    });
    await new Promise((r) => setTimeout(r, 15));
    appStore.set((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        llm: {
          provider: 'custom',
          apiKey: 'sk-provider-b',
          baseUrl: 'https://api.provider-b.test/v1',
          model: 'model-b',
        },
      },
    }));
    releaseFirst({
      status: 200,
      headers: {},
      text: JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                characters: [{ name: '旧模型角色', gender: 'male' }],
                lines: [{ i: 1, speaker: '旧模型角色' }],
              }),
            },
          },
        ],
      }),
    });
    await run1;

    // 暂停后：剩余章节 ID 精确记录为第 2、3 章，原书第 2、3 章旧标注仍完整保留供播放
    expect(aiAnnotationProgress.get()).toMatchObject({
      status: 'paused',
      isReparse: true,
      completedChapters: 1,
      remainingChapterIds: ['book-reparse:1', 'book-reparse:2'],
    });
    expect(pendingBookReparseStore.get()?.remainingChapterIds).toEqual([
      'book-reparse:1',
      'book-reparse:2',
    ]);
    const midChapters = await listChapters('book-reparse');
    expect(midChapters[1].aiAnnotated).toBe(true);
    expect(midChapters[1].lines[1].speakerId).toBe('old-speaker');
    expect(midChapters[2].lines[1].speakerId).toBe('old-speaker');

    // 2) 点击「继续本轮重跑」：只向新端点 B 发第 2、3 章（绝不重复请求第 1 章）
    await resumeBookReparse({
      bookId: 'book-reparse',
      bookTitle: '重跑续跑测试',
      deps: { transport },
    });
    expect(sentLog).toEqual([
      { url: 'https://api.example.test/v1/chat/completions', userSnippet: '第1章对白' },
      { url: 'https://api.provider-b.test/v1/chat/completions', userSnippet: '第2章对白' },
      { url: 'https://api.provider-b.test/v1/chat/completions', userSnippet: '第3章对白' },
    ]);
    expect(pendingBookReparseStore.get()).toBeNull();
    expect(aiAnnotationProgress.get()?.status).toBe('done');
  });
});
