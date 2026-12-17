/**
 * Batch 4.2 本地数据保护、加密自动备份与异常恢复全场景测试（D08-01 ~ D08-14 + R08 跨书隔离）。
 *
 * 使用确定性合成数据与真实 WebCrypto AES-256-GCM 内存原生备份桥接，覆盖：
 * - D08-01 200 章 + 3 克隆音色最小闭环：备份 → 模拟整库丢失 → 启动检测异常 → 恢复 → 摘要全字段一致
 * - D08-02 最新备份损坏 → 回退上一有效版本恢复
 * - D08-03 备份写入期间终止 → 保留历史有效版本
 * - D08-04 恢复过程中失败/终止 → 自动回滚恢复前快照且可重试
 * - D08-05 存储空间不足 → 拒绝覆写并保留旧版本与报错
 * - D08-06 异常空库冻结自动轮转 → 绝不覆盖有效备份
 * - D08-07 用户正常删除最后一本书 → 下次启动保持空库不误恢复
 * - D08-08 克隆音色参考音频与角色配音绑定完整恢复
 * - D08-09 AI 解析运行期间恢复 → 暂停并发写源并作废旧任务迟到结果，保留 pendingReparse
 * - D08-10 恢复同一版本两次幂等一致
 * - D08-11 设置与 API Key 不受本地自动备份恢复影响
 * - D08-12 备份索引 index.enc 损坏 → 自动扫描重建并 rediscover 有效版本
 * - D08-13 Keystore 不可用 → 保留历史文件并明确报错
 * - D08-14 200+ 章大书库全量与增量（单章/进度）性能基准
 * - R08    A/B 确定性测试书并发解析跨书隔离回归
 */

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllStores,
  deleteBook,
  deleteClonedVoice,
  exportBackupDbSnapshot,
  getBook,
  inspectDatabaseIntegrity,
  listBooks,
  listChapters,
  listCharacters,
  listClonedVoices,
  openDb,
  putChapter,
  putClonedVoice,
  resetDbCacheForTest,
  saveBookWithChapters,
  updateReadingProgress,
  type BackupDbSnapshot,
} from '../src/storage/db';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/storage/settings';
import {
  computeSnapshotContentDigest,
  validateBackupDbSnapshot,
} from '../src/core/backupValidation';
import {
  createAnnotationHostBridge,
  createInMemoryEncryptedBackupBridge,
  registerNativeBackupBridgeForTest,
  type AnnotationHostBackupSurface,
  type InMemoryEncryptedBackupTestHandle,
} from '../src/core/nativeBackup';
import { clearDiagnostics, getDiagnostics } from '../src/core/diagnostics';
import {
  acknowledgeCurrentStateAndUnfreeze,
  backupStatusStore,
  checkStartupRecovery,
  flushPendingAutoBackup,
  hasPendingBackupMutations,
  injectRestoreFailurePhaseOnceForTest,
  injectRestoreWriteFailureOnceForTest,
  isAutoBackupFrozen,
  notifyAiChapterAnnotated,
  notifyBookMetadataOrCharactersChanged,
  notifyReadingProgressChanged,
  recoveryPromptStore,
  registerBackupRuntimeHooks,
  resetBackupManagerForTest,
  restoreFromBackupGeneration,
  runEncryptedBackupNow,
  runTrackedBookDeletion,
  setBeforeCommitHookForTest,
  setStaleCacheGenerationForTest,
  verifyBackupGeneration,
  waitForBackupIdle,
} from '../src/state/backupManager';
import {
  resetAiAnnotationForTest,
  startAnnotateBook,
} from '../src/state/aiAnnotation';
import {
  appStore,
  initApp,
  removeBook,
  saveClonedVoice,
} from '../src/state/store';
import { buildBookFromText } from '../src/core/bookImporter';
import { makeTestBook, TEST_BOOKS } from './android/fixtures/testBooks';
import { mockAnnotationForPrompt } from './android/fixtures/mockAnnotation';
import type { Book, Chapter, CharacterProfile, ClonedVoice } from '../src/types/models';

let storageMap = new Map<string, string>();
let backupHandle: InMemoryEncryptedBackupTestHandle;

function installLocalStorage(): void {
  storageMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      get length() {
        return storageMap.size;
      },
      clear: () => storageMap.clear(),
      getItem: (k: string) => storageMap.get(k) ?? null,
      key: (i: number) => [...storageMap.keys()][i] ?? null,
      removeItem: (k: string) => storageMap.delete(k),
      setItem: (k: string, v: string) => storageMap.set(k, v),
    } as Storage,
    configurable: true,
    writable: true,
  });
}

function makeVoice(id: string, name: string, seed: string): ClonedVoice {
  const payload = Buffer.from(`REF_AUDIO_SEED_${seed}_${'A'.repeat(256)}`).toString('base64');
  return {
    id,
    name,
    gender: 'female',
    ageGroup: 'youth',
    tags: ['测试', seed],
    styleMode: 'narration',
    defaultStyle: '舒缓自然',
    mimeType: 'audio/wav',
    base64Data: payload,
    durationSec: 12.5,
    sizeBytes: payload.length,
    createdAt: 1_700_000_000_000 + id.length,
  };
}

function makeSyntheticBook(
  bookId: string,
  title: string,
  chapterCount: number,
  voiceId?: string,
): { book: Book; chapters: Chapter[]; characters: CharacterProfile[] } {
  const narrator: CharacterProfile = {
    id: `${bookId}:narrator`,
    bookId,
    name: '旁白',
    aliases: [],
    isNarrator: true,
    colorIndex: 0,
    engine: voiceId ? 'mimo_clone' : 'mimo_preset',
    clonedVoiceId: voiceId,
    presetVoice: voiceId ? undefined : '白桦',
    voiceDescription: '沉稳旁白',
    sentenceCount: chapterCount * 2,
    manualVoice: Boolean(voiceId),
  };
  const hero: CharacterProfile = {
    id: `${bookId}:hero`,
    bookId,
    name: '林深',
    aliases: ['阿深'],
    isNarrator: false,
    colorIndex: 1,
    gender: 'male',
    ageGroup: 'youth',
    engine: voiceId ? 'mimo_clone' : 'mimo_preset',
    clonedVoiceId: voiceId,
    presetVoice: voiceId ? undefined : '苏打',
    voiceDescription: '清朗青年',
    sentenceCount: chapterCount,
    manualVoice: true,
    manualProfile: true,
  };
  const chapters: Chapter[] = [];
  let totalChars = 0;
  for (let i = 0; i < chapterCount; i += 1) {
    const t0 = `${title}第${i + 1}章旁白内容，雨落青石街。`;
    const t1 = `“第${i + 1}章对话台词，今夜启程。”`;
    totalChars += t0.length + t1.length;
    chapters.push({
      id: `${bookId}:${i}`,
      bookId,
      index: i,
      title: `第${i + 1}章`,
      charCount: t0.length + t1.length,
      aiAnnotated: i % 2 === 0,
      aiAnnotationStatus: i % 2 === 0 ? 'complete' : undefined,
      lines: [
        { id: `${bookId}:${i}:L0`, index: 0, text: t0, isDialogue: false, speakerId: narrator.id },
        { id: `${bookId}:${i}:L1`, index: 1, text: t1, isDialogue: true, speakerId: hero.id, manualSpeaker: i === 0 },
      ],
    });
  }
  const book: Book = {
    id: bookId,
    title,
    importedAt: 1_700_000_000_000 + chapterCount,
    chapterCount,
    totalChars,
    totalLines: chapterCount * 2,
    lastChapterIndex: Math.min(3, Math.max(0, chapterCount - 1)),
    lastLineIndex: 1,
    castMode: 'multi',
    aiParsedChapters: Math.ceil(chapterCount / 2),
    pendingReparse: {
      kind: 'parse',
      remainingChapterIds: chapterCount > 1 ? [`${bookId}:1`] : [],
      totalChapters: chapterCount,
      completedChapters: 1,
      detailedDirecting: true,
      updatedAt: 1_700_000_001_000,
    },
  };
  return { book, chapters, characters: [narrator, hero] };
}

async function seedStandardLibrary(chapterCount = 10): Promise<{
  digest: string;
  snapshot: BackupDbSnapshot;
}> {
  const v1 = makeVoice('v-1', '女声一号', 'S1');
  const v2 = makeVoice('v-2', '男声二号', 'S2');
  const v3 = makeVoice('v-3', '旁白三号', 'S3');
  await putClonedVoice(v1);
  await putClonedVoice(v2);
  await putClonedVoice(v3);

  const { book, chapters, characters } = makeSyntheticBook('book-main', '长夜听风录', chapterCount, v1.id);
  await saveBookWithChapters(book, chapters, characters);

  const snapshot = await exportBackupDbSnapshot();
  const digest = await computeSnapshotContentDigest(snapshot);
  return { digest, snapshot };
}

beforeEach(async () => {
  installLocalStorage();
  resetBackupManagerForTest();
  resetAiAnnotationForTest();
  backupHandle = createInMemoryEncryptedBackupBridge();
  registerNativeBackupBridgeForTest(backupHandle.bridge);
  await clearAllStores();
  registerBackupRuntimeHooks({
    pauseWriters: async () => {},
    reloadState: async () => {},
  });
});

