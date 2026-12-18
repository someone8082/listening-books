package cn.qinggu.tts.backup;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.crypto.SecretKey;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/**
 * 本地加密分片自动备份存储引擎 JVM (Robolectric) 单测：
 * 1) AES-256-GCM 密文落盘不含任何明文书名/正文/录音；
 * 2) 不可变双版本轮转、孤儿分片清理与未变更分片共享；
 * 3) 最新世代损坏时回退上一有效世代；
 * 4) 写入期间模拟进程中止不破坏既有有效版本且不残存 .tmp；
 * 5) 磁盘空间不足拒绝覆盖并保留既有有效版本；
 * 6) index.enc 损坏时自动扫描 gen-*.enc 重建有效列表；
 * 7) Keystore 不可用时明确保错且不破坏历史备份；
 * 8) 独立 recovery/pre-restore.enc 不挤占正式 2 个历史版本；
 * 9) 操作意图日志 pending → committed 与路径穿越拦截。
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class BackupStoreRobolectricTest {

    private File rootDir;
    private SecretKey testKey;
    private AtomicBoolean keyAvailable;
    private BackupStore store;

    @Before
    public void setUp() {
        Context context = ApplicationProvider.getApplicationContext();
        rootDir = new File(context.getFilesDir(), "backup_robo_test_" + System.nanoTime());
        deleteRecursively(rootDir);
        BackupStore.resetSingletonForTest();

        byte[] raw = new byte[32];
        new SecureRandom().nextBytes(raw);
        testKey = new SecretKeySpec(raw, "AES");
        keyAvailable = new AtomicBoolean(true);

        BackupCrypto crypto = new BackupCrypto(
            new BackupCrypto.KeyProvider() {
                @Override
                public SecretKey getOrCreateKey() throws BackupCrypto.KeystoreUnavailableException {
                    if (!keyAvailable.get()) {
                        throw new BackupCrypto.KeystoreUnavailableException("模拟 Keystore 不可用");
                    }
                    return testKey;
                }

                @Override
                public boolean usesKeyStoreGeneratedIv() {
                    return false;
                }
            }
        );
        store = BackupStore.createForTest(rootDir, crypto, 0L);
    }

    @After
    public void tearDown() {
        BackupStore.setFaultHooks(null);
        deleteRecursively(rootDir);
    }

    @Test
    public void encryptedStorageContainsNoPlaintextOnDisk() throws Exception {
        String secretTitle = "机密测试小说标题_PRIVATE";
        String secretLine = "这是一句绝不应明文出现在磁盘上的正文台词。";
        JSONObject manifest = writeSimpleGeneration(store, "book-1", secretTitle, secretLine, "voice-audio-secret-b64");
        JSONObject committed = store.commitGeneration(manifest, 2);
        assertEquals(1, committed.getInt("generation"));

        // 遍历 backup/ 下所有文件，确认无明文、无 .tmp
        assertNoPlaintextOrTmp(rootDir, secretTitle);
        assertNoPlaintextOrTmp(rootDir, secretLine);
        assertNoPlaintextOrTmp(rootDir, "voice-audio-secret-b64");

        JSONObject verified = store.verifyGeneration(1);
        assertTrue(verified.getBoolean("valid"));
        assertEquals(5, verified.getInt("verifiedChunks"));
    }

    @Test
    public void immutableRotationRetainsAtLeastTwoGenerationsAndGcsOldChunks() throws Exception {
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1"), 2);
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-1"), 2);
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书三", "内容3", "audio-3"), 2);

        JSONObject listed = store.listGenerations();
        JSONArray gens = listed.getJSONArray("generations");
        assertEquals(2, gens.length());
        assertEquals(3, gens.getJSONObject(0).getInt("generation"));
        assertEquals(2, gens.getJSONObject(1).getInt("generation"));

        assertFalse("最旧世代 gen-000001.enc 应被清理", new File(rootDir, "manifests/gen-000001.enc").exists());
        assertTrue(store.verifyGeneration(3).getBoolean("valid"));
        assertTrue(store.verifyGeneration(2).getBoolean("valid"));
    }

    @Test
    public void corruptLatestGenerationFallsBackToPreviousValid() throws Exception {
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1"), 2);
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2"), 2);

        // 破坏最新世代 gen-000002.enc
        File gen2 = new File(rootDir, "manifests/gen-000002.enc");
        try (FileOutputStream fos = new FileOutputStream(gen2)) {
            fos.write("corrupted-garbage-bytes".getBytes(StandardCharsets.UTF_8));
        }

        // 清掉 index 强制重扫，或直接调用 verifyGeneration
        assertFalse(store.verifyGeneration(2).getBoolean("valid"));
        assertTrue(store.verifyGeneration(1).getBoolean("valid"));

        // 删除 index.enc 后重扫应只返回有效世代 1 并报告 1 个损坏清单
        //noinspection ResultOfMethodCallIgnored
        new File(rootDir, "manifests/index.enc").delete();
        JSONObject listed = store.listGenerations();
        assertEquals(1, listed.getJSONArray("generations").length());
        assertEquals(1, listed.getJSONArray("generations").getJSONObject(0).getInt("generation"));
        assertEquals(1, listed.getInt("corruptManifestCount"));
    }

    @Test
    public void writeCrashMidCommitPreservesPreviousValidGeneration() throws Exception {
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1"), 2);
        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2");

        AtomicBoolean crashOnce = new AtomicBoolean(true);
        BackupStore.setFaultHooks(
            new BackupStore.FaultHooks() {
                @Override
                public boolean shouldFailKeystore() {
                    return false;
                }

                @Override
                public boolean shouldFailDiskSpace() {
                    return false;
                }

                @Override
                public boolean consumeWriteCrash() {
                    return crashOnce.getAndSet(false);
                }
            }
        );

        assertThrows(IOException.class, () -> store.commitGeneration(m2, 2));
        BackupStore.setFaultHooks(null);

        JSONObject listed = store.listGenerations();
        assertEquals(1, listed.getJSONArray("generations").length());
        assertEquals(1, listed.getJSONArray("generations").getJSONObject(0).getInt("generation"));
        assertTrue(store.verifyGeneration(1).getBoolean("valid"));
        assertFalse(new File(rootDir, "manifests/gen-000002.enc.tmp").exists());
    }

    @Test
    public void diskSpaceShortageRejectsWriteWithoutOverwritingPrevious() throws Exception {
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1"), 2);
        BackupStore.setFaultHooks(
            new BackupStore.FaultHooks() {
                @Override
                public boolean shouldFailKeystore() {
                    return false;
                }

                @Override
                public boolean shouldFailDiskSpace() {
                    return true;
                }

                @Override
                public boolean consumeWriteCrash() {
                    return false;
                }
            }
        );

        assertThrows(
            BackupStore.InsufficientSpaceException.class,
            () -> store.putChunk("books", "book-1/meta-new", "{}".getBytes(StandardCharsets.UTF_8), null)
        );
        BackupStore.setFaultHooks(null);
        assertTrue(store.verifyGeneration(1).getBoolean("valid"));
    }

    @Test
    public void corruptIndexTriggersRescanRediscovery() throws Exception {
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1"), 2);
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2"), 2);

        File idx = new File(rootDir, "manifests/index.enc");
        try (FileOutputStream fos = new FileOutputStream(idx)) {
            fos.write(new byte[] { 1, 2, 3, 4, 5 });
        }

        JSONObject listed = store.listGenerations();
        assertTrue(listed.getBoolean("rescanned"));
        assertEquals(2, listed.getJSONArray("generations").length());
        assertEquals(2, listed.getJSONArray("generations").getJSONObject(0).getInt("generation"));
        assertEquals(1, listed.getJSONArray("generations").getJSONObject(1).getInt("generation"));
    }

    @Test
    public void keystoreUnavailablePreservesHistoryAndReportsError() throws Exception {
        store.commitGeneration(writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1"), 2);
        File gen1 = new File(rootDir, "manifests/gen-000001.enc");
        byte[] beforeBytes = Files.readAllBytes(gen1.toPath());

        keyAvailable.set(false);
        assertThrows(
            BackupCrypto.KeystoreUnavailableException.class,
            () -> store.putChunk("books", "book-1/meta-fail", "{}".getBytes(StandardCharsets.UTF_8), null)
        );
        JSONObject status = store.getStatus();
        assertFalse(status.getBoolean("keystoreHealthy"));
        assertTrue(gen1.exists());
        assertTrue(Arrays.equals(beforeBytes, Files.readAllBytes(gen1.toPath())));

        keyAvailable.set(true);
        assertTrue(store.verifyGeneration(1).getBoolean("valid"));
    }

    @Test
    public void preRestoreSnapshotDoesNotEvictTwoValidGenerations() throws Exception {
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2);
        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2");
        store.commitGeneration(m2, 2);

        JSONObject pre = writeSimpleGeneration(store, "book-pre", "恢复前书", "内容pre", "audio-pre");
        store.savePreRestoreSnapshot(pre);

        assertNotNull(store.readPreRestoreSnapshot());
        JSONObject listed = store.listGenerations();
        assertEquals(2, listed.getJSONArray("generations").length());
        assertTrue(store.verifyGeneration(1).getBoolean("valid"));
        assertTrue(store.verifyGeneration(2).getBoolean("valid"));
    }

    @Test
    public void operationLogTracksPendingToCommittedAndRejectsPathTraversal() throws Exception {
        store.recordOperation("op-1", "delete_book", "book-1");
        JSONObject statusPending = store.getStatus();
        assertEquals(1, statusPending.getJSONArray("pendingOperations").length());
        assertFalse(statusPending.getBoolean("emptyLibraryIntent"));

        store.updateOperationStatus("op-1", "committed", Boolean.TRUE);
        JSONObject statusDone = store.getStatus();
        assertEquals(0, statusDone.getJSONArray("pendingOperations").length());
        assertTrue(statusDone.getBoolean("emptyLibraryIntent"));

        assertThrows(
            IOException.class,
            () -> store.putChunk("books", "../escape", "bad".getBytes(StandardCharsets.UTF_8), null)
        );
        List<String> existing = store.hasChunks("books", Collections.singletonList("../escape"));
        assertTrue(existing.isEmpty());
    }

    @Test
    public void rotationKeepsOlderRecoverableWhenMiddleVersionChunkCorrupt() throws Exception {
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2);

        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2");
        store.commitGeneration(m2, 2);
        // 破坏 v2 独有的章节分片（保持字节长度不变），但 v2 清单文件本身仍可读
        String v2ChKey = m2.getJSONArray("books").getJSONObject(0).getJSONArray("chapters").getJSONObject(0).getString("key");
        File v2ChFile = new File(rootDir, "books/" + v2ChKey + ".enc");
        byte[] origBytes = Files.readAllBytes(v2ChFile.toPath());
        origBytes[origBytes.length - 1] ^= (byte) 0xFF;
        try (FileOutputStream fos = new FileOutputStream(v2ChFile)) {
            fos.write(origBytes);
        }

        // 提交 v3：v2 分片已坏不算真正可恢复版本，因此必须保留 v1（确保仍有 v3 + v1 两个可完整恢复版本）
        JSONObject m3 = writeSimpleGeneration(store, "book-1", "书三", "内容3", "audio-3");
        store.commitGeneration(m3, 2);

        assertTrue("v3 必须可完整恢复", store.verifyGeneration(3).getBoolean("valid"));
        assertFalse("v2 分片已坏应判为不可恢复", store.verifyGeneration(2).getBoolean("valid"));
        assertTrue("v1 必须被保留且可完整恢复（不可被坏的 v2 挤掉）", store.verifyGeneration(1).getBoolean("valid"));
        JSONObject listed = store.listGenerations();
        JSONArray gens = listed.getJSONArray("generations");
        assertEquals(2, gens.length());
        assertEquals(3, gens.getJSONObject(0).getInt("generation"));
        assertEquals(1, gens.getJSONObject(1).getInt("generation"));
    }

    @Test
    public void corruptChunkIsRejectedByHasChunksAndHealedByPutChunk() throws Exception {
        byte[] content = "{\"id\":\"book-1:0\",\"text\":\"正文\"}".getBytes(StandardCharsets.UTF_8);
        String sha = store.putChunk("books", "book-1/ch-heal", content, null);

        // 不可变分片：拒绝用不同摘要覆盖合法分片
        assertThrows(
            BackupStore.ImmutableChunkConflictException.class,
            () -> store.putChunk("books", "book-1/ch-heal", "{\"other\":true}".getBytes(StandardCharsets.UTF_8), null)
        );

        // 破坏分片但保持文件长度不变
        File chunkFile = new File(rootDir, "books/book-1/ch-heal.enc");
        byte[] raw = Files.readAllBytes(chunkFile.toPath());
        raw[raw.length - 1] ^= (byte) 0x5A;
        try (FileOutputStream fos = new FileOutputStream(chunkFile)) {
            fos.write(raw);
        }

        // hasChunks 必须识别出密文已坏，返回空列表迫使前端重新上传自愈
        java.util.Map<String, String> hashes = Collections.singletonMap("book-1/ch-heal", sha);
        List<String> existing = store.hasChunks("books", Collections.singletonList("book-1/ch-heal"), hashes);
        assertTrue("损坏分片绝不能命中 hasChunks", existing.isEmpty());

        // 重新 putChunk 自愈并恢复可读
        assertEquals(sha, store.putChunk("books", "book-1/ch-heal", content, sha));
        assertEquals(1, store.hasChunks("books", Collections.singletonList("book-1/ch-heal"), hashes).size());
        assertTrue(Arrays.equals(content, store.readChunk("books", "book-1/ch-heal")));
    }

    @Test
    public void staleGenerationRejectedAndPreRestoreValidatesChunks() throws Exception {
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2, 0);
        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2");
        store.commitGeneration(m2, 2, 1);

        // 模拟另一 WebView 仍基于 v1 提交：必须拒绝并抛 StaleGenerationException
        JSONObject stale = writeSimpleGeneration(store, "book-1", "旧缓存书", "旧内容", "audio-1");
        assertThrows(BackupStore.StaleGenerationException.class, () -> store.commitGeneration(stale, 2, 1));

        // 恢复前快照若引用了损坏分片，savePreRestoreSnapshot 必须直接拒绝
        JSONObject pre = writeSimpleGeneration(store, "book-pre", "恢复前", "正文", "audio-pre");
        String chKey = pre.getJSONArray("books").getJSONObject(0).getJSONArray("chapters").getJSONObject(0).getString("key");
        File chFile = new File(rootDir, "books/" + chKey + ".enc");
        try (FileOutputStream fos = new FileOutputStream(chFile)) {
            fos.write("corrupted".getBytes(StandardCharsets.UTF_8));
        }
        assertThrows(IOException.class, () -> store.savePreRestoreSnapshot(pre));
    }

    @Test
    public void nativeMissingGuardBlocksUnexpectedLossAndAllowsIntentionalRestore() throws Exception {
        // v1: 仅包含 book-a + voice v1
        JSONObject m1 = writeMultiBookGeneration(
            store,
            new String[] { "book-a" },
            new String[] { "书A" },
            new String[] { "v1" },
            "v1-text"
        );
        store.commitGeneration(m1, 2);

        // v2: 包含 book-a + book-b 及 voice v1 + v2
        JSONObject m2 = writeMultiBookGeneration(
            store,
            new String[] { "book-a", "book-b" },
            new String[] { "书A", "书B" },
            new String[] { "v1", "v2" },
            "v2-text"
        );
        store.commitGeneration(m2, 2);

        // D08-27：模拟后台解析期间 book-a 意外消失（无 delete_book 意图），连续尝试提交仅含 book-b 的备份均必须被原生层拦截
        for (int i = 0; i < 3; i++) {
            JSONObject onlyB = writeMultiBookGeneration(
                store,
                new String[] { "book-b" },
                new String[] { "书B" },
                new String[] { "v1", "v2" },
                "bg-only-b-" + i
            );
            assertThrows(
                BackupStore.UnexpectedDataLossException.class,
                () -> store.commitGeneration(onlyB, 2, null, null, false)
            );
        }
        // 包含 book-a + book-b 的 v2 必须毫发无损，绝未被轮转淘汰
        assertTrue(store.verifyGeneration(2).getBoolean("valid"));
        assertEquals(2, store.listGenerations().getJSONArray("generations").length());

        // 音色意外消失同样被原生拦截
        JSONObject missingVoice = writeMultiBookGeneration(
            store,
            new String[] { "book-a", "book-b" },
            new String[] { "书A", "书B" },
            new String[] { "v1" },
            "missing-v2"
        );
        assertThrows(
            BackupStore.UnexpectedDataLossException.class,
            () -> store.commitGeneration(missingVoice, 2, null, null, false)
        );

        // D08-34：用户主动从 A+B 恢复至仅含 A 的 v1（记录已提交的 restore_generation 意图）
        JSONObject extra = new JSONObject();
        extra.put("targetGeneration", 1);
        extra.put("targetBookIds", new JSONArray().put("book-a"));
        extra.put("targetVoiceIds", new JSONArray().put("v1"));
        store.recordOperation("restore-to-v1", "restore_generation", "1", extra);
        store.updateOperationStatus("restore-to-v1", "committed", null, "committed");

        // 恢复后继续正常备份（仅含 book-a + v1）：必须允许提交且不误报 book-b / v2 意外丢失
        JSONObject m3AfterRestore = writeMultiBookGeneration(
            store,
            new String[] { "book-a" },
            new String[] { "书A-恢复后更新" },
            new String[] { "v1" },
            "after-restore-v3"
        );
        JSONObject committed3 = store.commitGeneration(m3AfterRestore, 2, 2, store.getRestoreEpoch(), false);
        assertEquals(3, committed3.getInt("generation"));
        assertTrue(store.verifyGeneration(3).getBoolean("valid"));
    }

    @Test
    public void restoreBarrierRejectsInFlightCommitDuringAndAfterRestore() throws Exception {
        // D08-32：后台备份开始时记录 restoreEpoch=0
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2, 0, 0L, false);
        long epochBefore = store.getRestoreEpoch();
        assertEquals(0L, epochBefore);

        JSONObject bgStale = writeSimpleGeneration(store, "book-1", "后台旧计算", "旧正文", "audio-1");

        // 恢复开始：恢复期间禁止普通备份提交
        long epochDuring = store.beginRestore();
        assertEquals(1L, epochDuring);
        assertThrows(
            BackupStore.RestoreBarrierException.class,
            () -> store.commitGeneration(bgStale, 2, 1, epochBefore, false)
        );

        // 恢复完成：即使 restoreInProgress=false，恢复纪元已推进到 1，旧 epoch=0 的后台提交仍必须被拒绝
        store.endRestore();
        assertThrows(
            BackupStore.RestoreBarrierException.class,
            () -> store.commitGeneration(bgStale, 2, 1, epochBefore, false)
        );
        assertEquals(1, store.listGenerations().getJSONArray("generations").length());

        // 使用最新 restoreEpoch=1 重新提交则成功
        JSONObject fresh = writeSimpleGeneration(store, "book-1", "恢复后新备份", "新正文", "audio-2");
        JSONObject committed2 = store.commitGeneration(fresh, 2, 1, epochDuring, false);
        assertEquals(2, committed2.getInt("generation"));
    }

    @Test
    public void corruptV2AndLostIndexRescanAllowsV3AndKeepsV1Recoverable() throws Exception {
        // D08-33 + P2-1：v1 完整、v2 分片损坏且索引丢失 → 重扫区分 latestAllocatedGeneration(2) 与 latestRecoverableGeneration(1)
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2);
        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2");
        store.commitGeneration(m2, 2);

        String v2ChKey = m2.getJSONArray("books").getJSONObject(0).getJSONArray("chapters").getJSONObject(0).getString("key");
        File v2ChFile = new File(rootDir, "books/" + v2ChKey + ".enc");
        byte[] origBytes = Files.readAllBytes(v2ChFile.toPath());
        origBytes[origBytes.length - 1] ^= (byte) 0xFF;
        try (FileOutputStream fos = new FileOutputStream(v2ChFile)) {
            fos.write(origBytes);
        }
        //noinspection ResultOfMethodCallIgnored
        new File(rootDir, "manifests/index.enc").delete();

        JSONObject listed = store.listGenerations();
        assertTrue(listed.getBoolean("rescanned"));
        assertEquals(2, listed.getInt("latestAllocatedGeneration"));
        assertEquals(1, listed.getInt("latestRecoverableGeneration"));
        assertEquals(1, listed.getJSONArray("generations").length());
        assertEquals(1, listed.getJSONArray("generations").getJSONObject(0).getInt("generation"));

        // 用 latestAllocatedGeneration(=2) 直接提交 v3：绝不触发持续 STALE_GENERATION 冲突，且保留 v1 可恢复
        JSONObject m3 = writeSimpleGeneration(store, "book-1", "书三", "内容3", "audio-3");
        JSONObject committed3 = store.commitGeneration(m3, 2, listed.getInt("latestAllocatedGeneration"), 0L, false);
        assertEquals(3, committed3.getInt("generation"));
        assertTrue("v3 必须可完整恢复", store.verifyGeneration(3).getBoolean("valid"));
        assertTrue("v1 必须仍可完整恢复", store.verifyGeneration(1).getBoolean("valid"));
    }

    @Test
    public void pluginExtractOptionalLongHandlesJsonIntegersAndLongs() throws Exception {
        // 回归：Capacitor/org.json 将 0、1 等小整数解析为 Integer，extractOptionalLong 绝不能返回 null
        JSONObject smallInt = new JSONObject("{\"expectedRestoreEpoch\":0}");
        assertEquals(Long.valueOf(0L), NativeBackupPlugin.extractOptionalLong(smallInt, "expectedRestoreEpoch"));
        JSONObject oneInt = new JSONObject("{\"expectedRestoreEpoch\":1}");
        assertEquals(Long.valueOf(1L), NativeBackupPlugin.extractOptionalLong(oneInt, "expectedRestoreEpoch"));
        JSONObject bigLong = new JSONObject("{\"expectedRestoreEpoch\":3000000000}");
        assertEquals(
            Long.valueOf(3000000000L),
            NativeBackupPlugin.extractOptionalLong(bigLong, "expectedRestoreEpoch")
        );
        JSONObject missing = new JSONObject("{}");
        assertEquals(null, NativeBackupPlugin.extractOptionalLong(missing, "expectedRestoreEpoch"));
    }

    @Test
    public void pendingRestoreProtectsPreRestoreSnapshotAndBlocksBackgroundRotation() throws Exception {
        // M0-3 原生契约：挂起 restore_generation 期间禁止覆写唯一 pre-restore.enc 且拦截后台提交与轮转
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2);
        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-2");
        store.commitGeneration(m2, 2);

        JSONObject origPre = writeSimpleGeneration(store, "book-orig", "原库", "原库正文", "audio-orig");
        store.savePreRestoreSnapshot(origPre);
        String origPreDigest = origPre.getString("contentDigest");

        // 记录未解决的 pending(rollback_failed) 恢复记录
        JSONObject extra = new JSONObject();
        extra.put("phase", "rollback_failed");
        extra.put("targetGeneration", 1);
        store.recordOperation("op-restore-fail", "restore_generation", "1", extra);

        // 1) 再次 savePreRestoreSnapshot 必须被拒绝，唯一原库快照保持不变
        JSONObject overwritePre = writeSimpleGeneration(store, "book-bad", "坏快照", "坏正文", "audio-bad");
        assertThrows(IOException.class, () -> store.savePreRestoreSnapshot(overwritePre));
        assertEquals(origPreDigest, store.readPreRestoreSnapshot().getString("contentDigest"));

        // 2) 挂起恢复期间后台提交必须被原生屏障拒绝，绝不轮转淘汰 v1/v2
        JSONObject m3 = writeSimpleGeneration(store, "book-1", "书三", "内容3", "audio-3");
        assertThrows(
            BackupStore.RestoreBarrierException.class,
            () -> store.commitGeneration(m3, 2, 2, store.getRestoreEpoch(), false)
        );
        assertEquals(2, store.listGenerations().getJSONArray("generations").length());
        assertTrue(store.verifyGeneration(1).getBoolean("valid"));
        assertTrue(store.verifyGeneration(2).getBoolean("valid"));

        // 3) 结清被替代记录后，恢复正常提交
        store.updateOperationStatus("op-restore-fail", "aborted", null, "superseded");
        store.clearPreRestoreSnapshot();
        JSONObject committed3 = store.commitGeneration(m3, 2, 2, store.getRestoreEpoch(), false);
        assertEquals(3, committed3.getInt("generation"));
    }

    @Test
    public void perfMetricsAndCipherCacheAvoidRedundantDecryptsWhileCatchingBitFlips() throws Exception {
        // RC2：验证单次提交仅扫描 1 次历史清单、未变分片命中密码学密文指纹缓存且任意 1 比特篡改立即被拒
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        store.commitGeneration(m1, 2);

        JSONObject m2 = writeSimpleGeneration(store, "book-1", "书二", "内容2", "audio-1");
        store.commitGeneration(m2, 2);

        JSONObject metrics = store.getPerfMetrics();
        assertEquals(2L, metrics.getLong("commitCount"));
        // 每次提交仅做 1 次 scanManifestsLocked（原先每次提交做 3 次全量扫描）
        assertEquals(2L, metrics.getLong("scanManifestsCount"));
        assertTrue("未变化分片应命中密码学密文指纹缓存", metrics.getLong("cipherCacheHits") > 0L);
        assertTrue(metrics.has("crypto"));
        assertTrue(metrics.getJSONObject("crypto").getLong("sha256Count") > 0L);

        // 保持文件长度不变，仅翻转 1 比特：密文指纹缓存必须立刻失配并识别损坏！
        String chKey = m2.getJSONArray("books").getJSONObject(0).getJSONArray("chapters").getJSONObject(0).getString("key");
        File chFile = new File(rootDir, "books/" + chKey + ".enc");
        byte[] raw = Files.readAllBytes(chFile.toPath());
        raw[raw.length - 1] ^= 0x01;
        try (FileOutputStream fos = new FileOutputStream(chFile)) {
            fos.write(raw);
        }
        List<String> okKeys = store.hasChunks("books", Collections.singletonList(chKey));
        assertTrue("翻转 1 比特后绝不能误命中密文指纹缓存", okKeys.isEmpty());
    }

    @Test
    public void annotationWorkerAsyncBackupDispatchSupportsFullRoundTripAndErrorCodes() throws Exception {
        // RC2：验证 AnnotationWorker.executeBackupAsyncCommand 异步命令分发与错误码映射
        java.lang.reflect.Method dispatch = Class
            .forName("cn.qinggu.tts.AnnotationWorker")
            .getDeclaredMethod("executeBackupAsyncCommand", BackupStore.class, String.class, String.class, String.class);
        dispatch.setAccessible(true);

        String statusRaw = (String) dispatch.invoke(null, store, "req-1", "getStatus", "{}");
        JSONObject statusResp = new JSONObject(statusRaw);
        assertTrue(statusResp.getBoolean("ok"));
        assertEquals("req-1", statusResp.getString("requestId"));
        assertTrue(statusResp.getJSONObject("data").getBoolean("available"));

        JSONObject putPayload = new JSONObject()
            .put("category", "progress")
            .put("key", "prog-async-1")
            .put("text", "[]");
        String putRaw = (String) dispatch.invoke(null, store, "req-2", "putChunk", putPayload.toString());
        JSONObject putResp = new JSONObject(putRaw);
        assertTrue(putResp.getBoolean("ok"));
        String sha = putResp.getJSONObject("data").getString("sha256");

        JSONObject hasPayload = new JSONObject()
            .put("category", "progress")
            .put("keys", new JSONArray().put("prog-async-1"))
            .put("expectedHashes", new JSONObject().put("prog-async-1", sha));
        String hasRaw = (String) dispatch.invoke(null, store, "req-3", "hasChunks", hasPayload.toString());
        JSONObject hasResp = new JSONObject(hasRaw);
        assertTrue(hasResp.getBoolean("ok"));
        assertEquals(1, hasResp.getJSONObject("data").getJSONArray("existingKeys").length());

        // 恢复屏障下提交必须透传 RESTORE_BARRIER 错误码
        store.beginRestore();
        JSONObject m1 = writeSimpleGeneration(store, "book-1", "书一", "内容1", "audio-1");
        JSONObject commitPayload = new JSONObject()
            .put("manifest", m1)
            .put("retainCount", 2)
            .put("expectedLatestGeneration", 0)
            .put("expectedRestoreEpoch", 0L);
        String commitRaw = (String) dispatch.invoke(null, store, "req-4", "commitGeneration", commitPayload.toString());
        JSONObject commitResp = new JSONObject(commitRaw);
        assertFalse(commitResp.getBoolean("ok"));
        assertEquals("RESTORE_BARRIER", commitResp.getString("code"));
        store.endRestore();
    }

    // ---- helpers ----

    private JSONObject writeMultiBookGeneration(
        BackupStore targetStore,
        String[] bookIds,
        String[] titles,
        String[] voiceIds,
        String salt
    ) throws Exception {
        JSONArray booksArr = new JSONArray();
        JSONArray titlesArr = new JSONArray();
        StringBuilder digestSeed = new StringBuilder(salt);
        for (int i = 0; i < bookIds.length; i++) {
            String bookId = bookIds[i];
            String title = titles[i];
            byte[] metaBytes = ("{\"id\":\"" + bookId + "\",\"title\":\"" + title + "\"}").getBytes(StandardCharsets.UTF_8);
            String metaKey = bookId + "/meta-" + shortHash(metaBytes);
            String metaSha = targetStore.putChunk("books", metaKey, metaBytes, null);

            byte[] chBytes = ("{\"id\":\"" + bookId + ":0\",\"text\":\"" + salt + "-" + bookId + "\"}").getBytes(StandardCharsets.UTF_8);
            String chKey = bookId + "/ch0-" + shortHash(chBytes);
            String chSha = targetStore.putChunk("books", chKey, chBytes, null);

            byte[] charsBytes = "[{\"id\":\"narrator\"}]".getBytes(StandardCharsets.UTF_8);
            String charsKey = bookId + "/chars-" + shortHash(charsBytes);
            String charsSha = targetStore.putChunk("books", charsKey, charsBytes, null);

            JSONObject bookRef = new JSONObject();
            bookRef.put("bookId", bookId);
            bookRef.put("meta", refObj(metaKey, metaSha));
            bookRef.put("characters", refObj(charsKey, charsSha));
            bookRef.put("chapters", new JSONArray().put(refObj(chKey, chSha)));
            booksArr.put(bookRef);
            titlesArr.put(title);
            digestSeed.append(bookId).append(title);
        }

        JSONArray voiceMetas = new JSONArray();
        JSONArray audioBlobs = new JSONArray();
        for (String vid : voiceIds) {
            byte[] audioBytes = ("audio-" + vid).getBytes(StandardCharsets.UTF_8);
            String audioKey = "audio-" + shortHash(audioBytes);
            String audioSha = targetStore.putChunk("voices", audioKey, audioBytes, null);
            voiceMetas.put(new JSONObject().put("id", vid).put("name", vid).put("audioChunkKey", audioKey));
            audioBlobs.put(refObj(audioKey, audioSha));
            digestSeed.append(vid);
        }
        byte[] voiceMetaBytes = voiceMetas.toString().getBytes(StandardCharsets.UTF_8);
        String voiceMetaKey = "meta-" + shortHash(voiceMetaBytes);
        String voiceMetaSha = targetStore.putChunk("voices", voiceMetaKey, voiceMetaBytes, null);

        JSONObject voicesObj = new JSONObject();
        voicesObj.put("meta", refObj(voiceMetaKey, voiceMetaSha));
        voicesObj.put("audioBlobs", audioBlobs);

        JSONObject summary = new JSONObject();
        summary.put("bookCount", bookIds.length);
        summary.put("chapterCount", bookIds.length);
        summary.put("characterCount", bookIds.length);
        summary.put("clonedVoiceCount", voiceIds.length);
        summary.put("aiHistoryCount", 0);
        summary.put("totalLines", bookIds.length);
        summary.put("totalChars", salt.length() * Math.max(1, bookIds.length));
        summary.put("bookTitles", titlesArr);

        JSONObject manifest = new JSONObject();
        manifest.put("schemaVersion", 1);
        manifest.put("createdAt", System.currentTimeMillis());
        manifest.put("reason", "test");
        manifest.put("contentDigest", BackupCrypto.sha256Hex(digestSeed.toString().getBytes(StandardCharsets.UTF_8)));
        manifest.put("emptyLibraryIntent", false);
        manifest.put("summary", summary);
        manifest.put("books", booksArr);
        manifest.put("voices", voicesObj);
        return manifest;
    }

    private JSONObject writeSimpleGeneration(
        BackupStore targetStore,
        String bookId,
        String title,
        String lineText,
        String voiceAudio
    ) throws Exception {
        byte[] metaBytes = ("{\"id\":\"" + bookId + "\",\"title\":\"" + title + "\"}").getBytes(StandardCharsets.UTF_8);
        String metaSha = targetStore.putChunk("books", bookId + "/meta-" + shortHash(metaBytes), metaBytes, null);

        byte[] chBytes = ("{\"id\":\"" + bookId + ":0\",\"text\":\"" + lineText + "\"}").getBytes(StandardCharsets.UTF_8);
        String chSha = targetStore.putChunk("books", bookId + "/ch0-" + shortHash(chBytes), chBytes, null);

        byte[] charsBytes = "[{\"id\":\"narrator\"}]".getBytes(StandardCharsets.UTF_8);
        String charsSha = targetStore.putChunk("books", bookId + "/chars-" + shortHash(charsBytes), charsBytes, null);

        byte[] voiceMetaBytes = "[{\"id\":\"v1\"}]".getBytes(StandardCharsets.UTF_8);
        String voiceMetaSha = targetStore.putChunk("voices", "meta-" + shortHash(voiceMetaBytes), voiceMetaBytes, null);

        byte[] voiceAudioBytes = voiceAudio.getBytes(StandardCharsets.UTF_8);
        String voiceAudioSha = targetStore.putChunk("voices", "audio-" + shortHash(voiceAudioBytes), voiceAudioBytes, null);

        JSONObject bookRef = new JSONObject();
        bookRef.put("bookId", bookId);
        bookRef.put("meta", refObj(bookId + "/meta-" + shortHash(metaBytes), metaSha));
        bookRef.put("characters", refObj(bookId + "/chars-" + shortHash(charsBytes), charsSha));
        bookRef.put("chapters", new JSONArray().put(refObj(bookId + "/ch0-" + shortHash(chBytes), chSha)));

        JSONObject voicesObj = new JSONObject();
        voicesObj.put("meta", refObj("meta-" + shortHash(voiceMetaBytes), voiceMetaSha));
        voicesObj.put("audioBlobs", new JSONArray().put(refObj("audio-" + shortHash(voiceAudioBytes), voiceAudioSha)));

        JSONObject summary = new JSONObject();
        summary.put("bookCount", 1);
        summary.put("chapterCount", 1);
        summary.put("characterCount", 1);
        summary.put("clonedVoiceCount", 1);
        summary.put("aiHistoryCount", 0);
        summary.put("totalLines", 1);
        summary.put("totalChars", lineText.length());
        summary.put("bookTitles", new JSONArray().put(title));

        JSONObject manifest = new JSONObject();
        manifest.put("schemaVersion", 1);
        manifest.put("createdAt", System.currentTimeMillis());
        manifest.put("reason", "test");
        manifest.put("contentDigest", BackupCrypto.sha256Hex((bookId + title + lineText + voiceAudio).getBytes(StandardCharsets.UTF_8)));
        manifest.put("emptyLibraryIntent", false);
        manifest.put("summary", summary);
        manifest.put("books", new JSONArray().put(bookRef));
        manifest.put("voices", voicesObj);
        return manifest;
    }

    private static JSONObject refObj(String key, String sha) throws Exception {
        return new JSONObject().put("key", key).put("sha256", sha);
    }

    private static String shortHash(byte[] data) {
        return BackupCrypto.sha256Hex(data).substring(0, 16);
    }

    private static void assertNoPlaintextOrTmp(File dir, String needle) throws Exception {
        File[] children = dir.listFiles();
        if (children == null) return;
        byte[] needleBytes = needle.getBytes(StandardCharsets.UTF_8);
        for (File c : children) {
            if (c.isDirectory()) {
                assertNoPlaintextOrTmp(c, needle);
            } else {
                assertFalse("不应残留 .tmp 文件: " + c.getName(), c.getName().endsWith(".tmp"));
                byte[] bytes = Files.readAllBytes(c.toPath());
                assertFalse("加密文件不应包含明文内容: " + c.getName(), containsBytes(bytes, needleBytes));
            }
        }
    }

    private static boolean containsBytes(byte[] haystack, byte[] needle) {
        if (needle.length == 0 || haystack.length < needle.length) return false;
        outer:
        for (int i = 0; i <= haystack.length - needle.length; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) continue outer;
            }
            return true;
        }
        return false;
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteRecursively(child);
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
