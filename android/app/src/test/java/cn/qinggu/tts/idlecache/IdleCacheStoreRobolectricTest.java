package cn.qinggu.tts.idlecache;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/**
 * 原生空闲缓存队列的 JVM(Robolectric) 单测：
 * 1) legacy 旧队列跨端点追加时按【旧端点】迁移，绝不把旧段改标为新端点；
 * 2) 双端点各用各的凭据（旧段解析到旧端点 Key）；
 * 3) 写盘被打断后，读侧从 .bak 恢复上一份有效队列；
 * 4) 收尾瞬间追加新章节时 finishIfDrained 仍保持“未完成”，不误标完成。
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class IdleCacheStoreRobolectricTest {

    private static final String BOOK_ID = "book-robo";
    private static final String ENDPOINT_A = "https://a.example.com/v1";
    private static final String ENDPOINT_B = "https://b.example.com/v1";

    private Context context;
    private File stateFile;
    private File stateBackup;

    @Before
    public void setUp() {
        context = ApplicationProvider.getApplicationContext();
        File dir = new File(context.getFilesDir(), "idle_cache");
        deleteRecursively(dir);
        IdleCacheStore.resetSingletonForTest();
        NativeAudioCacheStore.resetSingletonForTest();
        stateFile = new File(dir, "state.json");
        stateBackup = new File(dir, "state.json.bak");
    }

    @Test
    public void legacyQueueMigratesToOldEndpointOnCrossEndpointAppend() throws Exception {
        writeState(legacyState(BOOK_ID, ENDPOINT_A, "key-A"));
        IdleCacheStore store = IdleCacheStore.getInstance(context);

        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c2", "第二章", 1, 1, "k2", false));
        store.enqueueChapters(BOOK_ID, "测试书", chapters, mimo(ENDPOINT_B, "key-B"), null);

        JSONObject state = readState();
        JSONObject configs = state.getJSONObject("configs");
        assertTrue("旧端点配置应存在", configs.has(ENDPOINT_A));
        assertEquals("key-A", configs.getJSONObject(ENDPOINT_A).getString("apiKey"));
        assertTrue("新端点配置应存在", configs.has(ENDPOINT_B));
        assertEquals("key-B", configs.getJSONObject(ENDPOINT_B).getString("apiKey"));
        assertEquals("跨端点追加应暂停等待确认", "paused", state.getString("status"));
        // 旧段必须仍绑定旧端点 A（绝不改标为新端点 B）
        JSONObject oldSeg = state.getJSONArray("chapters").getJSONObject(0).getJSONArray("segments").getJSONObject(0);
        assertEquals(ENDPOINT_A, oldSeg.getString("endpoint"));
    }

    @Test
    public void twoEndpointsResolveOwnCredentials() throws Exception {
        writeState(legacyState(BOOK_ID, ENDPOINT_A, "key-A"));
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c2", "第二章", 1, 1, "k2", false));
        store.enqueueChapters(BOOK_ID, "测试书", chapters, mimo(ENDPOINT_B, "key-B"), null);

        // 解除“等待确认”并允许 Worker 领取（模拟用户点继续），旧段应解析到端点 A 的 Key
        JSONObject state = readState();
        state.put("pendingEndpointDecision", false);
        state.put("status", "running");
        state.put("pausedForPlayback", false);
        writeState(state);
        IdleCacheStore.resetSingletonForTest();

        IdleCacheStore reopened = IdleCacheStore.getInstance(context);
        IdleCacheStore.NextSegmentTask task = reopened.claimNextPendingSegment();
        assertNotNull("应能领取旧段任务", task);
        assertEquals("旧段必须用旧端点 A 的 Key", "key-A", task.mimo.optString("apiKey", ""));
        assertTrue("旧段请求端点应为 A", task.endpoint != null && task.endpoint.contains("a.example.com"));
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
        writeState(runningStateWithSingleDoneChapter(BOOK_ID, ENDPOINT_A, "key-A"));
        IdleCacheStore store = IdleCacheStore.getInstance(context);

        // 模拟旧 Worker 即将退出时并发追加一个新章节（未完成）
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c2", "第二章", 1, 1, "k2", false));
        store.enqueueChapters(BOOK_ID, "测试书", chapters, mimo(ENDPOINT_A, "key-A"), null);

        IdleCacheStore.FinishOutcome outcome = store.finishIfDrained();
        assertFalse("追加后仍应保持未完成，绝不误标 done", outcome.finished);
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

    private JSONObject chapterJson(String id, String title, int index, int lineCount, String cacheKey, boolean done)
        throws Exception {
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
        JSONObject ch = chapterJson("c1", "第一章", 0, 1, "k1", false);
        chapters.put(ch);
        state.put("chapters", chapters);
        return state;
    }

    private JSONObject runningStateWithSingleDoneChapter(String bookId, String baseUrl, String apiKey) throws Exception {
        JSONObject state = legacyState(bookId, baseUrl, apiKey);
        state.put("status", "running");
        state.put("phase", "synthesizing");
        state.put("recoverable", false);
        JSONArray chapters = new JSONArray();
        chapters.put(chapterJson("c1", "第一章", 0, 1, "k1", true));
        state.put("chapters", chapters);
        return state;
    }

    private void writeState(JSONObject state) throws Exception {
        writeText(stateFile, state.toString());
    }

    private JSONObject readState() throws Exception {
        return new JSONObject(new String(Files.readAllBytes(stateFile.toPath()), StandardCharsets.UTF_8));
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
