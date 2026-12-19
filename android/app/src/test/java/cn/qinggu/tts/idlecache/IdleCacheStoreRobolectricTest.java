package cn.qinggu.tts.idlecache;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/**
 * 原生空闲缓存队列的 JVM(Robolectric) 单测：
 * 1) legacy 旧队列跨端点追加时按【旧端点】迁移；2) 双端点各用各的 Key（真实 resume，A→完成→B）；
 * 3) 写盘被打断后从 .bak 恢复；4) 收尾并发追加保持未完成；5) manualStop 清 Key/删样本/拒恢复；
 * 6) reconcile 把 running 降级 retry_wait 并保留已完成段；7) 写盘失败不删参考音频。
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class IdleCacheStoreRobolectricTest {

    private static final String BOOK_ID = "book-robo";
    private static final String ENDPOINT_A = "https://a.example.com/v1";
    private static final String ENDPOINT_B = "https://b.example.com/v1";

    private Context context;
    private File cacheDir;
    private File stateFile;
    private File stateBackup;
    private File voicesDir;

    @Before
    public void setUp() {
        context = ApplicationProvider.getApplicationContext();
        cacheDir = new File(context.getFilesDir(), "idle_cache");
        deleteRecursively(cacheDir);
        IdleCacheStore.resetSingletonForTest();
        NativeAudioCacheStore.resetSingletonForTest();
        stateFile = new File(cacheDir, "state.json");
        stateBackup = new File(cacheDir, "state.json.bak");
        voicesDir = new File(cacheDir, "voices");
    }

    @After
    public void tearDown() {
        // 防御：确保目录可写回
        if (cacheDir != null) {
            //noinspection ResultOfMethodCallIgnored
            cacheDir.setWritable(true, false);
        }
    }

    @Test
    public void legacyQueueMigratesToOldEndpointOnCrossEndpointAppend() throws Exception {
        writeState(legacyState(BOOK_ID, ENDPOINT_A, "key-A"));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c2", "第二章", 1, 1, "fedcba9876543210", false, "")); // endpoint 缺省，应回退本批 B
        store.enqueueChapters(BOOK_ID, "测试书", chapters, mimo(ENDPOINT_B, "key-B"), null);

        JSONObject state = readState();
        JSONObject configs = state.getJSONObject("configs");
        assertEquals("key-A", configs.getJSONObject(ENDPOINT_A).getString("apiKey"));
        assertEquals("key-B", configs.getJSONObject(ENDPOINT_B).getString("apiKey"));
        assertEquals("paused", state.getString("status"));
        JSONObject oldSeg = state.getJSONArray("chapters").getJSONObject(0).getJSONArray("segments").getJSONObject(0);
        assertEquals("旧段必须仍绑定旧端点 A", ENDPOINT_A, oldSeg.getString("endpoint"));
        JSONObject newSeg = state.getJSONArray("chapters").getJSONObject(1).getJSONArray("segments").getJSONObject(0);
        assertEquals("缺省 endpoint 的新段应回退为 B", ENDPOINT_B, newSeg.getString("endpoint"));
    }

    @Test
    public void twoEndpointsResolveOwnCredentials() throws Exception {
        writeState(legacyState(BOOK_ID, ENDPOINT_A, "key-A"));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c2", "第二章", 1, 1, "fedcba9876543210", false, ""));
        store.enqueueChapters(BOOK_ID, "测试书", chapters, mimo(ENDPOINT_B, "key-B"), null);

        // 真实 resume（不手改磁盘）解除等待态并允许领取
        store.resume(mimo(ENDPOINT_B, "key-B"), null);

        IdleCacheStore.NextSegmentTask first = store.claimNextPendingSegment();
        assertNotNull("应能领取旧段 A", first);
        assertEquals("key-A", first.mimo.optString("apiKey", ""));
        assertTrue(first.endpoint != null && first.endpoint.contains("a.example.com"));

        store.markSegmentCompleted("c1", "0123456789abcdef", false);

        IdleCacheStore.NextSegmentTask second = store.claimNextPendingSegment();
        assertNotNull("完成 A 后应领取新段 B", second);
        assertEquals("key-B", second.mimo.optString("apiKey", ""));
        assertTrue(second.endpoint != null && second.endpoint.contains("b.example.com"));
    }

    @Test
    public void stateRecoversFromBakWhenBaseTruncated() throws Exception {
        String validJson = legacyState(BOOK_ID, ENDPOINT_A, "key-A").toString();
        writeText(stateFile, "{ this is a truncated half-written file");
        writeText(stateBackup, validJson);

        IdleCacheStore.resetSingletonForTest();
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONObject snapshot = store.reconcileWithWorkerState(false);
        assertNotNull("应从 .bak 恢复出上一份有效队列", snapshot);
        assertEquals(BOOK_ID, snapshot.getString("bookId"));
    }

    @Test
    public void finishIfDrainedStaysPendingWhenNewChapterAppended() throws Exception {
        writeState(runningState(BOOK_ID, ENDPOINT_A, "key-A", true));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c2", "第二章", 1, 1, "fedcba9876543210", false, ""));
        store.enqueueChapters(BOOK_ID, "测试书", chapters, mimo(ENDPOINT_A, "key-A"), null);

        IdleCacheStore.FinishOutcome outcome = store.finishIfDrained();
        assertFalse("追加后仍应保持未完成", outcome.finished);
    }

    @Test
    public void exportOwnerGuardsLateCompletionAndManualStop() throws Exception {
        writeState(runningState(BOOK_ID, ENDPOINT_A, "key-A", false));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        store.pause(false, "export", "first");
        assertTrue(store.isPaused());
        assertTrue(store.markRetryWait("late worker") == null);
        assertTrue(store.resume(null, null, "stale") == null);
        assertTrue(store.isPaused());
        assertEquals("running", store.resume(null, null, "first").getString("status"));
        store.pause(false, "export", "second");
        store.manualStop(BOOK_ID);
        assertTrue(store.resume(null, null, "second") == null);
        assertTrue(store.isManualStopped());
    }

    @Test
    public void manualStopStripsKeysDeletesRefsAndRejectsResume() throws Exception {
        writeState(runningState(BOOK_ID, ENDPOINT_A, "key-A", false));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        //noinspection ResultOfMethodCallIgnored
        voicesDir.mkdirs();
        File ref = new File(voicesDir, "sample.ref");
        writeText(ref, "voice-bytes");

        store.manualStop(null);

        JSONObject state = readState();
        assertFalse("终态应剥离 mimo.apiKey", state.getJSONObject("mimo").has("apiKey"));
        File[] left = voicesDir.listFiles();
        assertTrue("终态应删除参考音频", left == null || left.length == 0);
        assertThrows(IllegalStateException.class, () -> store.resume(mimo(ENDPOINT_A, "key-A"), null));
    }

    @Test
    public void reconcileDegradesRunningToRetryWaitPreservingDone() throws Exception {
        // running 队列：c1 已完成、c2 未完成
        JSONObject state = runningState(BOOK_ID, ENDPOINT_A, "key-A", true);
        JSONArray chapters = state.getJSONArray("chapters");
        chapters.put(chapterJson("c2", "第二章", 1, 1, "fedcba9876543210", false, ""));
        writeState(state);

        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONObject snapshot = store.reconcileWithWorkerState(false);
        assertNotNull(snapshot);
        assertEquals("error", snapshot.getString("status"));
        assertEquals("retry_wait", snapshot.getString("phase"));
        assertTrue(snapshot.getBoolean("recoverable"));
        // 已完成段保留（ready>0）
        assertTrue(snapshot.getInt("ready") >= 1);
    }

    @Test
    public void writeFailureKeepsVoiceRefs() throws Exception {
        writeState(runningState(BOOK_ID, ENDPOINT_A, "key-A", true));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        //noinspection ResultOfMethodCallIgnored
        voicesDir.mkdirs();
        File ref = new File(voicesDir, "sample.ref");
        writeText(ref, "voice-bytes");

        boolean locked = cacheDir.setWritable(false, false) && !cacheDir.canWrite();
        Assume.assumeTrue("需可写目录权限控制（Linux CI）", locked);
        try {
            boolean threw = false;
            try {
                store.finishIfDrained();
            } catch (Exception e) {
                threw = true;
            }
            assertTrue("写盘失败应抛异常", threw);
            assertTrue("写盘失败不得删除参考音频", ref.exists());
        } finally {
            //noinspection ResultOfMethodCallIgnored
            cacheDir.setWritable(true, false);
        }
    }

    @Test
    public void diagnosticsRingKeepsAtMostForty() throws Exception {
        for (int i = 0; i < 45; i++) {
            IdleCacheDiagnostics.record(context, "evt" + i, "detail-" + i);
        }
        JSONArray arr = IdleCacheDiagnostics.snapshot(context);
        assertEquals("诊断环应恰好保留最近 40 条", 40, arr.length());
        assertEquals("evt5", arr.getJSONObject(0).getString("event"));
        assertEquals("evt44", arr.getJSONObject(arr.length() - 1).getString("event"));
    }

    @Test
    public void claimSkipsSegmentsAlreadyPresentInNativeAudioStore() throws Exception {
        writeState(runningState(BOOK_ID, ENDPOINT_A, "key-A", false));
        String cacheKey = "0123456789abcdef";
        assertTrue("cache key must satisfy the 16-hex production key rule", NativeAudioCacheStore.isValidKey(cacheKey));
        byte[] wav = tinyWav();
        NativeAudioCacheStore audioStore = NativeAudioCacheStore.getInstance(context);
        audioStore.put(cacheKey, BOOK_ID, "audio/wav", wav);
        NativeAudioCacheStore.AudioRecord record = audioStore.read(cacheKey);
        assertNotNull("native audio record should exist and be readable", record);
        assertEquals(wav.length, record.bytes.length);
        assertEquals("audio/wav", record.mimeType);

        IdleCacheStore store = IdleCacheStore.getInstance(context);
        IdleCacheStore.NextSegmentTask task = store.claimNextPendingSegment();
        assertTrue("native-cached segment must not be claimed again", task == null);
        JSONObject state = readState();
        assertEquals("done", state.getJSONArray("chapters").getJSONObject(0).getString("state"));
    }

    // ---- helpers ----

    private JSONObject mimo(String baseUrl, String apiKey) throws Exception {
        JSONObject m = new JSONObject();
        m.put("baseUrl", baseUrl);
        m.put("endpoint", baseUrl);
        m.put("authHeader", "api-key");
        m.put("apiKey", apiKey);
        m.put("minIntervalMs", 2000);
        m.put("cloneMinIntervalMs", 4000);
        m.put("rateLimitCooldownSec", 60);
        return m;
    }

    private JSONObject chapterJson(
        String id, String title, int index, int lineCount, String cacheKey, boolean done, String endpoint
    ) throws Exception {
        JSONObject ch = new JSONObject();
        ch.put("chapterId", id);
        ch.put("chapterIndex", index);
        ch.put("title", title);
        ch.put("totalLines", lineCount);
        ch.put("cacheableLines", lineCount);
        ch.put("offlineLines", 0);
        JSONArray segs = new JSONArray();
        JSONObject seg = new JSONObject();
        seg.put("cacheKey", cacheKey);
        seg.put("lineCount", lineCount);
        seg.put("mode", "mimo_preset");
        seg.put("model", "mimo-v2.5-tts");
        seg.put("format", "mp3");
        if (endpoint != null && !endpoint.isEmpty()) {
            seg.put("endpoint", endpoint);
        }
        seg.put("presetVoice", "白桦");
        seg.put("voiceRefId", "");
        JSONArray msgs = new JSONArray();
        JSONObject msg = new JSONObject();
        msg.put("role", "user");
        msg.put("content", "测试文本");
        msgs.put(msg);
        seg.put("messages", msgs);
        seg.put("done", done);
        seg.put("hit", done);
        segs.put(seg);
        ch.put("segments", segs);
        return ch;
    }

    private JSONObject legacyState(String bookId, String baseUrl, String apiKey) throws Exception {
        JSONObject state = new JSONObject();
        state.put("version", 1);
        state.put("bookId", bookId);
        state.put("bookTitle", "测试书");
        state.put("manualStopped", false);
        state.put("status", "paused");
        state.put("phase", "paused");
        state.put("recoverable", true);
        state.put("mimo", mimo(baseUrl, apiKey));
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c1", "第一章", 0, 1, "0123456789abcdef", false, null));
        state.put("chapters", chapters);
        return state;
    }

    private JSONObject runningState(String bookId, String baseUrl, String apiKey, boolean firstDone) throws Exception {
        JSONObject state = legacyState(bookId, baseUrl, apiKey);
        state.put("status", "running");
        state.put("phase", "synthesizing");
        state.put("recoverable", false);
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c1", "第一章", 0, 1, "0123456789abcdef", firstDone, null));
        state.put("chapters", chapters);
        return state;
    }

    private void writeState(JSONObject state) throws Exception {
        writeText(stateFile, state.toString());
    }

    private JSONObject readState() throws Exception {
        return new JSONObject(new String(Files.readAllBytes(stateFile.toPath()), StandardCharsets.UTF_8));
    }

    /** 最小合法 PCM WAV fixture（44 字节头 + 16 字节 PCM 采样），用于验证音频缓存键与音频内容读取。 */
    private static byte[] tinyWav() {
        int dataSize = 16;
        ByteBuffer b = ByteBuffer.allocate(44 + dataSize).order(ByteOrder.LITTLE_ENDIAN);
        b.put("RIFF".getBytes(StandardCharsets.US_ASCII));
        b.putInt(36 + dataSize);
        b.put("WAVE".getBytes(StandardCharsets.US_ASCII));
        b.put("fmt ".getBytes(StandardCharsets.US_ASCII));
        b.putInt(16);
        b.putShort((short) 1);
        b.putShort((short) 1);
        b.putInt(8000);
        b.putInt(16000);
        b.putShort((short) 2);
        b.putShort((short) 16);
        b.put("data".getBytes(StandardCharsets.US_ASCII));
        b.putInt(dataSize);
        for (int i = 0; i < dataSize; i++) b.put((byte) 0);
        return b.array();
    }

    private static void writeText(File file, String text) throws Exception {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void deleteRecursively(File file) {
        if (file == null || !file.exists()) {
            return;
        }
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursively(child);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }
}
