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

    // ---- helpers ----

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
