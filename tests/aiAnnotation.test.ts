import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aiAnnotationProgress,
  aiDetailedDirectingStore,
  cancelAiAnnotation,
  discardPendingBookReparse,
  getBookPendingReparse,
  resetAiAnnotationForTest,
  resumeBookReparse,
  setAiDetailedDirecting,
  shouldRetryChapterDetailed,
  startAnnotateBook,
  startAnnotateChapter,
} from '../src/state/aiAnnotation';
import {
  appStore,
  applyAnnotation,
  openBook,
  removeBook,
  selectChapter,
  setBookPendingReparse,
  setCastMode,
} from '../src/state/store';
import {
  clearAllStores,
  deleteBook,
  getBook,
  listChapters,
  listCharacters,
  putCharacter,
  saveBookWithChapters,
  updateReadingProgress,
} from '../src/storage/db';
import { makeNarratorCharacter } from '../src/core/characterBinding';
import type { HttpRequest, HttpResponse } from '../src/core/httpClient';
import type { Book, Chapter } from '../src/types/models';
import { annotationHint } from '../src/pages/BookDetailPage';

describe('跨书解析状态提示', () => {
  const task = { bookId: 'a', bookTitle: '甲', status: 'running', message: '甲书第 3 章' } as const;

  it('乙书有断点时显示乙书剩余章数，不套用甲书的进度', () => {
    const hint = annotationHint('b', task, 57);
    expect(hint).toContain('《甲》正在后台解析');
    expect(hint).toContain('本书进度已保留，剩 57 章');
    expect(hint).not.toContain('尚未启动');
    expect(hint).not.toContain(task.message);
  });

  it('无断点时不推断本书从未解析，外书暂停后撤掉提示', () => {
    expect(annotationHint('b', task, 0)).toContain('暂停后，再解析本书');
    expect(annotationHint('b', { ...task, status: 'paused' }, 57)).toBe('');
    expect(annotationHint('b', null, 57)).toBe('');
  });

  it('本书任务仅展示自身消息，空消息不回退到跨书提示', () => {
    expect(annotationHint('a', task, 57)).toBe(task.message);
    expect(annotationHint('a', { ...task, message: '' }, 57)).toBe('');
  });
});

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
    cancelAiAnnotation('book-2');
    expect(aiAnnotationProgress.get()).toMatchObject({ status: 'running', bookId: 'book-1' });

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
                lines: [
                  { i: 0, speaker: '旁白', tag: '(轻缓)' },
                  { i: 1, speaker: '主角甲' },
                ],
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
                  lines: [
                    { i: 0, speaker: '旁白', tag: '(平稳)' },
                    { i: 1, speaker: '主角乙' },
                  ],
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
                lines: [
                  { i: 0, speaker: '旁白', tag: '(轻缓)' },
                  { i: 1, speaker: '主角甲' },
                ],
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

  it('P2：精标模式纯旁白章空回包或仅返回部分旁白时保留漏行原数据并标未完成，下次续跑不会跳过', async () => {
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
          styleTag: '(旧旁白0)',
        },
        {
          id: 'book-detail-empty:0:1',
          index: 1,
          text: '长街无声。',
          isDialogue: false,
          speakerId: 'narrator',
          styleTag: '(旧旁白1)',
        },
      ],
    };
    await saveBookWithChapters(makeBook('book-detail-empty', '纯旁白测试', 1), [narratorChapter]);
    await putCharacter(makeNarratorCharacter('book-detail-empty'));
    await openBook('book-detail-empty');

    // 第一轮：精标收到空 lines（主批重试 1 次 + 补试 1 次 = 3 次），保留原 styleTag 并标未完成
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
    expect(emptyCalls).toBe(3);
    const afterEmpty = (await listChapters('book-detail-empty'))[0];
    expect(afterEmpty.aiAnnotated).toBe(false);
    expect(afterEmpty.aiAnnotationStatus).toBe('partial');
    expect(afterEmpty.aiOmittedDetailed).toBe(2);
    expect(afterEmpty.lines[0].styleTag).toBe('(旧旁白0)');
    expect(afterEmpty.lines[1].styleTag).toBe('(旧旁白1)');

    // 第二轮：只返回第 1 句旁白（漏第 2 句），仍不得标 complete，且第 2 句保留旧 styleTag
    let partialCalls = 0;
    await startAnnotateBook({
      bookId: 'book-detail-empty',
      bookTitle: '纯旁白测试',
      detailedDirecting: true,
      deps: {
        transport: async () => {
          partialCalls += 1;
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
                      lines: [{ i: 0, speaker: '旁白', tag: '(轻缓)' }],
                    }),
                  },
                },
              ],
            }),
          };
        },
      },
    });
    expect(partialCalls).toBe(2);
    const afterPartial = (await listChapters('book-detail-empty'))[0];
    expect(afterPartial.aiAnnotated).toBe(false);
    expect(afterPartial.aiAnnotationStatus).toBe('partial');
    expect(afterPartial.aiOmittedDetailed).toBe(1);
    expect(afterPartial.lines[0].styleTag).toBe('(轻缓)');
    expect(afterPartial.lines[1].styleTag).toBe('(旧旁白1)');

    // 第三轮点续跑：绝不跳过这章，两句都返回（第 2 句可无情绪标签）后标 complete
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
                        { i: 1, speaker: '旁白' },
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
    expect(afterResume.aiOmittedDetailed).toBe(0);
    expect(afterResume.lines[0].styleTag).toBe('(轻缓)');
  });

  it('P2：精标重跑暂停 → 切书重跑 B 书 → 模拟重启（含 localStorage 失效）→ A 书断点与精标模式完整保留且只跑剩余章', async () => {
    const bookA = { ...makeBook('book-reparse-a', 'A书精标重跑', 3), aiParsedChapters: 3 };
    const chaptersA = [0, 1, 2].map((idx) =>
      makeChapter('book-reparse-a', idx, {
        aiAnnotated: true,
        aiAnnotationStatus: 'complete',
        lines: [
          { id: `book-reparse-a:${idx}:0`, index: 0, text: `A第${idx + 1}章旁白。`, isDialogue: false, speakerId: 'narrator' },
          { id: `book-reparse-a:${idx}:1`, index: 1, text: `「A第${idx + 1}章对白！」`, isDialogue: true, speakerId: 'old-speaker' },
        ],
      }),
    );
    const bookB = { ...makeBook('book-reparse-b', 'B书普通重跑', 1), aiParsedChapters: 1 };
    const chaptersB = [
      makeChapter('book-reparse-b', 0, {
        aiAnnotated: true,
        aiAnnotationStatus: 'complete',
        lines: [
          { id: 'book-reparse-b:0:0', index: 0, text: 'B第1章旁白。', isDialogue: false, speakerId: 'narrator' },
          { id: 'book-reparse-b:0:1', index: 1, text: '「B第1章对白！」', isDialogue: true, speakerId: 'old-b' },
        ],
      }),
    ];
    await saveBookWithChapters(bookA, chaptersA);
    await putCharacter(makeNarratorCharacter('book-reparse-a'));
    await saveBookWithChapters(bookB, chaptersB);
    await putCharacter(makeNarratorCharacter('book-reparse-b'));
    await openBook('book-reparse-a');

    // 模拟 localStorage 写入全程抛配额异常：断点与章节同事务落 IndexedDB，绝不受 localStorage 故障影响
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        },
        removeItem: () => {},
      },
    });

    try {
      const sentLog: Array<{ url: string; snippet: string; isDetailedPrompt: boolean }> = [];
      let releaseFirstA: (res: HttpResponse) => void = () => {};
      const transport = (req: HttpRequest): Promise<HttpResponse> => {
        const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
        const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        const match = user.match(/[AB]第\d章对白/);
        const isDetailedPrompt =
          user.includes('可为关键情绪句补充 tag') && !user.includes('普通旁白不要填 tag/hint');
        sentLog.push({ url: req.url, snippet: match?.[0] ?? '', isDetailedPrompt });
        if (sentLog.length === 1) {
          return new Promise((resolve) => {
            releaseFirstA = resolve;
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
                    lines: [
                      { i: 0, speaker: '旁白', tag: '(平静)' },
                      { i: 1, speaker: '新模型角色' },
                    ],
                  }),
                },
              },
            ],
          }),
        });
      };

      // 1) A 书开启「精标模式」重跑全书；第 1 章请求期间切换模型 B 触发暂停
      setAiDetailedDirecting(true);
      const runA1 = startAnnotateBook({
        bookId: 'book-reparse-a',
        bookTitle: 'A书精标重跑',
        detailedDirecting: true,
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
      releaseFirstA({
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  characters: [{ name: '旧模型角色', gender: 'male' }],
                  lines: [
                    { i: 0, speaker: '旁白', tag: '(轻缓)' },
                    { i: 1, speaker: '旧模型角色' },
                  ],
                }),
              },
            },
          ],
        }),
      });
      await runA1;

      expect(aiAnnotationProgress.get()).toMatchObject({
        status: 'paused',
        isReparse: true,
        detailedDirecting: true,
        completedChapters: 1,
        remainingChapterIds: ['book-reparse-a:1', 'book-reparse-a:2'],
      });
      // 第 1 章与推进后的断点已同事务落盘 IndexedDB，且第 2/3 章原标注完整保留供播放
      const midA = await listChapters('book-reparse-a');
      expect(midA[0].lines[0].styleTag).toBe('(轻缓)');
      expect(midA[1].lines[1].speakerId).toBe('old-speaker');
      expect(midA[2].lines[1].speakerId).toBe('old-speaker');

      // 2) 切到 B 书做一次普通重跑并跑完：绝不能清掉或覆盖 A 书的断点！
      await openBook('book-reparse-b');
      await startAnnotateBook({
        bookId: 'book-reparse-b',
        bookTitle: 'B书普通重跑',
        detailedDirecting: false,
        forceReparseAll: true,
        deps: { transport },
      });
      expect(await getBookPendingReparse('book-reparse-b')).toBeNull();
      expect(await getBookPendingReparse('book-reparse-a')).toMatchObject({
        remainingChapterIds: ['book-reparse-a:1', 'book-reparse-a:2'],
        detailedDirecting: true,
      });

      // 3) 模拟应用重启：清空内存态（复选框默认回到 false），重新打开 A 书并点击「继续本轮重跑」
      resetAiAnnotationForTest();
      expect(aiDetailedDirectingStore.get()).toBe(false);
      await openBook('book-reparse-a');
      expect(appStore.get().activeBook?.pendingReparse).toMatchObject({
        remainingChapterIds: ['book-reparse-a:1', 'book-reparse-a:2'],
        detailedDirecting: true,
      });

      await resumeBookReparse({
        bookId: 'book-reparse-a',
        bookTitle: 'A书精标重跑',
        deps: { transport },
      });

      // 验证：① 只请求了 A 的第 2、3 章（绝不重复请求已提交的第 1 章）；② 续跑真正沿用了精标模式 Prompt 并同步回显复选框
      expect(aiDetailedDirectingStore.get()).toBe(true);
      expect(sentLog).toEqual([
        { url: 'https://api.example.test/v1/chat/completions', snippet: 'A第1章对白', isDetailedPrompt: true },
        { url: 'https://api.provider-b.test/v1/chat/completions', snippet: 'B第1章对白', isDetailedPrompt: false },
        { url: 'https://api.provider-b.test/v1/chat/completions', snippet: 'A第2章对白', isDetailedPrompt: true },
        { url: 'https://api.provider-b.test/v1/chat/completions', snippet: 'A第3章对白', isDetailedPrompt: true },
      ]);
      expect(await getBookPendingReparse('book-reparse-a')).toBeNull();
      expect(appStore.get().activeBook?.pendingReparse).toBeUndefined();
      expect(aiAnnotationProgress.get()?.status).toBe('done');
    } finally {
      if (prevStorage) {
        Object.defineProperty(globalThis, 'localStorage', prevStorage);
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage');
      }
    }
  });

  it('P2：播放进度/配音模式与重跑标注提交并发写入互不覆盖，重启后只请求剩余章节', async () => {
    const book = makeBook('book-concurrent', '并发进度重跑测试', 2);
    const chapters = [0, 1].map((idx) =>
      makeChapter('book-concurrent', idx, {
        lines: [
          { id: `book-concurrent:${idx}:0`, index: 0, text: `第${idx + 1}章旁白。`, isDialogue: false, speakerId: 'narrator' },
          { id: `book-concurrent:${idx}:1`, index: 1, text: `「第${idx + 1}章对白！」`, isDialogue: true, speakerId: 'narrator' },
        ],
      }),
    );
    await saveBookWithChapters(book, chapters);
    await putCharacter(makeNarratorCharacter('book-concurrent'));
    await openBook('book-concurrent');

    const initialPending = {
      remainingChapterIds: ['book-concurrent:0', 'book-concurrent:1'],
      totalChapters: 2,
      completedChapters: 0,
      detailedDirecting: true,
      updatedAt: Date.now(),
    };
    await setBookPendingReparse('book-concurrent', initialPending);

    // 并发执行：播放进度更新 + 配音模式切换 + 第 1 章完整标注与断点推进
    await Promise.all([
      updateReadingProgress('book-concurrent', 0, 1),
      setCastMode('single'),
      applyAnnotation(
        'book-concurrent',
        'book-concurrent:0',
        {
          characters: [{ name: '阿棠', gender: 'female' }],
          lines: [
            { i: 0, speaker: '旁白', tag: '(轻缓)' },
            { i: 1, speaker: '阿棠' },
          ],
          incompleteDetailed: false,
          partial: false,
        },
        { currentPending: initialPending, chapterId: 'book-concurrent:0' },
      ),
    ]);

    // 四个字段全部各自保留，绝不出现进度/配音覆盖断点或已解析章数退回 0
    const saved = await getBook('book-concurrent');
    expect(saved?.lastChapterIndex).toBe(0);
    expect(saved?.lastLineIndex).toBe(1);
    expect(saved?.castMode).toBe('single');
    expect(saved?.aiParsedChapters).toBe(1);
    expect(saved?.pendingReparse?.remainingChapterIds).toEqual(['book-concurrent:1']);

    // 模拟重启后点击续跑：只请求第 2 章，绝不重复请求第 1 章
    resetAiAnnotationForTest();
    await openBook('book-concurrent');
    const requestedChapters: string[] = [];
    await resumeBookReparse({
      bookId: 'book-concurrent',
      bookTitle: '并发进度重跑测试',
      deps: {
        transport: async (req: HttpRequest): Promise<HttpResponse> => {
          const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
          const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
          const match = user.match(/第\d章对白/);
          requestedChapters.push(match?.[0] ?? '');
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      characters: [{ name: '阿棠', gender: 'female' }],
                      lines: [
                        { i: 0, speaker: '旁白', tag: '(平稳)' },
                        { i: 1, speaker: '阿棠' },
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
    expect(requestedChapters).toEqual(['第2章对白']);
    expect(await getBookPendingReparse('book-concurrent')).toBeNull();
  });

  it('P2：精标重跑遇到部分解析章节保留在待办队列中；播放页「重试精标」真实走精标模式不误标 complete', async () => {
    const book = { ...makeBook('book-retry-detail', '精标重试测试', 2), aiParsedChapters: 2 };
    const chapters = [0, 1].map((idx) => ({
      id: `book-retry-detail:${idx}`,
      bookId: 'book-retry-detail',
      index: idx,
      title: `第${idx + 1}章`,
      charCount: 16,
      aiAnnotated: true,
      aiAnnotationStatus: 'complete' as const,
      lines: [
        {
          id: `book-retry-detail:${idx}:0`,
          index: 0,
          text: `第${idx + 1}章旁白零。`,
          isDialogue: false,
          speakerId: 'narrator',
          styleTag: '(旧0)',
        },
        {
          id: `book-retry-detail:${idx}:1`,
          index: 1,
          text: `第${idx + 1}章旁白一。`,
          isDialogue: false,
          speakerId: 'narrator',
          styleTag: '(旧1)',
        },
      ],
    }));
    await saveBookWithChapters(book, chapters);
    await putCharacter(makeNarratorCharacter('book-retry-detail'));
    await openBook('book-retry-detail');

    // 1) 精标重跑全书：第 1 章只返回第 0 句（漏第 1 句 → partial），第 2 章两句齐全（complete）
    await startAnnotateBook({
      bookId: 'book-retry-detail',
      bookTitle: '精标重试测试',
      detailedDirecting: true,
      forceReparseAll: true,
      deps: {
        transport: async (req: HttpRequest): Promise<HttpResponse> => {
          const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
          const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
          const isCh1 = user.includes('第1章旁白');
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
                      lines: isCh1
                        ? [{ i: 0, speaker: '旁白', tag: '(新第1章0)' }]
                        : [
                            { i: 0, speaker: '旁白', tag: '(新第2章0)' },
                            { i: 1, speaker: '旁白', tag: '(新第2章1)' },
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

    // 验证：第 1 章部分结果已落盘供播放（第 0 句更新、第 1 句保留旧 tag），
    // 第 2 章已从重跑队列移出，但第 1 章仍保留在 pendingReparse 中且保持精标模式！
    const midChapters = await listChapters('book-retry-detail');
    expect(midChapters[0].aiAnnotated).toBe(false);
    expect(midChapters[0].aiAnnotationStatus).toBe('partial');
    expect(midChapters[0].aiOmittedDetailed).toBe(1);
    expect(midChapters[0].lines[0].styleTag).toBe('(新第1章0)');
    expect(midChapters[0].lines[1].styleTag).toBe('(旧1)');
    expect(midChapters[1].aiAnnotated).toBe(true);
    expect(await getBookPendingReparse('book-retry-detail')).toMatchObject({
      remainingChapterIds: ['book-retry-detail:0'],
      detailedDirecting: true,
    });

    // 2) 模拟重启后从播放页点击「重试精标」：即便收到的仍是空标注，也必须走精标模式且不得误标 complete
    resetAiAnnotationForTest();
    await openBook('book-retry-detail');
    const ch1AfterRestart = (await listChapters('book-retry-detail'))[0];
    expect(shouldRetryChapterDetailed(ch1AfterRestart, null)).toBe(true);

    const retryPrompts: boolean[] = [];
    await startAnnotateChapter({
      bookId: 'book-retry-detail',
      bookTitle: '精标重试测试',
      chapterIndex: 0,
      detailedDirecting: shouldRetryChapterDetailed(ch1AfterRestart, null),
      deps: {
        transport: async (req: HttpRequest): Promise<HttpResponse> => {
          const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
          const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
          retryPrompts.push(
            user.includes('可为关键情绪句补充 tag') || user.includes('以下精标台词/旁白行'),
          );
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
    expect(retryPrompts.length).toBeGreaterThanOrEqual(2);
    expect(retryPrompts.every(Boolean)).toBe(true);
    const ch1StillPartial = (await listChapters('book-retry-detail'))[0];
    expect(ch1StillPartial.aiAnnotated).toBe(false);
    expect(ch1StillPartial.aiAnnotationStatus).toBe('partial');
    expect(ch1StillPartial.aiOmittedDetailed).toBe(2);
    // 未完成时第 1 章仍保留在重跑待办中
    expect(await getBookPendingReparse('book-retry-detail')).toMatchObject({
      remainingChapterIds: ['book-retry-detail:0'],
      detailedDirecting: true,
    });

    // 3) 再次点「重试精标」并成功返回两句：章节转 complete 且同步清掉重跑待办
    await startAnnotateChapter({
      bookId: 'book-retry-detail',
      bookTitle: '精标重试测试',
      chapterIndex: 0,
      detailedDirecting: shouldRetryChapterDetailed(ch1StillPartial, null),
      deps: {
        transport: async (): Promise<HttpResponse> => ({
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
                      { i: 0, speaker: '旁白', tag: '(最终0)' },
                      { i: 1, speaker: '旁白', tag: '(最终1)' },
                    ],
                  }),
                },
              },
            ],
          }),
        }),
      },
    });
    const ch1Done = (await listChapters('book-retry-detail'))[0];
    expect(ch1Done.aiAnnotated).toBe(true);
    expect(ch1Done.aiAnnotationStatus).toBe('complete');
    expect(ch1Done.aiOmittedDetailed).toBe(0);
    expect(await getBookPendingReparse('book-retry-detail')).toBeNull();
  });

  it('P2：首次全书精标漏旁白 → 重启（精标开关归默认关闭）→ 从全书续跑入口继续，空回包仍保持 partial', async () => {
    const narratorChapter: Chapter = {
      id: 'book-first-detailed:0',
      bookId: 'book-first-detailed',
      index: 0,
      title: '纯旁白第一章',
      charCount: 16,
      lines: [
        {
          id: 'book-first-detailed:0:0',
          index: 0,
          text: '长街暮色四合。',
          isDialogue: false,
          speakerId: 'narrator',
          styleTag: '(旧0)',
        },
        {
          id: 'book-first-detailed:0:1',
          index: 1,
          text: '灯影摇曳不定。',
          isDialogue: false,
          speakerId: 'narrator',
          styleTag: '(旧1)',
        },
      ],
    };
    await saveBookWithChapters(makeBook('book-first-detailed', '首次精标续跑测试', 1), [narratorChapter]);
    await putCharacter(makeNarratorCharacter('book-first-detailed'));
    await openBook('book-first-detailed');

    // 1) 首次全书精标产生部分解析：同时落盘 kind: 'parse' 精标断点
    await startAnnotateBook({
      bookId: 'book-first-detailed',
      bookTitle: '首次精标续跑测试',
      detailedDirecting: true,
      deps: {
        transport: async (): Promise<HttpResponse> => ({
          status: 200,
          headers: {},
          text: JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    characters: [],
                    lines: [{ i: 0, speaker: '旁白', tag: '(轻缓)' }],
                  }),
                },
              },
            ],
          }),
        }),
      },
    });
    expect(await getBookPendingReparse('book-first-detailed')).toMatchObject({
      kind: 'parse',
      remainingChapterIds: ['book-first-detailed:0'],
      detailedDirecting: true,
    });
    const afterFirst = (await listChapters('book-first-detailed'))[0];
    expect(afterFirst.aiAnnotated).toBe(false);
    expect(afterFirst.aiAnnotationStatus).toBe('partial');
    expect(afterFirst.aiOmittedDetailed).toBe(1);

    // 2) 即使断点被放弃（或旧版数据没有断点），重启后精标开关归默认 false，走无断点的全书续跑入口收到 {"lines":[]}
    await discardPendingBookReparse('book-first-detailed');
    expect(await getBookPendingReparse('book-first-detailed')).toBeNull();
    resetAiAnnotationForTest();
    expect(aiDetailedDirectingStore.get()).toBe(false);
    await openBook('book-first-detailed');

    const sentDetailedFlags: boolean[] = [];
    await startAnnotateBook({
      bookId: 'book-first-detailed',
      bookTitle: '首次精标续跑测试',
      detailedDirecting: false,
      deps: {
        transport: async (req: HttpRequest): Promise<HttpResponse> => {
          const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
          const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
          sentDetailedFlags.push(
            user.includes('可为关键情绪句补充 tag') || user.includes('以下精标台词/旁白行'),
          );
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

    // 必须自动复用精标模式发请求，空回包后仍保持 partial（绝不被普通模式误标 complete）
    expect(sentDetailedFlags.length).toBeGreaterThanOrEqual(2);
    expect(sentDetailedFlags.every(Boolean)).toBe(true);
    const afterResume = (await listChapters('book-first-detailed'))[0];
    expect(afterResume.aiAnnotated).toBe(false);
    expect(afterResume.aiAnnotationStatus).toBe('partial');
    expect(afterResume.aiOmittedDetailed).toBe(2);
  });

  it('部分已解析书籍开启精标增量解析，边切章播放边解析后中断重启：仍保留精标断点且续跑只跑剩余章', async () => {
    const book = { ...makeBook('book-partial-inc', '反转人生回归测试', 3), aiParsedChapters: 1 };
    const chapters = [
      makeChapter('book-partial-inc', 0, {
        aiAnnotated: true,
        aiAnnotationStatus: 'complete',
        lines: [
          { id: 'book-partial-inc:0:0', index: 0, text: '第1章旁白。', isDialogue: false, speakerId: 'narrator' },
          { id: 'book-partial-inc:0:1', index: 1, text: '「第1章对白！」', isDialogue: true, speakerId: 'narrator' },
        ],
      }),
      makeChapter('book-partial-inc', 1, {
        lines: [
          { id: 'book-partial-inc:1:0', index: 0, text: '第2章旁白。', isDialogue: false, speakerId: 'narrator' },
          { id: 'book-partial-inc:1:1', index: 1, text: '「第2章对白！」', isDialogue: true, speakerId: 'narrator' },
        ],
      }),
      makeChapter('book-partial-inc', 2, {
        lines: [
          { id: 'book-partial-inc:2:0', index: 0, text: '第3章旁白。', isDialogue: false, speakerId: 'narrator' },
          { id: 'book-partial-inc:2:1', index: 1, text: '「第3章对白！」', isDialogue: true, speakerId: 'narrator' },
        ],
      }),
    ];
    await saveBookWithChapters(book, chapters);
    await putCharacter(makeNarratorCharacter('book-partial-inc'));
    await openBook('book-partial-inc');

    const sentChapters: Array<{ snippet: string; isDetailed: boolean }> = [];
    let callCount = 0;
    const transport = async (req: HttpRequest): Promise<HttpResponse> => {
      callCount += 1;
      const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
      const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const match = user.match(/第\d章对白/);
      const isDetailed =
        user.includes('可为关键情绪句补充 tag') && !user.includes('普通旁白不要填 tag/hint');
      sentChapters.push({ snippet: match?.[0] ?? '', isDetailed });

      // 第 2 章请求期间模拟用户切章播放（selectChapter + updateReadingProgress），随后第 3 章开始前取消（模拟强退中断）
      if (callCount === 1) {
        await selectChapter(0);
        await updateReadingProgress('book-partial-inc', 0, 1);
      } else if (callCount === 2) {
        cancelAiAnnotation('book-partial-inc');
        throw new DOMException('aborted', 'AbortError');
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
                  characters: [{ name: '沐想想', gender: 'female' }],
                  lines: [
                    { i: 0, speaker: '旁白', tag: '(轻缓)' },
                    { i: 1, speaker: '沐想想' },
                  ],
                }),
              },
            },
          ],
        }),
      };
    };

    // 1) 在未全解析书籍上勾「精标模式」点「继续解析剩余 2 章」（forceReparseAll: false）
    setAiDetailedDirecting(true);
    await startAnnotateBook({
      bookId: 'book-partial-inc',
      bookTitle: '反转人生回归测试',
      detailedDirecting: true,
      forceReparseAll: false,
      deps: { transport },
    });

    // 验证：第 2 章落盘且 selectChapter 未覆写 pendingReparse；中断后断点完整留存第 3 章且锁定精标模式
    expect(appStore.get().activeBook?.pendingReparse).toMatchObject({
      kind: 'parse',
      remainingChapterIds: ['book-partial-inc:2'],
      detailedDirecting: true,
    });
    expect(await getBookPendingReparse('book-partial-inc')).toMatchObject({
      kind: 'parse',
      remainingChapterIds: ['book-partial-inc:2'],
      detailedDirecting: true,
    });

    // 2) 模拟退出重进（内存精标开关归 false）：重开本书后断点仍在，点继续只按精标模式跑第 3 章
    resetAiAnnotationForTest();
    expect(aiDetailedDirectingStore.get()).toBe(false);
    await openBook('book-partial-inc');
    expect(appStore.get().activeBook?.pendingReparse).toMatchObject({
      kind: 'parse',
      remainingChapterIds: ['book-partial-inc:2'],
      detailedDirecting: true,
    });

    const resumeSent: Array<{ snippet: string; isDetailed: boolean }> = [];
    await resumeBookReparse({
      bookId: 'book-partial-inc',
      bookTitle: '反转人生回归测试',
      deps: {
        transport: async (req: HttpRequest): Promise<HttpResponse> => {
          const body = JSON.parse(req.body ?? '{}') as { messages: Array<{ role: string; content: string }> };
          const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
          const match = user.match(/第\d章对白/);
          const isDetailed =
            user.includes('可为关键情绪句补充 tag') && !user.includes('普通旁白不要填 tag/hint');
          resumeSent.push({ snippet: match?.[0] ?? '', isDetailed });
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      characters: [{ name: '乔南', gender: 'male' }],
                      lines: [
                        { i: 0, speaker: '旁白', tag: '(平稳)' },
                        { i: 1, speaker: '乔南' },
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

    expect(aiDetailedDirectingStore.get()).toBe(true);
    expect(sentChapters.map((s) => s.snippet)).toEqual(['第2章对白', '第3章对白']);
    expect(resumeSent).toEqual([{ snippet: '第3章对白', isDetailed: true }]);
    expect(await getBookPendingReparse('book-partial-inc')).toBeNull();
    expect(appStore.get().activeBook?.pendingReparse).toBeUndefined();
    expect((await getBook('book-partial-inc'))?.aiParsedChapters).toBe(3);
  });

  it('增量全书精标在第 1 章尚未完成就被强退重启，断点与精标模式依然落盘保留', async () => {
    await saveBookWithChapters(makeBook('book-zero-kill', '首章中断测试', 2), [
      makeChapter('book-zero-kill', 0),
      makeChapter('book-zero-kill', 1),
    ]);
    await putCharacter(makeNarratorCharacter('book-zero-kill'));
    await openBook('book-zero-kill');

    const abortTransport = (req: HttpRequest): Promise<HttpResponse> =>
      new Promise((_, reject) => {
        req.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        });
      });

    const task = startAnnotateBook({
      bookId: 'book-zero-kill',
      bookTitle: '首章中断测试',
      detailedDirecting: true,
      deps: { transport: abortTransport },
    });
    await new Promise((r) => setTimeout(r, 15));
    cancelAiAnnotation('book-zero-kill');
    await task;

    resetAiAnnotationForTest();
    await openBook('book-zero-kill');
    expect(appStore.get().activeBook?.pendingReparse).toMatchObject({
      kind: 'parse',
      remainingChapterIds: ['book-zero-kill:0', 'book-zero-kill:1'],
      detailedDirecting: true,
    });
  });
});