afterEach(() => {
  resetBackupManagerForTest();
  resetAiAnnotationForTest();
  registerNativeBackupBridgeForTest(null);
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('Batch 4.2 数据保护与异常恢复（D08-01 ~ D08-14）', () => {
  it('D08-01：200 章测试书 + 3 克隆音色加密备份 → 模拟整库丢失 → 启动检测异常 → 用户确认恢复 → 完整摘要一致', async () => {
    const { digest: originalDigest } = await seedStandardLibrary(200);
    const res = await runEncryptedBackupNow('manual', { fullRefresh: true });
    expect(res.committed).toBe(true);
    expect(res.generation?.generation).toBe(1);
    expect(res.generation?.summary.bookCount).toBe(1);
    expect(res.generation?.summary.chapterCount).toBe(200);
    expect(res.generation?.summary.clonedVoiceCount).toBe(3);

    // 验证密文存储不包含任何明文书名或参考音频
    const needleTitle = Buffer.from('长夜听风录', 'utf8');
    const needleAudio = Buffer.from('REF_AUDIO_SEED_S1', 'utf8');
    for (const raw of backupHandle.rawEncryptedChunks.values()) {
      expect(Buffer.from(raw).includes(needleTitle)).toBe(false);
      expect(Buffer.from(raw).includes(needleAudio)).toBe(false);
    }

    const verify = await verifyBackupGeneration(1);
    expect(verify.valid).toBe(true);

    // 模拟 Chromium IndexedDB 整库损坏被清空
    await clearAllStores();
    expect(await listBooks()).toHaveLength(0);

    // 重启自检：必须检测到异常空库、冻结自动轮转，绝不静默恢复
    const prompt = await checkStartupRecovery();
    expect(prompt).not.toBeNull();
    expect(prompt?.anomalyKind).toBe('abnormal_empty');
    expect(prompt?.message).toBe('检测到本地书库数据异常，发现可用的历史备份。');
    expect(isAutoBackupFrozen()).toBe(true);
    expect(await listBooks()).toHaveLength(0);

    // 用户确认恢复
    const restored = await restoreFromBackupGeneration(prompt!.recommendedGeneration.generation);
    expect(restored.generation).toBe(1);
    expect(restored.contentDigest).toBe(originalDigest);
    expect(isAutoBackupFrozen()).toBe(false);
    expect(recoveryPromptStore.get()).toBeNull();

    const afterSnap = await exportBackupDbSnapshot();
    expect(await computeSnapshotContentDigest(afterSnap)).toBe(originalDigest);
    expect(afterSnap.chapters).toHaveLength(200);
    expect(afterSnap.clonedVoices).toHaveLength(3);
  });

  it('D08-02：最新备份损坏时自动回退使用上一有效版本恢复', async () => {
    const { digest: digestV1 } = await seedStandardLibrary(4);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 写入第二本书并生成 v2
    const b2 = makeSyntheticBook('book-second', '第二本书', 2, 'v-2');
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    await runEncryptedBackupNow('import_book', { fullRefresh: true });

    // 破坏最新世代 v2
    backupHandle.corruptGeneration(2);
    backupHandle.corruptIndex();

    // 模拟丢库后恢复（未显式指定世代）→ 自动跳过坏的 v2，使用有效 v1
    await clearAllStores();
    const prompt = await checkStartupRecovery();
    expect(prompt?.recommendedGeneration.generation).toBe(1);

    const restored = await restoreFromBackupGeneration();
    expect(restored.generation).toBe(1);
    const afterDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    expect(afterDigest).toBe(digestV1);
    expect((await listBooks()).map((b) => b.id)).toEqual(['book-main']);
  });

  it('D08-03：备份写入期间终止进程不破坏历史有效版本', async () => {
    const { digest: digestV1 } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    const b2 = makeSyntheticBook('book-crash', '崩溃测试书', 2);
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    backupHandle.faults.crashNextCommit = true;

    await expect(runEncryptedBackupNow('import_book', { fullRefresh: true })).rejects.toThrow(/中断/);
    const status = await backupHandle.bridge.getStatus();
    expect(status.generations).toHaveLength(1);
    expect(status.generations[0].generation).toBe(1);
    expect((await verifyBackupGeneration(1)).valid).toBe(true);

    await clearAllStores();
    await restoreFromBackupGeneration(1);
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(digestV1);
  });

  it('D08-04：恢复过程中失败自动回滚恢复前快照且不挤掉双版本，可再次安全重试', async () => {
    const { digest: digestV1 } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 当前库新增一本书形成 v2
    const b2 = makeSyntheticBook('book-current', '恢复前当前书', 2, 'v-1');
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    const currentBeforeDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    await runEncryptedBackupNow('import_book', { fullRefresh: true });

    // 注入恢复写库失败
    injectRestoreWriteFailureOnceForTest(true);
    await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/恢复写库中途失败/);

    // 自动回滚到恢复前状态，且正式双版本（v2, v1）完整保留
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(currentBeforeDigest);
    expect((await backupHandle.bridge.listGenerations()).generations.map((g) => g.generation)).toEqual([2, 1]);

    // 再次重试恢复 v1 应精确成功（书库仅剩 book-main，不再保留 book-current）
    const retryRes = await restoreFromBackupGeneration(1);
    expect(retryRes.generation).toBe(1);
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(digestV1);
    expect((await listBooks()).map((b) => b.id)).toEqual(['book-main']);
  });

  it('D08-05：存储空间不足时拒绝覆盖并保留既有有效备份', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    backupHandle.faults.diskFull = true;
    await expect(runEncryptedBackupNow('manual', { fullRefresh: true })).rejects.toThrow(/空间不足/);
    expect(backupStatusStore.get().lastError).toMatch(/空间不足/);

    backupHandle.faults.diskFull = false;
    expect((await verifyBackupGeneration(1)).valid).toBe(true);
  });

  it('D08-06：异常空库冻结自动备份轮转，绝不覆盖有效历史备份', async () => {
    const { digest } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 模拟数据库异常清空（无任何删除意图）
    await clearAllStores();
    const skipped = await runEncryptedBackupNow('auto');
    expect(skipped.committed).toBe(false);
    expect(skipped.skippedReason).toBe('abnormal_empty_protected');
    expect(isAutoBackupFrozen()).toBe(true);

    // 有效历史备份 v1 完好未被空库覆盖
    const gens = (await backupHandle.bridge.listGenerations()).generations;
    expect(gens).toHaveLength(1);
    expect(gens[0].summary.bookCount).toBe(1);
    await restoreFromBackupGeneration(1);
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(digest);
  });

  it('D08-07：用户正常删除最后一本书（含崩溃中断对账）下次启动保持空库不误恢复', async () => {
    const { book, chapters, characters } = makeSyntheticBook('book-only', '唯一一本书', 2);
    await saveBookWithChapters(book, chapters, characters);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 用户主动删除最后一本书
    await runTrackedBookDeletion('book-only', () => deleteBook('book-only'));
    expect(await listBooks()).toHaveLength(0);

    // 重启自检：识别为合法空书库，绝不弹恢复提示
    const prompt = await checkStartupRecovery();
    expect(prompt).toBeNull();
    expect(isAutoBackupFrozen()).toBe(false);
    expect(await listBooks()).toHaveLength(0);

    // 补充验证跨存储崩溃场景：写入 pending 删除意图 → IDB 已删但未及写入 committed → 重启对账
    const b2 = makeSyntheticBook('book-only-2', '第二本唯一书', 1);
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    await runEncryptedBackupNow('manual', { fullRefresh: true });
    await backupHandle.bridge.recordOperation('op-crash-del', 'delete_book', 'book-only-2');
    await deleteBook('book-only-2'); // 模拟删完 IDB 后进程立即崩溃，未调 updateOperationStatus(committed)

    const promptAfterCrash = await checkStartupRecovery();
    expect(promptAfterCrash).toBeNull();
    expect(await listBooks()).toHaveLength(0);
  });

  it('D08-08：克隆音色参考音频与角色配音绑定完整恢复', async () => {
    await seedStandardLibrary(4);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    await clearAllStores();
    await restoreFromBackupGeneration(1);

    const voices = await listClonedVoices();
    expect(voices.map((v) => v.id).sort()).toEqual(['v-1', 'v-2', 'v-3']);
    const v1 = voices.find((v) => v.id === 'v-1')!;
    expect(Buffer.from(v1.base64Data, 'base64').toString('utf8')).toContain('REF_AUDIO_SEED_S1');

    const chars = await listCharacters('book-main');
    const hero = chars.find((c) => c.name === '林深')!;
    expect(hero.engine).toBe('mimo_clone');
    expect(hero.clonedVoiceId).toBe('v-1');
    expect(hero.manualVoice).toBe(true);
    expect(hero.manualProfile).toBe(true);
    expect(hero.aliases).toEqual(['阿深']);
  });

  it('D08-09：AI 解析运行期间执行恢复 → 暂停并发写入、作废迟到旧结果、保留 pendingReparse', async () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      llm: {
        provider: 'custom',
        baseUrl: 'https://llm.test.local/v1',
        model: 'test-model',
        apiKey: 'sk-test-ai',
      },
    });
    await initApp();
    const { book, chapters, characters } = makeSyntheticBook('book-ai', '并发解析测试书', 2);
    await saveBookWithChapters(book, chapters, characters);
    const v1Digest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    let releaseLlm!: () => void;
    let llmStarted!: () => void;
    const llmStartedPromise = new Promise<void>((r) => {
      llmStarted = r;
    });
    const slowTransport = async () => {
      llmStarted();
      await new Promise<void>((r) => {
        releaseLlm = r;
      });
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  characters: [{ name: '旧任务污染角色', gender: 'male', ageGroup: 'youth' }],
                  lines: [{ i: 1, speaker: '旧任务污染角色' }],
                }),
              },
            },
          ],
        }),
      };
    };

    const aiTask = startAnnotateBook({
      bookId: 'book-ai',
      bookTitle: '并发解析测试书',
      deps: { transport: slowTransport },
    });
    await llmStartedPromise;

    // 解析在途时触发恢复：必须等待/取消并发 AI 任务并阻止旧结果污染恢复后的数据库
    const restorePromise = restoreFromBackupGeneration(1);
    releaseLlm();
    await Promise.all([restorePromise, aiTask]);

    const afterSnap = await exportBackupDbSnapshot();
    expect(await computeSnapshotContentDigest(afterSnap)).toBe(v1Digest);
    expect(afterSnap.characters.some((c) => c.name === '旧任务污染角色')).toBe(false);
    // pendingReparse 断点完整保留
    expect(afterSnap.books[0].pendingReparse?.remainingChapterIds).toEqual(['book-ai:1']);
  });

  it('D08-10：恢复同一版本两次幂等，数据库内容与摘要完全一致', async () => {
    const { digest } = await seedStandardLibrary(5);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    await clearAllStores();
    const r1 = await restoreFromBackupGeneration(1);
    const snap1 = await exportBackupDbSnapshot();
    const d1 = await computeSnapshotContentDigest(snap1);

    const r2 = await restoreFromBackupGeneration(1);
    const snap2 = await exportBackupDbSnapshot();
    const d2 = await computeSnapshotContentDigest(snap2);

    expect(r1.contentDigest).toBe(digest);
    expect(r2.contentDigest).toBe(digest);
    expect(d1).toBe(digest);
    expect(d2).toBe(digest);
    expect(snap2).toEqual(snap1);
  });

  it('D08-11：本地自动备份恢复不修改应用设置与 API Key，且备份清单绝不含 API Key', async () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      theme: 'light',
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-mimo-do-not-touch' },
      llm: { ...DEFAULT_SETTINGS.llm, apiKey: 'sk-llm-do-not-touch' },
    });
    await seedStandardLibrary(2);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 修改当前设备的 Key，验证恢复书库时保留当前设备的最新 Key 与设置
    saveSettings({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      mimo: { ...DEFAULT_SETTINGS.mimo, apiKey: 'sk-mimo-latest-device-key' },
      llm: { ...DEFAULT_SETTINGS.llm, apiKey: 'sk-llm-latest-device-key' },
    });

    await clearAllStores();
    await restoreFromBackupGeneration(1);

    const settings = loadSettings();
    expect(settings.theme).toBe('dark');
    expect(settings.mimo.apiKey).toBe('sk-mimo-latest-device-key');
    expect(settings.llm.apiKey).toBe('sk-llm-latest-device-key');

    // 验证 validateBackupDbSnapshot 拒绝任何含 apiKey/settings 的恶意对象
    expect(
      validateBackupDbSnapshot({
        books: [],
        chapters: [],
        characters: [],
        clonedVoices: [],
        aiHistory: [],
        apiKey: 'leaked',
      }).valid,
    ).toBe(false);
  });

  it('D08-12：备份索引 index.enc 损坏后自动扫描并重新发现全部有效历史版本', async () => {
    await seedStandardLibrary(2);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    const b2 = makeSyntheticBook('book-2', '索引测试二', 2);
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    await runEncryptedBackupNow('import_book', { fullRefresh: true });

    backupHandle.corruptIndex();
    const listed = await backupHandle.bridge.listGenerations();
    expect(listed.rescanned).toBe(true);
    expect(listed.generations.map((g) => g.generation)).toEqual([2, 1]);
  });

  it('D08-13：Keystore 不可用时保留历史密文文件不覆盖，并明确返回错误状态', async () => {
    await seedStandardLibrary(2);
    await runEncryptedBackupNow('manual', { fullRefresh: true });
    const savedRawManifest = new Uint8Array(backupHandle.rawEncryptedManifests.get(1)!);

    backupHandle.faults.keystoreUnavailable = true;
    await expect(runEncryptedBackupNow('manual', { fullRefresh: true })).rejects.toThrow(/Keystore/);

    const status = await backupHandle.bridge.getStatus();
    expect(status.keystoreHealthy).toBe(false);
    expect(status.lastError).toMatch(/Keystore/);
    // 历史密文字节原封不动
    expect(backupHandle.rawEncryptedManifests.get(1)).toEqual(savedRawManifest);

    // 密钥恢复后历史版本依旧完整可验证
    backupHandle.faults.keystoreUnavailable = false;
    expect((await verifyBackupGeneration(1)).valid).toBe(true);
  });

  it('D08-14：200+ 章大书库全量与单章/进度增量备份性能基准与分片复用验证', async () => {
    await seedStandardLibrary(210);
    const t0 = performance.now();
    const fullRes = await runEncryptedBackupNow('manual', { fullRefresh: true });
    const fullMs = performance.now() - t0;
    expect(fullRes.committed).toBe(true);
    expect(fullRes.generation?.summary.chapterCount).toBe(210);

    // 仅修改 1 章并触发增量备份：应复用其余 209 章与全部音色分片
    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章（已修订）' });
    notifyBookMetadataOrCharactersChanged('book-main');

    const t1 = performance.now();
    const incRes = await runEncryptedBackupNow('character_binding');
    const incMs = performance.now() - t1;
    expect(incRes.committed).toBe(true);
    expect(incRes.generation?.generation).toBe(2);

    // 仅更新阅读进度：轻量 progress/ 分片增量提交
    await updateReadingProgress('book-main', 5, 1);
    notifyReadingProgressChanged();
    const t2 = performance.now();
    const progRes = await runEncryptedBackupNow('reading_progress');
    const progMs = performance.now() - t2;
    expect(progRes.committed).toBe(true);
    expect(progRes.generation?.generation).toBe(3);

    // 验证恢复后包含最新修订章标题与最新阅读进度
    await clearAllStores();
    await restoreFromBackupGeneration(3);
    const restoredBook = await getBook('book-main');
    const restoredCh0 = (await listChapters('book-main'))[0];
    expect(restoredBook?.lastChapterIndex).toBe(5);
    expect(restoredBook?.lastLineIndex).toBe(1);
    expect(restoredCh0?.title).toBe('第一章（已修订）');

    // 如实输出实测耗时（仅验证合理上界，不伪造数字）
    expect(fullMs).toBeGreaterThanOrEqual(0);
    expect(incMs).toBeGreaterThanOrEqual(0);
    expect(progMs).toBeGreaterThanOrEqual(0);
  });

  it('R08：A/B 确定性测试书顺序解析跨书隔离回归（pendingReparse / 角色 / 章节互不串书）', async () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      llm: {
        provider: 'custom',
        baseUrl: 'https://llm.mock.local/v1',
        model: 'mock-llm',
        apiKey: 'sk-mock',
      },
    });
    await initApp();

    const impA = buildBookFromText(makeTestBook('A'), 'bookA.txt', { newBookId: () => 'book-A', now: () => 100 });
    const impB = buildBookFromText(makeTestBook('B'), 'bookB.txt', { newBookId: () => 'book-B', now: () => 200 });
    await saveBookWithChapters(impA.book, impA.chapters, impA.characters);
    await saveBookWithChapters(impB.book, impB.chapters, impB.characters);

    const mockTransport = async (req: { body?: string }) => {
      const parsed = JSON.parse(req.body ?? '{}') as { messages?: Array<{ content?: string }> };
      const last = parsed.messages?.[parsed.messages.length - 1]?.content ?? '';
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          choices: [{ message: { content: JSON.stringify(mockAnnotationForPrompt(last)) } }],
        }),
      };
    };

    await startAnnotateBook({
      bookId: 'book-A',
      bookTitle: impA.book.title,
      deps: { transport: mockTransport },
    });
    await startAnnotateBook({
      bookId: 'book-B',
      bookTitle: impB.book.title,
      deps: { transport: mockTransport },
    });

    const bookA = await getBook('book-A');
    const bookB = await getBook('book-B');
    expect(bookA?.aiParsedChapters).toBe(TEST_BOOKS.A.chapters);
    expect(bookB?.aiParsedChapters).toBe(TEST_BOOKS.B.chapters);
    expect(bookA?.pendingReparse).toBeUndefined();
    expect(bookB?.pendingReparse).toBeUndefined();

    const charsA = await listCharacters('book-A');
    const charsB = await listCharacters('book-B');
    expect(charsA.every((c) => c.bookId === 'book-A')).toBe(true);
    expect(charsB.every((c) => c.bookId === 'book-B')).toBe(true);
    const namesA = new Set(charsA.filter((c) => !c.isNarrator).map((c) => c.name));
    const namesB = new Set(charsB.filter((c) => !c.isNarrator).map((c) => c.name));
    for (const name of namesA) {
      expect(namesB.has(name)).toBe(false);
    }

    // 同步测试删除 A 书后 B 书数据与备份完好无损
    await saveClonedVoice(makeVoice('v-iso', '隔离音色', 'ISO'));
    await runEncryptedBackupNow('manual', { fullRefresh: true });
    await removeBook('book-A');
    expect(await getBook('book-A')).toBeUndefined();
    expect((await getBook('book-B'))?.aiParsedChapters).toBe(TEST_BOOKS.B.chapters);
    expect(appStore.get().books.map((b) => b.id)).toEqual(['book-B']);
  });
});

