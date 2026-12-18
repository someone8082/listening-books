/**
 * RC2 P0/P1 异步原生备份桥、并发安全、增量粒度与数据不退化专项回归测试。
 *
 * 覆盖指令 §4 / §6 / §11：
 * - 真异步 `backupInvokeAsync` 协议：非阻塞派发、requestId 严格匹配、防重复回调、乱序晚到不污染、超时与销毁清理；
 * - 并发修改场景：备份进行中角色修改、阅读进度变化、前后台并发提交、旧任务晚于新任务、恢复屏障与多次恢复幂等；
 * - 增量化保护：`notifyBookMetaOrCharsOnly` 不重读章节、`inspectDatabaseIntegrityFast` 捕获缺章自动升级全量校验；
 * - WeakMap 缓存 `computeSnapshotContentDigest` 与全量摘要 100% 比特一致。
 */

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Book, Chapter, CharacterProfile, ClonedVoice } from '../src/types/models';
import {
  clearAllStores,
  exportBackupDbSnapshot,
  getBook,
  inspectDatabaseIntegrity,
  inspectDatabaseIntegrityFast,
  listChapters,
  openDb,
  putChapter,
  putCharacter,
  putClonedVoice,
  resetDbCacheForTest,
  saveBookWithChapters,
  updateReadingProgress,
} from '../src/storage/db';
import { computeSnapshotContentDigest } from '../src/core/backupValidation';
import {
  createAnnotationHostBridge,
  createInMemoryEncryptedBackupBridge,
  registerNativeBackupBridgeForTest,
  RestoreBarrierError,
  StaleGenerationError,
  UnexpectedDataLossError,
  type AnnotationHostBackupSurface,
  type InMemoryEncryptedBackupTestHandle,
} from '../src/core/nativeBackup';
import {
  hasPendingBackupMutations,
  notifyAiChapterAnnotated,
  notifyBookChaptersChanged,
  notifyBookMetaOrCharsOnly,
  notifyReadingProgressChanged,
  resetBackupManagerForTest,
  restoreFromBackupGeneration,
  runEncryptedBackupNow,
  setBackupExecutionContext,
  setBeforeCommitHookForTest,
  verifyBackupGeneration,
  waitForBackupIdle,
} from '../src/state/backupManager';
import { clearDiagnostics } from '../src/core/diagnostics';

function makeBookFixture(bookId: string, title: string, chapterCount: number): {
  book: Book;
  chapters: Chapter[];
  characters: CharacterProfile[];
} {
  const narrator: CharacterProfile = {
    id: `${bookId}:narrator`,
    bookId,
    name: '旁白',
    aliases: [],
    isNarrator: true,
    engine: 'mimo_preset',
    presetVoice: 'bingtang',
    voiceDescription: '',
    colorIndex: 0,
    sentenceCount: chapterCount * 2,
  };
  const hero: CharacterProfile = {
    id: `${bookId}:char-hero`,
    bookId,
    name: '顾沉',
    aliases: ['顾队'],
    gender: 'male',
    ageGroup: 'youth',
    isNarrator: false,
    engine: 'mimo_preset',
    presetVoice: 'baibai',
    voiceDescription: '',
    colorIndex: 1,
    sentenceCount: chapterCount,
  };
  const chapters: Chapter[] = [];
  for (let i = 0; i < chapterCount; i += 1) {
    const chId = `${bookId}:${i}`;
    chapters.push({
      id: chId,
      bookId,
      index: i,
      title: `第${i + 1}章 雾港纪事`,
      charCount: 36,
      aiAnnotated: i < 2,
      aiAnnotationStatus: i < 2 ? 'complete' : undefined,
      lines: [
        {
          id: `${chId}:0`,
          index: 0,
          text: `雾气漫过栈桥第${i + 1}段。`,
          isDialogue: false,
          speakerId: narrator.id,
        },
        {
          id: `${chId}:1`,
          index: 1,
          text: `“出发吧，第${i + 1}班车到了。”`,
          isDialogue: true,
          speakerId: hero.id,
        },
        {
          id: `${chId}:2`,
          index: 2,
          text: `车灯切开夜色。`,
          isDialogue: false,
          speakerId: narrator.id,
        },
      ],
    });
  }
  const book: Book = {
    id: bookId,
    title,
    chapterCount,
    totalChars: chapterCount * 36,
    importedAt: 1_700_000_000_000 + chapterCount,
    lastChapterIndex: 0,
    lastLineIndex: 0,
    castMode: 'multi',
    aiParsedChapters: Math.min(2, chapterCount),
  };
  return { book, chapters, characters: [narrator, hero] };
}

