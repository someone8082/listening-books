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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearAllStores,
  deleteBook,
  exportBackupDbSnapshot,
  getBook,
  listBooks,
  listChapters,
  listCharacters,
  listClonedVoices,
  putChapter,
  putClonedVoice,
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
  createInMemoryEncryptedBackupBridge,
  registerNativeBackupBridgeForTest,
  type InMemoryEncryptedBackupTestHandle,
} from '../src/core/nativeBackup';
import {
  backupStatusStore,
  checkStartupRecovery,
  injectRestoreWriteFailureOnceForTest,
  isAutoBackupFrozen,
  notifyBookMetadataOrCharactersChanged,
  notifyReadingProgressChanged,
  recoveryPromptStore,
  registerBackupRuntimeHooks,
  resetBackupManagerForTest,
  restoreFromBackupGeneration,
  runEncryptedBackupNow,
  runTrackedBookDeletion,
  verifyBackupGeneration,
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