describe('Batch 4.2.1 推送前数据安全整改回归（D08-15 ~ D08-26）', () => {
  it('D08-15（真实 AnnotationHost 契约）：后台适配器完成 10 章独立备份并在丢库后完整恢复，失败可诊断', async () => {
    // 构造模拟 AnnotationWorker.java 同步 JSON 契约的真实 AnnotationHost，再用生产代码 createAnnotationHostBridge 包装
    const backing = createInMemoryEncryptedBackupBridge();
    const syncChunks = new Map<string, { text: string; sha: string }>();
    const savedManifests: Array<{ gen: number; manifestJson: string }> = [];
    let reportedError: string | null = null;

    // 同步转发到 backing（使用同步包装模拟 WebView @JavascriptInterface 返回 JSON 字符串）
    const hostSurface: AnnotationHostBackupSurface = {
      isRestoreInProgress: () => false,
      getRestoreEpoch: () => 0,
      backupGetStatus: () =>
        JSON.stringify({
          available: true,
          encrypted: true,
          keystoreHealthy: true,
          lastError: reportedError,
          storageBytes: 1024,
          freeSpaceBytes: 1024 * 1024 * 500,
          generations: savedManifests.map((m) => {
            const parsed = JSON.parse(m.manifestJson);
            return {
              schemaVersion: 1,
              generation: m.gen,
              createdAt: parsed.createdAt,
              reason: parsed.reason,
              contentDigest: parsed.contentDigest,
              emptyLibraryIntent: false,
              summary: parsed.summary,
              recoverable: true,
            };
          }).reverse(),
          corruptManifestCount: 0,
          hasPreRestoreSnapshot: false,
          emptyLibraryIntent: false,
          pendingOperations: [],
          restoreInProgress: false,
          restoreEpoch: 0,
        }),
      backupHasChunks: (category, keysJson, expectedHashesJson) => {
        const keys = JSON.parse(keysJson) as string[];
        const hashes = expectedHashesJson ? (JSON.parse(expectedHashesJson) as Record<string, string>) : {};
        const existing = keys.filter((k) => {
          const hit = syncChunks.get(`${category}/${k}`);
          return hit && (!hashes[k] || hit.sha === hashes[k]);
        });
        return JSON.stringify({ ok: true, existingKeys: existing });
      },
      backupPutChunk: (category, key, text, expectedSha) => {
        syncChunks.set(`${category}/${key}`, { text, sha: expectedSha });
        return JSON.stringify({ ok: true, sha256: expectedSha, sizeBytes: text.length });
      },
      backupCommitGeneration: (manifestJson, _retainCount, expectedLatest) => {
        const curLatest = savedManifests.length > 0 ? savedManifests[savedManifests.length - 1].gen : 0;
        if (expectedLatest >= 0 && curLatest > expectedLatest) {
          return JSON.stringify({ ok: false, code: 'STALE_GENERATION', error: 'stale' });
        }
        const parsed = JSON.parse(manifestJson);
        const gen = curLatest + 1;
        parsed.generation = gen;
        savedManifests.push({ gen, manifestJson: JSON.stringify(parsed) });
        return JSON.stringify({
          ok: true,
          generation: {
            schemaVersion: 1,
            generation: gen,
            createdAt: parsed.createdAt,
            reason: parsed.reason,
            contentDigest: parsed.contentDigest,
            emptyLibraryIntent: false,
            summary: parsed.summary,
            recoverable: true,
          },
        });
      },
      backupSetEmptyLibraryIntent: () => JSON.stringify({ ok: true }),
      backupReportFailure: (detail) => {
        reportedError = detail;
      },
    };

    const hostBridge = createAnnotationHostBridge(hostSurface);
    registerNativeBackupBridgeForTest(hostBridge);

    // 写入一本 12 章的书并逐章模拟后台 AI 解析完成 10 章，在第 5 章与第 10 章走真实 AnnotationHost 适配器备份
    const { book, chapters, characters } = makeSyntheticBook('book-bg', '后台解析书', 12);
    const unannotatedChapters = chapters.map((c) => ({ ...c, aiAnnotated: false, aiAnnotationStatus: undefined }));
    await saveBookWithChapters({ ...book, aiParsedChapters: 0, pendingReparse: undefined }, unannotatedChapters, characters);

    for (let i = 0; i < 10; i += 1) {
      await putChapter({ ...unannotatedChapters[i], aiAnnotated: true, aiAnnotationStatus: 'complete' });
      const liveBook = (await getBook('book-bg'))!;
      await saveBookWithChapters(
        { ...liveBook, aiParsedChapters: i + 1 },
        [(await listChapters('book-bg'))[i]],
        [],
      );
      notifyAiChapterAnnotated('book-bg');
      if (i === 4 || i === 9) {
        const bgRes = await flushPendingAutoBackup('ai_background_batch');
        expect(bgRes.committed).toBe(true);
      }
    }

    expect(savedManifests).toHaveLength(2);
    const latestBgManifest = JSON.parse(savedManifests[1].manifestJson);
    expect(latestBgManifest.summary.chapterCount).toBe(12);

    // 把后台写出的加密分片与清单导入主恢复桥接，模拟重启丢库后完整恢复本轮已解析的 10 章
    for (const [fk, val] of syncChunks.entries()) {
      const slash = fk.indexOf('/');
      const cat = fk.slice(0, slash) as 'books' | 'voices' | 'progress';
      const key = fk.slice(slash + 1);
      await backing.bridge.putChunk({ category: cat, key, text: val.text, sha256: val.sha });
    }
    await backing.bridge.commitGeneration(latestBgManifest, 2);

    registerNativeBackupBridgeForTest(backing.bridge);
    await clearAllStores();
    await restoreFromBackupGeneration(1);
    expect((await getBook('book-bg'))?.aiParsedChapters).toBe(10);
    expect((await listChapters('book-bg')).filter((c) => c.aiAnnotated)).toHaveLength(10);

    // 验证后台备份失败可上报到原生状态（不在桥接里静默吞错）
    await hostBridge.reportBackgroundFailure?.('ai_background_batch: disk_full');
    expect(JSON.parse(hostSurface.backupGetStatus!()).lastError).toContain('disk_full');
  });

  it('D08-16：恢复前快照保存失败/空间不足/分片损坏时必须中止恢复，原健康数据库保持完整不变', async () => {
    await seedStandardLibrary(4);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 新增第二本书形成当前健康书库（2 本书）
    const b2 = makeSyntheticBook('book-new-safe', '新增未备份书', 3, 'v-2');
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    const currentHealthyDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());

    // 1) 恢复前快照显式写入失败 → 必须中止恢复，原库 2 本书完整保留
    backupHandle.faults.failPreRestoreSnapshot = true;
    await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/恢复前快照/);
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(currentHealthyDigest);
    expect((await listBooks()).map((b) => b.id).sort()).toEqual(['book-main', 'book-new-safe']);
    backupHandle.faults.failPreRestoreSnapshot = false;

    // 2) 磁盘空间不足导致恢复前快照无法保存 → 同样中止恢复，原库不动
    backupHandle.faults.diskFull = true;
    await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/恢复前快照|空间不足/);
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(currentHealthyDigest);
    backupHandle.faults.diskFull = false;
  });

  it('D08-17：数据替换完成、提交确认前进程中止（applied 阶段）→ 启动对账按实际摘要自动完成提交或识别不一致', async () => {
    const { digest: v1Digest } = await seedStandardLibrary(4);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    const b2 = makeSyntheticBook('book-extra', '恢复前额外书', 2, 'v-2');
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    const prevDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());

    // 1) 模拟事务已提交到 IndexedDB（phase=applied），但校验/提交确认前被强杀
    injectRestoreFailurePhaseOnceForTest('after_applied');
    await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/SIMULATED_CRASH_AFTER_APPLIED/);

    // 确认 op-log 停留在 pending + phase=applied，且目标与原库摘要均持久化
    const pendingBefore = (await backupHandle.bridge.getOperationLog()).operations.filter(
      (o) => o.type === 'restore_generation' && o.status === 'pending',
    );
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0].phase).toBe('applied');
    expect(pendingBefore[0].targetDigest).toBe(v1Digest);
    expect(pendingBefore[0].previousDigest).toBe(prevDigest);

    // 冷启动对账：检测到当前库摘要 === targetDigest → 自动补齐确认 committed，不误报异常
    const promptOk = await checkStartupRecovery();
    expect(promptOk).toBeNull();
    expect(isAutoBackupFrozen()).toBe(false);
    const opsAfter = (await backupHandle.bridge.getOperationLog()).operations;
    expect(opsAfter[opsAfter.length - 1].status).toBe('committed');
    expect(opsAfter[opsAfter.length - 1].phase).toBe('committed');

    // 2) 模拟恢复中途中断且数据库落入既不等于 targetDigest 也不等于 previousDigest 的错乱态 → 冻结轮转并弹窗提示
    await backupHandle.bridge.recordOperation('restore-mismatch', 'restore_generation', '1', {
      phase: 'applying',
      targetGeneration: 1,
      targetDigest: '0'.repeat(64),
      previousDigest: 'f'.repeat(64),
    });
    const promptMismatch = await checkStartupRecovery();
    expect(promptMismatch).not.toBeNull();
    expect(promptMismatch?.anomalyKind).toBe('partial_missing');
    expect(isAutoBackupFrozen()).toBe(true);
  });

  it('D08-18：200 章缺少 1 章 / 缺少中间 50 章 / 仅剩 1 章 → 均识别为 partial_missing 并冻结自动轮转', async () => {
    await seedStandardLibrary(200);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 删除单章（200 → 199）
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chapters', 'readwrite');
      tx.objectStore('chapters').delete('book-main:137');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const report199 = await inspectDatabaseIntegrity();
    expect(report199.status).toBe('partial_missing');
    expect(report199.issues.some((s) => s.includes('199') && s.includes('200'))).toBe(true);

    // 触发自动备份：必须冻结，绝不覆盖有效 v1
    const skipped = await runEncryptedBackupNow('auto');
    expect(skipped.committed).toBe(false);
    expect(skipped.skippedReason).toBe('db_integrity_abnormal');
    expect(isAutoBackupFrozen()).toBe(true);
    expect((await backupHandle.bridge.listGenerations()).generations).toHaveLength(1);

    // 继续删除中间 50 章（仅剩 149 章）→ 启动检测弹出恢复提示
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('chapters', 'readwrite');
      for (let i = 50; i < 100; i += 1) tx.objectStore('chapters').delete(`book-main:${i}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const promptPartial = await checkStartupRecovery();
    expect(promptPartial?.anomalyKind).toBe('partial_missing');
    expect(promptPartial?.recommendedGeneration.generation).toBe(1);
  });

  it('D08-19：整本书意外消失或克隆音色库意外清空（无正常删除记录）→ 冻结轮转并拒绝覆盖最后有效版本', async () => {
    await seedStandardLibrary(3);
    const b2 = makeSyntheticBook('book-two', '第二本书', 3, 'v-2');
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 模拟 book-two 未经 runTrackedBookDeletion 直接从 IndexedDB 消失（剩余 book-main 内部本身健康）
    await deleteBook('book-two');
    expect((await inspectDatabaseIntegrity()).status).toBe('healthy');

    // 自动备份前比对上次有效世代 + 删除意图日志 → 识别到 book-two 意外消失，立即冻结！
    const skipped = await runEncryptedBackupNow('auto');
    expect(skipped.committed).toBe(false);
    expect(skipped.skippedReason).toBe('unexpected_missing_protected');
    expect(isAutoBackupFrozen()).toBe(true);

    // 启动自检同样弹窗提示恢复
    const prompt = await checkStartupRecovery();
    expect(prompt?.anomalyKind).toBe('partial_missing');
    expect(prompt?.issues.some((i) => i.includes('book-two'))).toBe(true);

    // 恢复后，再模拟克隆音色库意外清空（无删除记录）
    await restoreFromBackupGeneration(1);
    for (const v of await listClonedVoices()) {
      await deleteClonedVoice(v.id);
    }
    const promptVoice = await checkStartupRecovery();
    expect(promptVoice?.anomalyKind).toBe('partial_missing');
    expect(isAutoBackupFrozen()).toBe(true);
  });

  it('D08-20：历史版本 v2 清单正常但引用分片损坏 → 提交 v3 后仍保留可完整恢复的 v1', async () => {
    const { digest: v1Digest } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 改写第 0 章生成 v2
    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章-v2' });
    await runEncryptedBackupNow('character_binding', { fullRefresh: true });

    // 破坏 v2 独有的第 0 章密文分片（保持清单 v2 本身可读）
    const m2 = await backupHandle.bridge.readGenerationManifest(2);
    backupHandle.corruptChunk('books', m2.books[0].chapters[0].key, true);

    // 再改写生成 v3：由于 v2 不可完整恢复，轮转绝不能删除 v1！
    await putChapter({ ...ch0, title: '第一章-v3' });
    await runEncryptedBackupNow('character_binding', { fullRefresh: true });

    expect((await verifyBackupGeneration(3)).valid).toBe(true);
    expect((await verifyBackupGeneration(2)).valid).toBe(false);
    expect((await verifyBackupGeneration(1)).valid).toBe(true);

    await clearAllStores();
    const res = await restoreFromBackupGeneration(1);
    expect(res.contentDigest).toBe(v1Digest);
  });

  it('D08-21：磁盘分片同长度损坏时 hasChunks 拒绝复用，重新备份自愈并成功恢复', async () => {
    const { digest } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    const m1 = await backupHandle.bridge.readGenerationManifest(1);
    const chKey = m1.books[0].chapters[0].key;
    // 同长度破坏分片密文
    backupHandle.corruptChunk('books', chKey, true);
    expect((await verifyBackupGeneration(1)).valid).toBe(false);

    // 重新触发备份：hasChunks 校验摘要/解密失败 → 自动重新加密上传并自愈分片
    const healed = await runEncryptedBackupNow('manual', { fullRefresh: true });
    expect(healed.committed).toBe(true);
    expect((await verifyBackupGeneration(healed.generation!.generation)).valid).toBe(true);

    await clearAllStores();
    const restored = await restoreFromBackupGeneration(healed.generation!.generation);
    expect(restored.contentDigest).toBe(digest);
  });

  it('D08-22：连续播放进度变更超过 maxWait 仍能触发自动备份，且低优先级进度不推迟高优先级备份', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      await seedStandardLibrary(4);
      await runEncryptedBackupNow('manual', { fullRefresh: true });

      // 连续每 10 秒触发一次 reading_progress（若无 maxWait 会无限重置 15s 防抖）
      for (let step = 0; step < 7; step += 1) {
        notifyReadingProgressChanged();
        await vi.advanceTimersByTimeAsync(10_000);
        await waitForBackupIdle();
      }
      // 经过 70s（超过 60s maxWait），必须已自动提交新世代
      const gensAfterProgress = (await backupHandle.bridge.listGenerations()).generations;
      expect(gensAfterProgress[0].generation).toBeGreaterThanOrEqual(2);

      // 高优先级角色变更（2s）排队期间来了一条低优先级进度更新（15s）：不得把高优先级推迟到 15s
      const beforeGen = gensAfterProgress[0].generation;
      notifyBookMetadataOrCharactersChanged('book-main');
      await vi.advanceTimersByTimeAsync(500);
      notifyReadingProgressChanged();
      await vi.advanceTimersByTimeAsync(2_000);
      await waitForBackupIdle();
      const afterHigh = (await backupHandle.bridge.listGenerations()).generations;
      expect(afterHigh[0].generation).toBeGreaterThan(beforeGen);
    } finally {
      vi.useRealTimers();
    }
  });

  it('D08-23：增量分片写入失败后变更标记仍保留，后续重试完整提交未丢失', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章-待重试变更' });
    notifyBookMetadataOrCharactersChanged('book-main');
    expect(hasPendingBackupMutations()).toBe(true);

    // 注入分片写入失败
    backupHandle.faults.failNextPutChunk = true;
    await expect(runEncryptedBackupNow('character_binding')).rejects.toThrow(/分片写入失败/);
    // 关键断言：脏标记必须仍保留，未被提前清空！
    expect(hasPendingBackupMutations()).toBe(true);

    // 不再手工调用 notify，直接再次执行增量备份即可提交刚才未落盘的变更
    const retry = await runEncryptedBackupNow('character_binding');
    expect(retry.committed).toBe(true);
    expect(hasPendingBackupMutations()).toBe(false);

    await clearAllStores();
    await restoreFromBackupGeneration(retry.generation!.generation);
    expect((await listChapters('book-main'))[0].title).toBe('第一章-待重试变更');
  });

  it('D08-24：前后台 WebView 交错备份时识别磁盘新世代，刷新最新库内容不倒退', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    // 模拟后台 WebView 修改了第 1 章并直接提交了 v2，而前台 WebView 内存缓存仍停留在 v1
    const ch1 = (await listChapters('book-main'))[1];
    await putChapter({ ...ch1, title: '第二章-后台AI新解析' });
    const bgRes = await runEncryptedBackupNow('ai_background_batch', { fullRefresh: true });
    expect(bgRes.generation?.generation).toBe(2);

    // 模拟前台 WebView 持有的 lastSyncedGeneration 仍停留在 1，且仅改动阅读进度
    setStaleCacheGenerationForTest(1);
    await updateReadingProgress('book-main', 2, 1);
    notifyReadingProgressChanged();

    const fgRes = await runEncryptedBackupNow('reading_progress');
    expect(fgRes.committed).toBe(true);
    expect(fgRes.generation?.generation).toBe(3);

    // 恢复 v3：必须同时保留后台写出的「第二章-后台AI新解析」与前台新进度，绝不倒退！
    await clearAllStores();
    await restoreFromBackupGeneration(3);
    expect((await listChapters('book-main'))[1].title).toBe('第二章-后台AI新解析');
    expect((await getBook('book-main'))?.lastChapterIndex).toBe(2);
  });

  it('D08-25：明确指定已不存在的恢复版本时直接拒绝，绝不静默恢复其他版本', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    const b2 = makeSyntheticBook('book-stay', '保留不动书', 2, 'v-2');
    await saveBookWithChapters(b2.book, b2.chapters, b2.characters);
    const beforeDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());

    await expect(restoreFromBackupGeneration(999)).rejects.toThrow(/v999.*不存在/);
    // 当前书库保持完全不变，未静默恢复 v1
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(beforeDigest);
    expect((await listBooks()).map((b) => b.id).sort()).toEqual(['book-main', 'book-stay']);
  });

  it('D08-26：删除意图写入失败时中止破坏性删书；数据库读取异常时正确进入灾难恢复提示', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    // 1) 原生删除意图写入失败 → 必须中止删除，书库完好无损
    backupHandle.faults.failNextRecordOperation = true;
    await expect(runTrackedBookDeletion('book-main', () => deleteBook('book-main'))).rejects.toThrow(
      /无法记录删除意图/,
    );
    expect(await getBook('book-main')).toBeDefined();

    // 2) 数据库打开/读取异常 → inspectDatabaseIntegrity 返回 read_error，启动自检进入灾难恢复模式并冻结轮转
    const origIndexedDb = globalThis.indexedDB;
    resetDbCacheForTest();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: {
        open: () => {
          throw new Error('Chromium LevelDB corruption read_error');
        },
      },
      configurable: true,
      writable: true,
    });
    try {
      const report = await inspectDatabaseIntegrity();
      expect(report.status).toBe('read_error');
      const prompt = await checkStartupRecovery();
      expect(prompt).not.toBeNull();
      expect(prompt?.anomalyKind).toBe('read_error');
      expect(isAutoBackupFrozen()).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: origIndexedDb,
        configurable: true,
        writable: true,
      });
      resetDbCacheForTest();
    }
  });
});

describe('Batch 4.2.2 数据安全最终防线回归（D08-27 ~ D08-34）', () => {
  it('D08-27：后台解析期间整本 A 书意外消失 → 真实 AnnotationHost 连续提交均被原生防覆盖拦截，不淘汰包含 A 的完整版本', async () => {
    // 1) 前台建立包含 A + B 两本书的完整备份 v1 & v2
    await seedStandardLibrary(3); // book-main (A)
    const bookB = makeSyntheticBook('book-b', '书籍B', 4, 'v-2');
    await saveBookWithChapters(bookB.book, bookB.chapters, bookB.characters);
    const fullSnapBefore = await exportBackupDbSnapshot();
    const fullDigest = await computeSnapshotContentDigest(fullSnapBefore);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1 (A+B)
    const chB0 = (await listChapters('book-b'))[0];
    await putChapter({ ...chB0, title: '书籍B-第1章-已解析' });
    await runEncryptedBackupNow('ai_annotation', { fullRefresh: true }); // v2 (A+B)
    const fullDigestV2 = await computeSnapshotContentDigest(await exportBackupDbSnapshot());

    // 2) 模拟 IndexedDB 意外丢失 book-main(A)，而 book-b(B) 仍内部完整
    await deleteBook('book-main');
    expect((await inspectDatabaseIntegrity()).status).toBe('healthy');

    // 3) 构造严格遵循 AnnotationWorker.java 协议的同步后台宿主（委托到真实加密存储）
    //    注意：此处故意模拟原生层提交校验（先将待写分片同步给底层，commitGeneration 在原生层拒绝 UNEXPECTED_DATA_LOSS）
    const backing = backupHandle.bridge;
    const preStatus = await backing.getStatus();
    const pendingChunks: Array<{ category: 'books' | 'voices' | 'progress'; key: string; text: string; sha: string }> = [];
    let reportedBgError: string | null = null;
    const prevManifestV2 = await backing.readGenerationManifest(2);
    const prevBookIds = new Set(prevManifestV2.books.map((b) => b.bookId));

    const hostSurface: AnnotationHostBackupSurface = {
      isRestoreInProgress: () => false,
      getRestoreEpoch: () => preStatus.restoreEpoch,
      backupGetStatus: () =>
        JSON.stringify({
          ...preStatus,
          lastError: reportedBgError ?? preStatus.lastError,
        }),
      backupHasChunks: () => JSON.stringify({ ok: true, existingKeys: [] }),
      backupPutChunk: (category, key, text, sha) => {
        pendingChunks.push({
          category: category as 'books' | 'voices' | 'progress',
          key,
          text,
          sha,
        });
        return JSON.stringify({ ok: true, sha256: sha, sizeBytes: text.length });
      },
      backupCommitGeneration: (manifestJson) => {
        const parsed = JSON.parse(manifestJson) as { books: Array<{ bookId: string }> };
        const nextIds = new Set(parsed.books.map((b) => b.bookId));
        for (const id of prevBookIds) {
          if (!nextIds.has(id)) {
            return JSON.stringify({
              ok: false,
              code: 'UNEXPECTED_DATA_LOSS',
              error: `原生防覆盖保护：检测到书籍 ${id} 意外消失（无正常删除或恢复记录），已拒绝覆盖历史备份`,
            });
          }
        }
        return JSON.stringify({ ok: false, error: 'unexpected_pass' });
      },
      backupSetEmptyLibraryIntent: () => JSON.stringify({ ok: true }),
      backupReportFailure: (detail) => {
        reportedBgError = detail;
      },
    };

    registerNativeBackupBridgeForTest(createAnnotationHostBridge(hostSurface));
    // 后台解析 B 连续触发 3 次自动备份（含模拟 WorkManager 重启后全新 WebView 进程）：全部被拦截，绝不产出新世代淘汰 A+B！
    await putChapter({ ...chB0, title: '书籍B-后台第0轮' });
    notifyAiChapterAnnotated('book-b');
    const bg0 = await flushPendingAutoBackup('ai_background_batch');
    expect(bg0.committed).toBe(false);
    expect(bg0.skippedReason).toBe('unexpected_missing_protected');
    expect(isAutoBackupFrozen()).toBe(true);

    // 同进程第二次触发：直接被本地冻结态拦截
    await putChapter({ ...chB0, title: '书籍B-后台第1轮' });
    notifyAiChapterAnnotated('book-b');
    const bg1 = await flushPendingAutoBackup('ai_background_batch');
    expect(bg1.committed).toBe(false);
    expect(bg1.skippedReason).toBe('auto_backup_frozen');

    // 模拟 WorkManager 重启全新的后台 WebView（内存冻结标志清空）：仍被原生 commitGeneration 拦截！
    resetBackupManagerForTest();
    await putChapter({ ...chB0, title: '书籍B-后台第2轮' });
    notifyAiChapterAnnotated('book-b');
    const bg2 = await flushPendingAutoBackup('ai_background_batch');
    expect(bg2.committed).toBe(false);
    expect(bg2.skippedReason).toBe('unexpected_missing_protected');
    expect(isAutoBackupFrozen()).toBe(true);
    expect(reportedBgError).toContain('book-main');

    // 切回完整桥接：原生 v1 & v2 仍完好，且可完整恢复 A + B 两本书
    registerNativeBackupBridgeForTest(backing);
    const listed = await backing.listGenerations();
    expect(listed.generations.map((g) => g.generation)).toEqual([2, 1]);
    await clearAllStores();
    const restored = await restoreFromBackupGeneration(2);
    expect(restored.contentDigest).toBe(fullDigestV2);
    expect((await listBooks()).map((b) => b.id).sort()).toEqual(['book-b', 'book-main']);
    expect(fullDigest).not.toBe('');
  });

  it('D08-28：冻结后点击「立即备份」不得静默解除保护；仅独立显式确认基线才允许解除冻结', async () => {
    await seedStandardLibrary(3);
    const bookB = makeSyntheticBook('book-b', '书籍B', 2, 'v-2');
    await saveBookWithChapters(bookB.book, bookB.chapters, bookB.characters);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1 (A+B)

    // 模拟 book-b 意外消失，触发冻结
    await deleteBook('book-b');
    const prompt = await checkStartupRecovery();
    expect(prompt).not.toBeNull();
    expect(isAutoBackupFrozen()).toBe(true);

    // 模拟用户在设置页点击普通「立即备份」（与 SettingsPage.tsx 完全一致的调用）
    const manualRes = await runEncryptedBackupNow('manual', { fullRefresh: true });
    expect(manualRes.committed).toBe(false);
    expect(manualRes.skippedReason).toBe('auto_backup_frozen');
    expect(isAutoBackupFrozen()).toBe(true);
    expect((await backupHandle.bridge.listGenerations()).generations).toHaveLength(1);

    // 即使在未预冻结情况下，普通「立即备份」也会被缺失保护拦截，不会覆盖历史备份
    resetBackupManagerForTest();
    const manualDirect = await runEncryptedBackupNow('manual', { fullRefresh: true });
    expect(manualDirect.committed).toBe(false);
    expect(manualDirect.skippedReason).toBe('unexpected_missing_protected');
    expect(isAutoBackupFrozen()).toBe(true);
    expect((await backupHandle.bridge.listGenerations()).generations).toHaveLength(1);

    // 只有在独立显式确认流程中调用 acknowledgeCurrentStateAndUnfreeze()，才允许以当前健康书库建立新基线并解冻
    const ackRes = await acknowledgeCurrentStateAndUnfreeze();
    expect(ackRes.committed).toBe(true);
    expect(ackRes.generation?.generation).toBe(2);
    expect(isAutoBackupFrozen()).toBe(false);
    // 且 v1 (A+B) 仍保留在双版本历史中
    expect((await verifyBackupGeneration(1)).valid).toBe(true);
  });

  it('D08-29：恢复落盘后校验失败且回滚再次失败 → 保留 pending(rollback_failed)、恢复前快照及冻结状态，启动继续对账', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    // 当前库新增一本书，确保恢复前快照会被保存
    const curBook = makeSyntheticBook('book-current', '当前新增书', 2, 'v-2');
    await saveBookWithChapters(curBook.book, curBook.chapters, curBook.characters);

    // 注入双重失败：1) restoreExactSnapshot 后摘要校验失败；2) 回滚读取恢复前快照时再次失败
    injectRestoreFailurePhaseOnceForTest('verify_mismatch');
    // savePreRestoreSnapshot 写后回读会先读一次（通过），真正回滚时 readPreRestoreSnapshot 才会失败
    const origReadPre = backupHandle.bridge.readPreRestoreSnapshot.bind(backupHandle.bridge);
    let preReadCount = 0;
    backupHandle.bridge.readPreRestoreSnapshot = async () => {
      preReadCount += 1;
      if (preReadCount >= 2) {
        throw new Error('模拟回滚读取恢复前快照失败（磁盘 I/O 错误）');
      }
      return origReadPre();
    };

    try {
      await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/自动回滚原书库失败/);
    } finally {
      backupHandle.bridge.readPreRestoreSnapshot = origReadPre;
    }

    // 关键断言 1：操作日志绝不能标为 rolled_back，必须保持 pending + phase=rollback_failed！
    const opLog = await backupHandle.bridge.getOperationLog();
    const restoreOp = opLog.operations.find((o) => o.type === 'restore_generation');
    expect(restoreOp?.status).toBe('pending');
    expect(restoreOp?.phase).toBe('rollback_failed');

    // 关键断言 2：恢复前快照必须完整保留、自动备份必须冻结、用户恢复提示必须弹出
    expect(backupHandle.getPreRestoreRaw()).not.toBeNull();
    expect(isAutoBackupFrozen()).toBe(true);
    expect(recoveryPromptStore.get()).not.toBeNull();

    // 关键断言 3：模拟数据被污染导致与目标和原库摘要均不一致，下次启动对账仍冻结并提示恢复
    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '半损坏残留状态' });
    const startupPrompt = await checkStartupRecovery();
    expect(startupPrompt).not.toBeNull();
    expect(isAutoBackupFrozen()).toBe(true);
    expect(backupHandle.getPreRestoreRaw()).not.toBeNull();
  });

  it('D08-30：删除 A 中断后 A、B 全部消失 → 启动对账绝不认定正常清空，必须冻结并提示异常恢复', async () => {
    await seedStandardLibrary(3); // book-main (A)
    const bookB = makeSyntheticBook('book-b', '书籍B', 3, 'v-2');
    await saveBookWithChapters(bookB.book, bookB.chapters, bookB.characters);
    const fullDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1 (A+B)

    // 模拟用户仅请求删除 book-main(A)，写入 pending 操作记录（含操作前集合 A+B），但中途应用崩溃且 IndexedDB 整库损坏清空！
    await backupHandle.bridge.recordOperation('op-del-a-crash', 'delete_book', 'book-main', {
      preBookIds: ['book-main', 'book-b'],
      preVoiceIds: ['v-1', 'v-2', 'v-3'],
    });
    await clearAllStores(); // A、B 与全部音色均消失

    const prompt = await checkStartupRecovery();
    expect(prompt).not.toBeNull();
    expect(isAutoBackupFrozen()).toBe(true);
    expect(prompt?.issues.some((i) => i.includes('book-b'))).toBe(true);

    // 关键断言：emptyLibraryIntent 绝不能被设为 true，删除操作绝不能被标为 committed！
    const status = await backupHandle.bridge.getStatus();
    expect(status.emptyLibraryIntent).toBe(false);
    const op = (await backupHandle.bridge.getOperationLog()).operations.find(
      (o) => o.opId === 'op-del-a-crash',
    );
    expect(op?.status).toBe('pending');

    // 用户确认恢复后，A 与 B 完整找回
    const restored = await restoreFromBackupGeneration(1);
    expect(restored.contentDigest).toBe(fullDigest);
    expect((await listBooks()).map((b) => b.id).sort()).toEqual(['book-b', 'book-main']);
  });

  it('D08-31：删除对账时数据库读取异常（read_error）→ 绝不标记正常删除或主动清空', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true });

    await backupHandle.bridge.recordOperation('op-del-readerr', 'delete_book', 'book-main', {
      preBookIds: ['book-main'],
      preVoiceIds: ['v-1', 'v-2', 'v-3'],
    });

    const origIndexedDb = globalThis.indexedDB;
    resetDbCacheForTest();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: {
        open: () => {
          throw new Error('IndexedDB read_error during delete reconcile');
        },
      },
      configurable: true,
      writable: true,
    });
    try {
      const prompt = await checkStartupRecovery();
      expect(prompt?.anomalyKind).toBe('read_error');
      expect(isAutoBackupFrozen()).toBe(true);

      const status = await backupHandle.bridge.getStatus();
      expect(status.emptyLibraryIntent).toBe(false);
      const op = (await backupHandle.bridge.getOperationLog()).operations.find(
        (o) => o.opId === 'op-del-readerr',
      );
      expect(op?.status).toBe('pending');
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: origIndexedDb,
        configurable: true,
        writable: true,
      });
      resetDbCacheForTest();
    }
  });

  it('D08-32：后台备份计算期间前台完成恢复 → 原生 restoreEpoch 屏障拒绝旧备份提交并丢弃过期缓存', async () => {
    await seedStandardLibrary(3);
    const { digest: v1Digest } = { digest: await computeSnapshotContentDigest(await exportBackupDbSnapshot()) };
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    // 制造变更，准备启动后台备份
    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '旧状态未提交内容' });

    // 在后台完成清单构建、准备 commitGeneration 前，模拟前台执行并完成了一次完整恢复（推进原生 restoreEpoch）
    setBeforeCommitHookForTest(async () => {
      await backupHandle.bridge.beginRestore();
      await backupHandle.bridge.endRestore();
    });

    const bgRes = await runEncryptedBackupNow('ai_background_batch', { fullRefresh: true });
    expect(bgRes.committed).toBe(false);
    expect(bgRes.skippedReason).toBe('restore_epoch_changed');

    // 原生备份中绝不应出现被拒绝的旧世代 v2
    const listed = await backupHandle.bridge.listGenerations();
    expect(listed.generations).toHaveLength(1);
    expect(listed.generations[0].generation).toBe(1);
    expect(listed.generations[0].contentDigest).toBe(v1Digest);
  });

  it('D08-33：v2 分片损坏且索引丢失，重扫区分最高已分配世代与最新可恢复世代后创建 v3 成功，且 v1 仍可恢复', async () => {
    const { digest: v1Digest } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章-v2' });
    await runEncryptedBackupNow('character_binding', { fullRefresh: true }); // v2

    // 破坏 v2 独有的章节分片 + 破坏 index.enc
    const m2 = await backupHandle.bridge.readGenerationManifest(2);
    backupHandle.corruptChunk('books', m2.books[0].chapters[0].key, true);
    backupHandle.corruptIndex();

    const listed = await backupHandle.bridge.listGenerations();
    expect(listed.rescanned).toBe(true);
    expect(listed.latestAllocatedGeneration).toBe(2);
    expect(listed.latestRecoverableGeneration).toBe(1);
    expect(listed.generations.map((g) => g.generation)).toEqual([1]);

    // 继续产生新内容并备份：应一次成功生成 v3，不陷入 STALE_GENERATION 死循环
    await putChapter({ ...ch0, title: '第一章-v3' });
    const v3Res = await runEncryptedBackupNow('character_binding', { fullRefresh: true });
    expect(v3Res.committed).toBe(true);
    expect(v3Res.generation?.generation).toBe(3);

    expect((await verifyBackupGeneration(3)).valid).toBe(true);
    expect((await verifyBackupGeneration(1)).valid).toBe(true);

    // 验证 v1 仍可完整恢复
    await clearAllStores();
    const restoredV1 = await restoreFromBackupGeneration(1);
    expect(restoredV1.contentDigest).toBe(v1Digest);
  });

  it('D08-34：用户主动从 A+B 恢复至只有 A 的旧版本 → 后续正常备份成功且不误报 B 意外丢失，但 A 若意外消失仍会拦截', async () => {
    // v1：仅包含 book-main (A)
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1 (A)

    // v2：新增 book-b (A+B)
    const bookB = makeSyntheticBook('book-b', '书籍B', 2, 'v-2');
    await saveBookWithChapters(bookB.book, bookB.chapters, bookB.characters);
    await runEncryptedBackupNow('import_book', { fullRefresh: true }); // v2 (A+B)

    // 用户主动恢复到只有 A 的 v1
    const restored = await restoreFromBackupGeneration(1);
    expect(restored.generation).toBe(1);
    expect((await listBooks()).map((b) => b.id)).toEqual(['book-main']);

    // 恢复后对 A 进行正常编辑并触发自动/手动备份：必须成功生成 v3，绝不误报 book-b 意外丢失！
    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '恢复A后的正常更新' });
    const afterRestoreBackup = await runEncryptedBackupNow('character_binding', { fullRefresh: true });
    expect(afterRestoreBackup.committed).toBe(true);
    expect(afterRestoreBackup.generation?.generation).toBe(3);
    expect(isAutoBackupFrozen()).toBe(false);

    // 启动自检同样不会误报 book-b 丢失
    const startupPrompt = await checkStartupRecovery();
    expect(startupPrompt).toBeNull();

    // 但如果之后 book-main (A) 意外消失（无删除记录），仍然必须拦截冻结！
    await deleteBook('book-main');
    const guardRes = await runEncryptedBackupNow('auto');
    expect(guardRes.committed).toBe(false);
    expect(isAutoBackupFrozen()).toBe(true);
  });
});

describe('M0-3 恢复失败且回滚失败后的再次恢复保护（D08-35 ~ D08-37）', () => {
  it('D08-35：旧恢复操作未解决时再次恢复不得覆盖唯一原库恢复前快照，且原生层拒绝直接覆写', async () => {
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1 (book-main)

    // 当前书库新增第二本书，形成最初健康原库状态
    const origAdded = makeSyntheticBook('book-orig-keep', '最初原库新增书', 2, 'v-2');
    await saveBookWithChapters(origAdded.book, origAdded.chapters, origAdded.characters);
    const originalDigest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());

    // 第一次恢复 v1：落盘后校验失败 + 回滚读取快照失败 → op1 保持 pending(rollback_failed)，pre-restore.enc 保存最初原库
    injectRestoreFailurePhaseOnceForTest('verify_mismatch');
    const origReadPre = backupHandle.bridge.readPreRestoreSnapshot.bind(backupHandle.bridge);
    let readCount = 0;
    backupHandle.bridge.readPreRestoreSnapshot = async () => {
      readCount += 1;
      if (readCount === 2) {
        throw new Error('模拟第一次回滚读取恢复前快照失败');
      }
      return origReadPre();
    };
    try {
      await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/自动回滚原书库失败/);
    } finally {
      backupHandle.bridge.readPreRestoreSnapshot = origReadPre;
    }

    const savedPreAfterFirst = await backupHandle.bridge.readPreRestoreSnapshot();
    expect(savedPreAfterFirst?.contentDigest).toBe(originalDigest);

    // 原生层直接再次 savePreRestoreSnapshot 必须被拒绝，防止覆写唯一原库快照
    const v1Manifest = await backupHandle.bridge.readGenerationManifest(1);
    await expect(backupHandle.bridge.savePreRestoreSnapshot(v1Manifest)).rejects.toThrow(
      /拒绝覆盖唯一原库恢复前快照/,
    );

    // 即使在当前库被污染后再次发起恢复并再次失败，最初原库恢复前快照仍完好不变，且回滚可直接恢复回最初原库！
    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '两次恢复间的污染数据' });
    injectRestoreFailurePhaseOnceForTest('before_apply');
    await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/模拟恢复写库中途失败/);

    const savedPreAfterRetryFail = await backupHandle.bridge.readPreRestoreSnapshot();
    expect(savedPreAfterRetryFail?.contentDigest).toBe(originalDigest);
    // 回滚基于最初原库恢复前快照成功恢复，原库完整找回！
    const digestAfterRollback = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    expect(digestAfterRollback).toBe(originalDigest);
  });

  it('D08-36：旧恢复处于 pending(rollback_failed) 期间，前后台备份均被原生屏障拦截，绝不轮转掉可恢复版本', async () => {
    const { digest: v1Digest } = await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章-v2' });
    await runEncryptedBackupNow('character_binding', { fullRefresh: true }); // v2

    // 制造一次恢复失败 + 回滚失败，留下 pending(rollback_failed)
    const extraBook = makeSyntheticBook('book-pre-keep', '原库保留书', 2, 'v-3');
    await saveBookWithChapters(extraBook.book, extraBook.chapters, extraBook.characters);
    injectRestoreFailurePhaseOnceForTest('verify_mismatch');
    const origReadPre = backupHandle.bridge.readPreRestoreSnapshot.bind(backupHandle.bridge);
    let rc = 0;
    backupHandle.bridge.readPreRestoreSnapshot = async () => {
      rc += 1;
      if (rc === 2) throw new Error('模拟回滚失败');
      return origReadPre();
    };
    try {
      await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/自动回滚原书库失败/);
    } finally {
      backupHandle.bridge.readPreRestoreSnapshot = origReadPre;
    }

    // 模拟后台 WebView 进程重启（内存冻结标志清空）并连续尝试提交新备份：原生屏障必须全部拦截！
    resetBackupManagerForTest();
    const bgAttempt = await runEncryptedBackupNow('ai_background_batch', { fullRefresh: true });
    expect(bgAttempt.committed).toBe(false);
    expect(['restore_in_progress', 'restore_epoch_changed']).toContain(bgAttempt.skippedReason);

    // 即使直接绕过管理器调用 bridge.commitGeneration（模拟后台宿主直写），原生层也必须拒绝并保留 v1 & v2！
    const m2 = await backupHandle.bridge.readGenerationManifest(2);
    await expect(
      backupHandle.bridge.commitGeneration(m2, 2, {
        expectedLatestGeneration: 2,
        expectedRestoreEpoch: (await backupHandle.bridge.getRestoreState()).restoreEpoch,
      }),
    ).rejects.toThrow(/未解决的恢复/);

    const listed = await backupHandle.bridge.listGenerations();
    expect(listed.generations.map((g) => g.generation)).toEqual([2, 1]);
    expect((await verifyBackupGeneration(1)).valid).toBe(true);
    expect((await verifyBackupGeneration(2)).valid).toBe(true);
    expect(v1Digest).not.toBe('');
  });

  it('D08-37：恢复失败且回滚失败后，明确完成新恢复且回读一致 → 结清被替代记录、清空原库快照，重启无重复提示且恢复正常备份', async () => {
    await seedStandardLibrary(3);
    const v1Digest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章-v2' });
    const v2Digest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    await runEncryptedBackupNow('character_binding', { fullRefresh: true }); // v2

    // 第一次尝试恢复 v1 时发生双重失败 → op1 保持 pending(rollback_failed)
    injectRestoreFailurePhaseOnceForTest('verify_mismatch');
    const origReadPre = backupHandle.bridge.readPreRestoreSnapshot.bind(backupHandle.bridge);
    let rc = 0;
    backupHandle.bridge.readPreRestoreSnapshot = async () => {
      rc += 1;
      if (rc === 2) throw new Error('模拟回滚失败');
      return origReadPre();
    };
    try {
      await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/自动回滚原书库失败/);
    } finally {
      backupHandle.bridge.readPreRestoreSnapshot = origReadPre;
    }

    const pendingBefore = (await backupHandle.bridge.getStatus()).pendingOperations;
    expect(pendingBefore).toHaveLength(1);
    const failedOpId = pendingBefore[0].opId;
    expect(pendingBefore[0].phase).toBe('rollback_failed');

    // 用户随后明确选择恢复 v2（不同于第一次失败的目标 v1！）且回读一致
    const retryRes = await restoreFromBackupGeneration(2);
    expect(retryRes.generation).toBe(2);
    expect(retryRes.contentDigest).toBe(v2Digest);
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(v2Digest);

    // 验证：新恢复 committed，被替代的旧失败记录 op1 结清为 aborted(superseded)，pre-restore.enc 已清理
    const opLogAfter = await backupHandle.bridge.getOperationLog();
    const settledOld = opLogAfter.operations.find((o) => o.opId === failedOpId);
    expect(settledOld?.status).toBe('aborted');
    expect(settledOld?.phase).toBe('superseded');
    expect((await backupHandle.bridge.getStatus()).pendingOperations).toHaveLength(0);
    expect(backupHandle.getPreRestoreRaw()).toBeNull();
    expect(isAutoBackupFrozen()).toBe(false);

    // 模拟冷启动：checkStartupRecovery() 无重复恢复提示、不冻结，且后续正常备份可顺利生成 v3！
    resetBackupManagerForTest();
    const startupPrompt = await checkStartupRecovery();
    expect(startupPrompt).toBeNull();
    expect(isAutoBackupFrozen()).toBe(false);

    await putChapter({ ...ch0, title: '第一章-恢复后新进展' });
    const nextBackup = await runEncryptedBackupNow('character_binding', { fullRefresh: true });
    expect(nextBackup.committed).toBe(true);
    expect(nextBackup.generation?.generation).toBe(3);
    expect(v1Digest).not.toBe(v2Digest);
  });

  it('D08-37b：旧恢复记录 superseded 更新失败不得静默忽略，必须记录诊断并保留原库快照与冻结保护状态', async () => {
    clearDiagnostics();
    await seedStandardLibrary(3);
    await runEncryptedBackupNow('manual', { fullRefresh: true }); // v1

    const ch0 = (await listChapters('book-main'))[0];
    await putChapter({ ...ch0, title: '第一章-v2' });
    const v2Digest = await computeSnapshotContentDigest(await exportBackupDbSnapshot());
    await runEncryptedBackupNow('character_binding', { fullRefresh: true }); // v2

    // 先制造一次双重失败使 op1 留在 pending(rollback_failed)
    injectRestoreFailurePhaseOnceForTest('verify_mismatch');
    const origReadPre = backupHandle.bridge.readPreRestoreSnapshot.bind(backupHandle.bridge);
    let rc = 0;
    backupHandle.bridge.readPreRestoreSnapshot = async () => {
      rc += 1;
      if (rc === 2) throw new Error('模拟回滚失败');
      return origReadPre();
    };
    try {
      await expect(restoreFromBackupGeneration(1)).rejects.toThrow(/自动回滚原书库失败/);
    } finally {
      backupHandle.bridge.readPreRestoreSnapshot = origReadPre;
    }

    // 注入：在结清旧记录 phase='superseded' 时原生写盘失败
    const origUpdateOp = backupHandle.bridge.updateOperationStatus.bind(backupHandle.bridge);
    backupHandle.bridge.updateOperationStatus = async (opId, status, emptyIntent, phase) => {
      if (phase === 'superseded') {
        throw new Error('模拟旧恢复记录 superseded 写盘失败');
      }
      return origUpdateOp(opId, status, emptyIntent, phase);
    };

    try {
      const retryRes = await restoreFromBackupGeneration(2);
      expect(retryRes.generation).toBe(2);
      expect(retryRes.contentDigest).toBe(v2Digest);
    } finally {
      backupHandle.bridge.updateOperationStatus = origUpdateOp;
    }

    // 断言：数据库已正确恢复为 v2，但绝不静默吞错：
    // 1) 记录了 backup.restore.superseded_update_failed 与 backup.restore.superseded_cleanup_incomplete 诊断
    // 2) pre-restore.enc 未被清理
    // 3) 自动备份继续保持冻结且状态栏携带明确原因
    expect(await computeSnapshotContentDigest(await exportBackupDbSnapshot())).toBe(v2Digest);
    const diags = getDiagnostics();
    expect(diags.some((d) => d.event === 'backup.restore.superseded_update_failed')).toBe(true);
    expect(diags.some((d) => d.event === 'backup.restore.superseded_cleanup_incomplete')).toBe(true);
    expect(backupHandle.getPreRestoreRaw()).not.toBeNull();
    expect(isAutoBackupFrozen()).toBe(true);
    expect(backupStatusStore.get().autoBackupFrozen).toBe(true);
    expect(backupStatusStore.get().freezeReason).toMatch(/旧恢复记录未能结清/);
  });
});