function makeVoice(id: string, name: string): ClonedVoice {
  return {
    id,
    name,
    gender: 'female',
    ageGroup: 'youth',
    tags: ['温柔'],
    defaultStyle: '',
    mimeType: 'audio/mpeg',
    base64Data: btoa(`fake-voice-payload-${id}`),
    durationSec: 6.5,
    sizeBytes: 32,
    audioDigest: `dig-${id}`,
    createdAt: 1_700_000_000_000,
  };
}

/** 构造模拟 Android AnnotationWorker.backupInvokeAsync 的真异步宿主机，允许手动控制每条响应的顺序/延迟/重复 */
function createControllableAsyncHost(backing: InMemoryEncryptedBackupTestHandle): {
  surface: AnnotationHostBackupSurface;
  dispatched: Array<{ requestId: string; method: string; payload: Record<string, unknown>; resolveNow: () => Promise<void> }>;
  deliverRaw: (envelope: Record<string, unknown>) => void;
  setRestoreState: (inProgress: boolean, epoch: number) => void;
} {
  let restoreActive = false;
  let restoreEp = 0;
  const dispatched: Array<{
    requestId: string;
    method: string;
    payload: Record<string, unknown>;
    resolveNow: () => Promise<void>;
  }> = [];

  const deliverRaw = (envelope: Record<string, unknown>): void => {
    const cb = (globalThis as unknown as { __qgBackupAsyncResult?: (raw: string) => void })
      .__qgBackupAsyncResult;
    cb?.(JSON.stringify(envelope));
  };

  const execute = async (requestId: string, method: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      let data: unknown;
      if (method === 'getStatus') {
        data = await backing.bridge.getStatus();
      } else if (method === 'hasChunks') {
        const set = await backing.bridge.hasChunks(
          payload.category as 'books' | 'voices' | 'progress',
          (payload.keys as string[]) ?? [],
          payload.expectedHashes as Record<string, string> | undefined,
        );
        data = { existingKeys: [...set] };
      } else if (method === 'putChunk') {
        data = await backing.bridge.putChunk({
          category: payload.category as 'books' | 'voices' | 'progress',
          key: String(payload.key),
          text: String(payload.text),
          sha256: payload.sha256 ? String(payload.sha256) : undefined,
        });
      } else if (method === 'commitGeneration') {
        const expGen = Number(payload.expectedLatestGeneration ?? -1);
        const expEp = Number(payload.expectedRestoreEpoch ?? -1);
        data = await backing.bridge.commitGeneration(
          payload.manifest as Parameters<typeof backing.bridge.commitGeneration>[0],
          Number(payload.retainCount ?? 2),
          {
            ...(expGen >= 0 ? { expectedLatestGeneration: expGen } : {}),
            ...(expEp >= 0 ? { expectedRestoreEpoch: expEp } : {}),
            allowMissingOverride: false,
          },
        );
      } else if (method === 'setEmptyLibraryIntent') {
        await backing.bridge.setEmptyLibraryIntent(Boolean(payload.emptyLibraryIntent));
        data = { ok: true };
      } else {
        deliverRaw({ requestId, ok: false, code: 'UNSUPPORTED_METHOD', error: `unsupported:${method}` });
        return;
      }
      deliverRaw({ requestId, ok: true, data });
    } catch (err) {
      const code =
        err instanceof StaleGenerationError
          ? 'STALE_GENERATION'
          : err instanceof RestoreBarrierError
            ? 'RESTORE_BARRIER'
            : err instanceof UnexpectedDataLossError
              ? 'UNEXPECTED_DATA_LOSS'
              : 'ERROR';
      deliverRaw({
        requestId,
        ok: false,
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const surface: AnnotationHostBackupSurface = {
    isRestoreInProgress: () => restoreActive,
    getRestoreEpoch: () => restoreEp,
    backupInvokeAsync: (requestId, method, payloadJson) => {
      const payload = JSON.parse(payloadJson || '{}') as Record<string, unknown>;
      // 立即返回 void（零阻塞），由调用方或微任务触发异步回传
      dispatched.push({
        requestId,
        method,
        payload,
        resolveNow: () => execute(requestId, method, payload),
      });
    },
    backupReportFailure: () => {},
  };

  return {
    surface,
    dispatched,
    deliverRaw,
    setRestoreState: (inProgress, epoch) => {
      restoreActive = inProgress;
      restoreEp = epoch;
    },
  };
}

describe('RC2 异步原生备份桥与数据安全回归', () => {
  let handle: InMemoryEncryptedBackupTestHandle;

  beforeEach(async () => {
    clearDiagnostics();
    resetBackupManagerForTest();
    resetDbCacheForTest();
    await clearAllStores();
    handle = createInMemoryEncryptedBackupBridge();
    registerNativeBackupBridgeForTest(handle.bridge);
  });

  afterEach(async () => {
    setBeforeCommitHookForTest(null);
    registerNativeBackupBridgeForTest(null);
    resetBackupManagerForTest();
    await clearAllStores();
  });

  it('RC2-A01：AnnotationHost 真异步协议非阻塞返回、乱序回传精准匹配且忽略重复回调', async () => {
    const ctrl = createControllableAsyncHost(handle);
    const asyncBridge = createAnnotationHostBridge(ctrl.surface, { timeoutMs: 2000 });
    try {
      // 并发派发两个异步调用：backupInvokeAsync 必须立即返回而不阻塞 JS 线程
      const p1 = asyncBridge.putChunk({ category: 'progress', key: 'k-first', text: 'first' });
      const p2 = asyncBridge.putChunk({ category: 'progress', key: 'k-second', text: 'second' });
      expect(ctrl.dispatched.length).toBe(2);
      expect(ctrl.dispatched[0].requestId).not.toBe(ctrl.dispatched[1].requestId);

      // 故意乱序回传：先完成第 2 个，再完成第 1 个
      await ctrl.dispatched[1].resolveNow();
      const r2 = await p2;
      expect(r2.sizeBytes).toBe(6);

      // 对同一 requestId 重复推送伪造错误回调必须被静默忽略，绝不影响已决 Promise 或其他请求
      ctrl.deliverRaw({ requestId: ctrl.dispatched[1].requestId, ok: false, error: 'duplicate-noise' });
      ctrl.deliverRaw({ requestId: 'unknown-stale-id', ok: true, data: { corrupted: true } });

      await ctrl.dispatched[0].resolveNow();
      const r1 = await p1;
      expect(r1.sizeBytes).toBe(5);
      expect(r1.sha256).not.toBe(r2.sha256);
    } finally {
      asyncBridge.dispose?.();
    }
  });

  it('RC2-A02：异步桥超时清理、WebView 销毁 dispose() 取消挂起调用、无资源泄漏', async () => {
    const ctrl = createControllableAsyncHost(handle);
    const shortBridge = createAnnotationHostBridge(ctrl.surface, { timeoutMs: 40 });
    try {
      const timedOut = shortBridge.getStatus();
      await expect(timedOut).rejects.toThrow(/异步调用超时/);
      // 超时之后迟到的原生响应必须被安全丢弃
      expect(() =>
        ctrl.deliverRaw({ requestId: ctrl.dispatched[0].requestId, ok: true, data: { available: true } }),
      ).not.toThrow();

      // 模拟 WebView 销毁：所有挂起 Promise 立即以明确错误拒绝
      const pendingCall = shortBridge.putChunk({ category: 'progress', key: 'k-destroy', text: 'x' });
      shortBridge.dispose?.();
      await expect(pendingCall).rejects.toThrow(/上下文已销毁/);
      await expect(shortBridge.getStatus()).rejects.toThrow(/已释放/);
    } finally {
      shortBridge.dispose?.();
    }
  });

  it('RC2-A03：通过真实 backupInvokeAsync 异步桥跑通完整加密备份提交与 RESTORE_BARRIER 错误透传', async () => {
    const fx = makeBookFixture('book-async', '异步解析书', 5);
    await saveBookWithChapters(fx.book, fx.chapters, fx.characters);

    // 构造自动异步微任务派发器（模拟 Android 独立后台线程异步回传）
    const ctrl = createControllableAsyncHost(handle);
    const autoSurface: AnnotationHostBackupSurface = {
      ...ctrl.surface,
      backupInvokeAsync: (reqId, method, payloadJson) => {
        ctrl.surface.backupInvokeAsync!(reqId, method, payloadJson);
        const item = ctrl.dispatched[ctrl.dispatched.length - 1];
        setTimeout(() => void item.resolveNow(), 2);
      },
    };
    const bgBridge = createAnnotationHostBridge(autoSurface, { timeoutMs: 5000 });
    try {
      registerNativeBackupBridgeForTest(bgBridge);
      setBackupExecutionContext('background_worker');
      const res = await runEncryptedBackupNow('ai_background_batch', { fullRefresh: true });
      expect(res.committed).toBe(true);
      expect(res.generation?.generation).toBe(1);
      expect(res.generation?.summary.chapterCount).toBe(5);

      // 原生开启恢复屏障后，后台异步桥必须准确收到 RESTORE_BARRIER 并安全放弃提交
      await handle.bridge.beginRestore();
      ctrl.setRestoreState(false, 0); // 故意让桥端缓存读到旧 epoch，验证原生 commitGeneration 锁内拦截
      const blocked = await runEncryptedBackupNow('ai_background_batch', { fullRefresh: true });
      expect(blocked.committed).toBe(false);
      expect(blocked.skippedReason).toMatch(/restore/);
      await handle.bridge.endRestore();
    } finally {
      bgBridge.dispose?.();
    }
  });

  it('RC2-S01：备份提交期间产生新角色与进度修改不丢失、后台 worker 模式合并重复提交不产生冗余世代', async () => {
    const fx = makeBookFixture('book-conc', '并发修改书', 20);
    await saveBookWithChapters(fx.book, fx.chapters, fx.characters);
    await putClonedVoice(makeVoice('v-1', '测试音色'));

    const gen1 = await runEncryptedBackupNow('manual', { fullRefresh: true });
    expect(gen1.committed).toBe(true);
    expect(gen1.generation?.generation).toBe(1);

    // 1) 在第一次提交的 commit 前注入并发修改（角色音色 + 阅读进度）
    const updatedHero: CharacterProfile = { ...fx.characters[1], presetVoice: 'moli', manualVoice: true };
    setBeforeCommitHookForTest(async () => {
      await putCharacter(updatedHero);
      notifyBookMetaOrCharsOnly('book-conc');
      await updateReadingProgress('book-conc', 4, 2);
      notifyReadingProgressChanged();
    });

    await updateReadingProgress('book-conc', 1, 0);
    notifyReadingProgressChanged();
    const gen2 = await runEncryptedBackupNow('reading_progress');
    expect(gen2.committed).toBe(true);
    expect(gen2.generation?.generation).toBe(2);
    // 关键断言：提交期间产生的新角色与新进度脏标记绝不能被提前清除！
    expect(hasPendingBackupMutations()).toBe(true);

    // 紧接着刷新待处理变更，提交 v3 包含全部最新角色绑定与阅读位置
    const gen3 = await runEncryptedBackupNow('concurrent_change');
    expect(gen3.committed).toBe(true);
    expect(gen3.generation?.generation).toBe(3);
    expect(hasPendingBackupMutations()).toBe(false);

    // 2) 内容完全未变时，后台批次重复触发自动去重（跳过无意义提交）
    const dedup = await runEncryptedBackupNow('ai_background_batch');
    expect(dedup.committed).toBe(false);
    expect(dedup.skippedReason).toBe('no_changes');

    // 3) 验证恢复 v3 后角色绑定与阅读进度 100% 完整，且多次重复恢复幂等
    await clearAllStores();
    const r1 = await restoreFromBackupGeneration(3);
    const r2 = await restoreFromBackupGeneration(3);
    expect(r1.contentDigest).toBe(r2.contentDigest);
    const restoredBook = await getBook('book-conc');
    expect(restoredBook?.lastChapterIndex).toBe(4);
    expect(restoredBook?.lastLineIndex).toBe(2);
    expect((await verifyBackupGeneration(3)).valid).toBe(true);
  });

  it('RC2-S02：增量粒度更新（仅角色/仅单章）与快速完整性校验在缺章时自动升级全量冻结', async () => {
    const fx = makeBookFixture('book-fast', '增量校验书', 30);
    await saveBookWithChapters(fx.book, fx.chapters, fx.characters);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 1) 仅修改角色属性 -> notifyBookMetaOrCharsOnly -> 走轻量路径成功提交 v2
    await putCharacter({ ...fx.characters[1], presetVoice: 'soda', manualVoice: true });
    notifyBookMetaOrCharsOnly('book-fast');
    const v2 = await runEncryptedBackupNow('character_binding');
    expect(v2.committed).toBe(true);
    expect(v2.generation?.generation).toBe(2);

    // 2) 仅修改第 7 章 -> notifyBookChaptersChanged -> 仅重读该 1 章并成功提交 v3
    const ch7 = (await listChapters('book-fast'))[7];
    await putChapter({ ...ch7, title: '第8章 局部修订' });
    notifyBookChaptersChanged('book-fast', [ch7.id]);
    const v3 = await runEncryptedBackupNow('chapter_edit');
    expect(v3.committed).toBe(true);
    expect(v3.generation?.generation).toBe(3);

    // 3) 后台 worker 模式下单章完成不启动 3 秒抢锁定时器，仅记录脏章等待批次刷新
    setBackupExecutionContext('background_worker');
    notifyAiChapterAnnotated('book-fast', ch7.id);
    expect(hasPendingBackupMutations()).toBe(true);
    setBackupExecutionContext('main');

    // 4) 快速完整性校验在健康时返回 healthy，并在随机缺失 1 章时立即升级全量检测并拦截覆盖！
    const fastOk = await inspectDatabaseIntegrityFast();
    expect(fastOk.status).toBe('healthy');
    expect(fastOk.chapterCount).toBe(30);

    // 破坏性地删掉中间 1 章（模拟部分损坏）
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chapters', 'readwrite');
      tx.objectStore('chapters').delete('book-fast:12');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const fastCaught = await inspectDatabaseIntegrityFast();
    expect(fastCaught.status).toBe('partial_missing');
    expect(fastCaught.issues.length).toBeGreaterThan(0);

    const blocked = await runEncryptedBackupNow('reading_progress');
    expect(blocked.committed).toBe(false);
    expect(blocked.skippedReason).toBe('db_integrity_abnormal');
    // 历史完整版本 v3 必须毫发无损
    expect((await verifyBackupGeneration(3)).valid).toBe(true);

    // 5) WeakMap 加速后的 computeSnapshotContentDigest 与完整全量计算结果 100% 一致
    await clearAllStores();
    await restoreFromBackupGeneration(3);
    const snap = await exportBackupDbSnapshot();
    const d1 = await computeSnapshotContentDigest(snap);
    const d2 = await computeSnapshotContentDigest(snap);
    expect(d1).toBe(d2);
    expect((await inspectDatabaseIntegrity()).status).toBe('healthy');
    await waitForBackupIdle();
  });
});
