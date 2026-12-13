package cn.qinggu.tts.idlecache;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Iterator;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArraySet;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 闲时后台缓存单一持久状态库（应用私有目录 files/idle_cache/state.json）。
 *
 * 强制不变量：
 * 1. 通知栏「停止」、应用内「停止」、Worker、插件均通过同一把锁读写同一份原子状态文件。
 * 2. 每完成一段即逐段落盘（segment.done = true），进度数字完全由 segments 派生，绝不重复计数。
 * 3. 克隆音色大体积 base64 按 voiceId 单独落盘到 voices/<sha256>.ref，队列中仅存引用 ID。
 * 4. 暴露给 Web/通知的快照永远脱敏，不含 apiKey、messages 或参考音频；停止或完成后立即清除凭据与参考音频副本。
 */
public final class IdleCacheStore {

    private static final String DIR_NAME = "idle_cache";
    private static final String VOICES_DIR_NAME = "voices";
    private static final String STATE_FILE_NAME = "state.json";

    private static volatile IdleCacheStore instance;

    private final File baseDir;
    private final File voicesDir;
    private final File stateFile;
    private final NativeAudioCacheStore audioStore;
    private final Object lock = new Object();
    private final Set<StateListener> listeners = new CopyOnWriteArraySet<>();

    @Nullable
    private JSONObject cachedState;

    public interface StateListener {
        void onStateChanged(@Nullable JSONObject snapshot);
    }

    public static final class EnqueueOutcome {
        public final int addedCount;
        public final int skippedDuplicates;
        public final boolean shouldScheduleWorker;
        public final JSONObject snapshot;

        public EnqueueOutcome(int addedCount, int skippedDuplicates, boolean shouldScheduleWorker, JSONObject snapshot) {
            this.addedCount = addedCount;
            this.skippedDuplicates = skippedDuplicates;
            this.shouldScheduleWorker = shouldScheduleWorker;
            this.snapshot = snapshot;
        }
    }

    public static final class NextSegmentTask {
        public final String bookId;
        public final String bookTitle;
        public final int chapterQueueIndex;
        public final String chapterId;
        public final int chapterIndex;
        public final String chapterTitle;
        public final int segmentIndex;
        public final int segmentCount;
        public final String cacheKey;
        public final int lineCount;
        public final String mode;
        public final String model;
        public final String format;
        public final String presetVoice;
        public final String voiceRefId;
        public final JSONArray messages;
        public final JSONObject mimo;

        public NextSegmentTask(
            String bookId,
            String bookTitle,
            int chapterQueueIndex,
            String chapterId,
            int chapterIndex,
            String chapterTitle,
            int segmentIndex,
            int segmentCount,
            String cacheKey,
            int lineCount,
            String mode,
            String model,
            String format,
            String presetVoice,
            String voiceRefId,
            JSONArray messages,
            JSONObject mimo
        ) {
            this.bookId = bookId;
            this.bookTitle = bookTitle;
            this.chapterQueueIndex = chapterQueueIndex;
            this.chapterId = chapterId;
            this.chapterIndex = chapterIndex;
            this.chapterTitle = chapterTitle;
            this.segmentIndex = segmentIndex;
            this.segmentCount = segmentCount;
            this.cacheKey = cacheKey;
            this.lineCount = lineCount;
            this.mode = mode;
            this.model = model;
            this.format = format;
            this.presetVoice = presetVoice;
            this.voiceRefId = voiceRefId;
            this.messages = messages;
            this.mimo = mimo;
        }
    }

    public static IdleCacheStore getInstance(@NonNull Context context) {
        if (instance == null) {
            synchronized (IdleCacheStore.class) {
                if (instance == null) {
                    instance = new IdleCacheStore(context.getApplicationContext());
                }
            }
        }
        return instance;
    }

    private IdleCacheStore(@NonNull Context appContext) {
        this.baseDir = new File(appContext.getFilesDir(), DIR_NAME);
        this.voicesDir = new File(this.baseDir, VOICES_DIR_NAME);
        this.stateFile = new File(this.baseDir, STATE_FILE_NAME);
        this.audioStore = NativeAudioCacheStore.getInstance(appContext);
        ensureDirs();
    }

    private void ensureDirs() {
        if (!baseDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            baseDir.mkdirs();
        }
        if (!voicesDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            voicesDir.mkdirs();
        }
    }

    public void addListener(@NonNull StateListener listener) {
        listeners.add(listener);
    }

    public void removeListener(@NonNull StateListener listener) {
        listeners.remove(listener);
    }

    private void notifyListeners(@Nullable JSONObject snapshot) {
        for (StateListener listener : listeners) {
            try {
                listener.onStateChanged(snapshot);
            } catch (Exception ignored) {
                // 单个监听异常不阻断其它监听
            }
        }
    }

    @Nullable
    private JSONObject loadStateLocked() {
        if (cachedState != null) {
            return cachedState;
        }
        if (!stateFile.exists() || !stateFile.isFile()) {
            return null;
        }
        try {
            byte[] raw = NativeAudioCacheStore.readAllBytes(stateFile);
            cachedState = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            return cachedState;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void saveStateLocked(@Nullable JSONObject state) throws IOException {
        cachedState = state;
        if (state == null) {
            if (stateFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                stateFile.delete();
            }
            return;
        }
        ensureDirs();
        try {
            state.put("updatedAt", System.currentTimeMillis());
        } catch (JSONException ignored) {
            // ignore
        }
        NativeAudioCacheStore.atomicWrite(stateFile, state.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static String safeVoiceFileName(@NonNull String voiceRefId) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(voiceRefId.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString() + ".ref";
        } catch (Exception e) {
            return Integer.toHexString(voiceRefId.hashCode()) + ".ref";
        }
    }

    private void saveVoiceRefsLocked(@Nullable JSONObject voices) throws IOException {
        if (voices == null) {
            return;
        }
        ensureDirs();
        Iterator<String> it = voices.keys();
        while (it.hasNext()) {
            String voiceId = it.next();
            String dataUri = voices.optString(voiceId, "");
            if (voiceId == null || voiceId.isEmpty() || dataUri.isEmpty()) {
                continue;
            }
            File target = new File(voicesDir, safeVoiceFileName(voiceId));
            NativeAudioCacheStore.atomicWrite(target, dataUri.getBytes(StandardCharsets.UTF_8));
        }
    }

    @Nullable
    public String readVoiceDataUri(@Nullable String voiceRefId) {
        if (voiceRefId == null || voiceRefId.isEmpty()) {
            return null;
        }
        synchronized (lock) {
            File target = new File(voicesDir, safeVoiceFileName(voiceRefId));
            if (!target.exists() || !target.isFile()) {
                return null;
            }
            try {
                return new String(NativeAudioCacheStore.readAllBytes(target), StandardCharsets.UTF_8);
            } catch (IOException e) {
                return null;
            }
        }
    }

    private void clearCredentialsAndVoicesLocked(@Nullable JSONObject state) {
        if (state != null) {
            JSONObject mimo = state.optJSONObject("mimo");
            if (mimo != null) {
                mimo.remove("apiKey");
            }
        }
        File[] files = voicesDir.listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile()) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        }
    }

    private static boolean isActiveQueue(@Nullable JSONObject state) {
        if (state == null) {
            return false;
        }
        String status = state.optString("status", "");
        if ("running".equals(status) || "paused".equals(status)) {
            return true;
        }
        return "error".equals(status) && state.optBoolean("recoverable", false);
    }

    public boolean isManualStopped() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state == null || state.optBoolean("manualStopped", false);
        }
    }

    public boolean isPausedForPlayback() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state != null && state.optBoolean("pausedForPlayback", false);
        }
    }

    public boolean hasPendingSegments() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false)) {
                return false;
            }
            JSONArray chapters = state.optJSONArray("chapters");
            if (chapters == null) {
                return false;
            }
            for (int i = 0; i < chapters.length(); i++) {
                JSONObject ch = chapters.optJSONObject(i);
                if (ch != null && !"done".equals(ch.optString("state", ""))) {
                    return true;
                }
            }
            return false;
        }
    }

    @Nullable
    public JSONObject getSnapshot() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state == null ? null : buildSanitizedSnapshotLocked(state);
        }
    }

    /** 校验并同步磁盘上的 `running` 状态：若遭遇系统强行停止/进程崩溃导致无活动 Worker，立即降级为可重试态 */
    @Nullable
    public JSONObject reconcileWithWorkerState(boolean workerActive) {
        JSONObject snapshot;
        boolean changed = false;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null) {
                return null;
            }
            String status = state.optString("status", "");
            if ("running".equals(status) && !workerActive && !state.optBoolean("manualStopped", false)) {
                boolean hasPending = false;
                JSONArray chapters = state.optJSONArray("chapters");
                if (chapters != null) {
                    for (int i = 0; i < chapters.length(); i++) {
                        JSONObject ch = chapters.optJSONObject(i);
                        if (ch == null) {
                            continue;
                        }
                        if ("running".equals(ch.optString("state", ""))) {
                            try {
                                ch.put("state", "queued");
                            } catch (JSONException ignored) {
                                // ignore
                            }
                        }
                        if (!"done".equals(ch.optString("state", ""))) {
                            hasPending = true;
                        }
                    }
                }
                if (hasPending) {
                    try {
                        state.put("status", "error");
                        state.put("phase", "retry_wait");
                        state.put("recoverable", true);
                        state.put("cooldownUntil", 0L);
                        state.put(
                            "message",
                            "上次后台缓存已被系统中止，已保留已写音频与剩余待办；点击「重试继续」可只补缺段。"
                        );
                        saveStateLocked(state);
                        changed = true;
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
            }
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        if (changed) {
            notifyListeners(snapshot);
        }
        return snapshot;
    }

    /** 同步入队或向同一本书的队列去重追加章节（开工前即落盘） */
    public EnqueueOutcome enqueueChapters(
        @NonNull String bookId,
        @NonNull String bookTitle,
        @NonNull JSONArray incomingChapters,
        @NonNull JSONObject mimo,
        @Nullable JSONObject voices
    ) throws IOException, JSONException {
        EnqueueOutcome outcome;
        synchronized (lock) {
            JSONObject existing = loadStateLocked();
            boolean appendToSameBook = false;
            if (isActiveQueue(existing)) {
                String existingBookId = existing.optString("bookId", "");
                if (!bookId.equals(existingBookId)) {
                    String existingTitle = existing.optString("bookTitle", "另一本书");
                    throw new IllegalStateException(
                        "已有《" + existingTitle + "》的闲时缓存队列，请先停止后再缓存另一本书"
                    );
                }
                appendToSameBook = true;
            }

            saveVoiceRefsLocked(voices);

            JSONObject state = appendToSameBook ? existing : new JSONObject();
            state.put("version", 1);
            state.put("bookId", bookId);
            state.put("bookTitle", bookTitle);
            state.put("mimo", new JSONObject(mimo.toString()));
            state.put("manualStopped", false);

            JSONArray chapters = appendToSameBook ? state.optJSONArray("chapters") : null;
            if (chapters == null) {
                chapters = new JSONArray();
                state.put("chapters", chapters);
            }

            int addedCount = 0;
            int skippedDuplicates = 0;

            for (int i = 0; i < incomingChapters.length(); i++) {
                JSONObject rawCh = incomingChapters.optJSONObject(i);
                if (rawCh == null) {
                    continue;
                }
                String chapterId = rawCh.optString("chapterId", "");
                if (chapterId.isEmpty()) {
                    continue;
                }
                JSONObject normalized = normalizeIncomingChapterLocked(rawCh);
                int existingIdx = findChapterIndexLocked(chapters, chapterId);
                if (existingIdx >= 0) {
                    JSONObject existingCh = chapters.optJSONObject(existingIdx);
                    if (existingCh != null && "done".equals(existingCh.optString("state", ""))) {
                        chapters.put(existingIdx, normalized);
                        addedCount += 1;
                    } else {
                        skippedDuplicates += 1;
                    }
                } else {
                    chapters.put(normalized);
                    addedCount += 1;
                }
            }

            boolean pausedForPlayback = appendToSameBook && state.optBoolean("pausedForPlayback", false);
            boolean wasRunning = appendToSameBook && "running".equals(state.optString("status", ""));
            // 若全部章节均无待合成段（0 可缓存句或 100% 已预命中缓存），无需联网启动前台服务，直接结算终态
            int totalCacheable = 0;
            boolean hasUndoneSegment = false;
            for (int i = 0; i < chapters.length(); i++) {
                JSONObject ch = chapters.optJSONObject(i);
                if (ch == null) {
                    continue;
                }
                totalCacheable += ch.optInt("cacheableLines", 0);
                JSONArray segs = ch.optJSONArray("segments");
                boolean chAllDone = true;
                if (segs != null) {
                    for (int j = 0; j < segs.length(); j++) {
                        JSONObject seg = segs.optJSONObject(j);
                        if (seg != null && !seg.optBoolean("done", false)) {
                            chAllDone = false;
                            hasUndoneSegment = true;
                            break;
                        }
                    }
                }
                if (chAllDone && !"done".equals(ch.optString("state", ""))) {
                    ch.put("state", "done");
                }
            }

            boolean shouldScheduleWorker;
            if (totalCacheable == 0) {
                state.put("status", "error");
                state.put("phase", "error");
                state.put("recoverable", false);
                state.put("pausedForPlayback", false);
                state.put("cooldownUntil", 0L);
                state.put("message", "所选章节没有可缓存的 MiMo 配音，请先为旁白或角色绑定 MiMo 音色。");
                clearCredentialsAndVoicesLocked(state);
                shouldScheduleWorker = false;
            } else if (!hasUndoneSegment) {
                state.put("status", "done");
                state.put("phase", "done");
                state.put("recoverable", false);
                state.put("pausedForPlayback", false);
                state.put("cooldownUntil", 0L);
                state.put("message", "");
                clearCredentialsAndVoicesLocked(state);
                shouldScheduleWorker = false;
            } else if (pausedForPlayback) {
                state.put("status", "paused");
                state.put("phase", "paused");
                state.put("recoverable", true);
                state.put(
                    "message",
                    addedCount > 0 ? "已追加 " + addedCount + " 章到队列，暂停播放后可继续缓存" : "所选章节已在待办队列中"
                );
                shouldScheduleWorker = false;
            } else {
                state.put("status", "running");
                String prevPhase = state.optString("phase", "queued");
                state.put("phase", wasRunning && ("synthesizing".equals(prevPhase) || "cooldown".equals(prevPhase)) ? prevPhase : "queued");
                state.put("recoverable", false);
                state.put("pausedForPlayback", false);
                if (appendToSameBook) {
                    state.put("message", addedCount > 0 ? "已追加 " + addedCount + " 章到后台缓存队列" : "所选章节已在队列中");
                } else {
                    state.put("message", "");
                    state.put("cooldownUntil", 0L);
                    state.put("currentChapterIndexInQueue", 0);
                    state.put("segmentNumber", 0);
                    state.put("segmentCount", 0);
                }
                shouldScheduleWorker = true;
            }

            saveStateLocked(state);
            JSONObject snapshot = buildSanitizedSnapshotLocked(state);
            outcome = new EnqueueOutcome(addedCount, skippedDuplicates, shouldScheduleWorker, snapshot);
        }
        notifyListeners(outcome.snapshot);
        return outcome;
    }

    private JSONObject normalizeIncomingChapterLocked(JSONObject rawCh) throws JSONException {
        JSONObject ch = new JSONObject();
        ch.put("chapterId", rawCh.optString("chapterId", ""));
        ch.put("chapterIndex", rawCh.optInt("chapterIndex", 0));
        ch.put("title", rawCh.optString("title", ""));
        ch.put("state", "queued");
        ch.put("totalLines", rawCh.optInt("totalLines", 0));
        ch.put("cacheableLines", rawCh.optInt("cacheableLines", 0));
        ch.put("offlineLines", rawCh.optInt("offlineLines", 0));

        JSONArray rawSegments = rawCh.optJSONArray("segments");
        JSONArray segments = new JSONArray();
        if (rawSegments != null) {
            for (int j = 0; j < rawSegments.length(); j++) {
                JSONObject rawSeg = rawSegments.optJSONObject(j);
                if (rawSeg == null) {
                    continue;
                }
                String cacheKey = rawSeg.optString("cacheKey", "");
                boolean alreadyCached = rawSeg.optBoolean("preCached", false) || audioStore.has(cacheKey);
                JSONObject seg = new JSONObject();
                seg.put("cacheKey", cacheKey);
                seg.put("lineCount", rawSeg.optInt("lineCount", 1));
                seg.put("mode", rawSeg.optString("mode", "mimo_preset"));
                seg.put("model", rawSeg.optString("model", "mimo-v2.5-tts"));
                seg.put("format", rawSeg.optString("format", "mp3"));
                seg.put("presetVoice", rawSeg.optString("presetVoice", ""));
                seg.put("voiceRefId", rawSeg.optString("voiceRefId", ""));
                JSONArray msgs = rawSeg.optJSONArray("messages");
                seg.put("messages", msgs != null ? new JSONArray(msgs.toString()) : new JSONArray());
                seg.put("done", alreadyCached);
                seg.put("hit", alreadyCached);
                segments.put(seg);
            }
        }
        ch.put("segments", segments);
        return ch;
    }

    private static int findChapterIndexLocked(JSONArray chapters, String chapterId) {
        for (int i = 0; i < chapters.length(); i++) {
            JSONObject ch = chapters.optJSONObject(i);
            if (ch != null && chapterId.equals(ch.optString("chapterId", ""))) {
                return i;
            }
        }
        return -1;
    }

    /** 取出下一段未完成任务（顺带把已命中原生文件缓存的段和已完成章节原子推进） */
    @Nullable
    public NextSegmentTask claimNextPendingSegment() throws IOException {
        NextSegmentTask task = null;
        JSONObject snapshotToEmit = null;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false) || state.optBoolean("pausedForPlayback", false)) {
                return null;
            }
            JSONArray chapters = state.optJSONArray("chapters");
            if (chapters == null) {
                return null;
            }
            JSONObject mimo = state.optJSONObject("mimo");
            if (mimo == null) {
                return null;
            }
            boolean mutated = false;

            for (int cIdx = 0; cIdx < chapters.length(); cIdx++) {
                JSONObject ch = chapters.optJSONObject(cIdx);
                if (ch == null || "done".equals(ch.optString("state", ""))) {
                    continue;
                }
                JSONArray segments = ch.optJSONArray("segments");
                int segCount = segments != null ? segments.length() : 0;

                if (!"running".equals(ch.optString("state", ""))) {
                    try {
                        ch.put("state", "running");
                        state.put("currentChapterIndexInQueue", cIdx);
                        state.put("segmentCount", segCount);
                        mutated = true;
                    } catch (JSONException ignored) {
                        // ignore
                    }
                }

                int nextSegIdx = -1;
                if (segments != null) {
                    for (int sIdx = 0; sIdx < segCount; sIdx++) {
                        JSONObject seg = segments.optJSONObject(sIdx);
                        if (seg == null || seg.optBoolean("done", false)) {
                            continue;
                        }
                        String key = seg.optString("cacheKey", "");
                        if (audioStore.has(key)) {
                            try {
                                seg.put("done", true);
                                seg.put("hit", true);
                                state.put("segmentNumber", sIdx + 1);
                                state.put("segmentCount", segCount);
                                mutated = true;
                            } catch (JSONException ignored) {
                                // ignore
                            }
                            continue;
                        }
                        nextSegIdx = sIdx;
                        break;
                    }
                }

                if (nextSegIdx < 0) {
                    try {
                        ch.put("state", "done");
                        mutated = true;
                    } catch (JSONException ignored) {
                        // ignore
                    }
                    continue;
                }

                JSONObject targetSeg = segments.optJSONObject(nextSegIdx);
                try {
                    state.put("status", "running");
                    state.put("phase", "synthesizing");
                    state.put("recoverable", false);
                    state.put("cooldownUntil", 0L);
                    state.put("currentChapterIndexInQueue", cIdx);
                    state.put("segmentNumber", nextSegIdx + 1);
                    state.put("segmentCount", segCount);
                    mutated = true;
                } catch (JSONException ignored) {
                    // ignore
                }

                JSONArray msgsCopy;
                try {
                    JSONArray origMsgs = targetSeg.optJSONArray("messages");
                    msgsCopy = origMsgs != null ? new JSONArray(origMsgs.toString()) : new JSONArray();
                } catch (JSONException e) {
                    msgsCopy = new JSONArray();
                }
                JSONObject mimoCopy;
                try {
                    mimoCopy = new JSONObject(mimo.toString());
                } catch (JSONException e) {
                    mimoCopy = new JSONObject();
                }

                task = new NextSegmentTask(
                    state.optString("bookId", ""),
                    state.optString("bookTitle", ""),
                    cIdx,
                    ch.optString("chapterId", ""),
                    ch.optInt("chapterIndex", 0),
                    ch.optString("title", ""),
                    nextSegIdx,
                    segCount,
                    targetSeg.optString("cacheKey", ""),
                    targetSeg.optInt("lineCount", 1),
                    targetSeg.optString("mode", "mimo_preset"),
                    targetSeg.optString("model", "mimo-v2.5-tts"),
                    targetSeg.optString("format", "mp3"),
                    targetSeg.optString("presetVoice", ""),
                    targetSeg.optString("voiceRefId", ""),
                    msgsCopy,
                    mimoCopy
                );
                break;
            }

            if (mutated) {
                saveStateLocked(state);
                snapshotToEmit = buildSanitizedSnapshotLocked(state);
            }
        }
        if (snapshotToEmit != null) {
            notifyListeners(snapshotToEmit);
        }
        return task;
    }

    /** 单段合成并落盘音频后，按 (chapterId, cacheKey) 原子推进本段与章节完成状态 */
    @Nullable
    public JSONObject markSegmentCompleted(
        @NonNull String chapterId,
        @NonNull String cacheKey,
        boolean wasHit
    ) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false)) {
                return null;
            }
            JSONArray chapters = state.optJSONArray("chapters");
            if (chapters == null) {
                return buildSanitizedSnapshotLocked(state);
            }
            int chapterIdx = findChapterIndexLocked(chapters, chapterId);
            if (chapterIdx < 0) {
                return buildSanitizedSnapshotLocked(state);
            }
            JSONObject ch = chapters.optJSONObject(chapterIdx);
            JSONArray segments = ch != null ? ch.optJSONArray("segments") : null;
            if (segments != null) {
                boolean markedPrimary = false;
                for (int i = 0; i < segments.length(); i++) {
                    JSONObject seg = segments.optJSONObject(i);
                    if (seg != null && !seg.optBoolean("done", false) && cacheKey.equals(seg.optString("cacheKey", ""))) {
                        try {
                            seg.put("done", true);
                            seg.put("hit", markedPrimary ? true : wasHit);
                            markedPrimary = true;
                        } catch (JSONException ignored) {
                            // ignore
                        }
                    }
                }
                boolean allDone = true;
                for (int i = 0; i < segments.length(); i++) {
                    JSONObject s = segments.optJSONObject(i);
                    if (s != null && !s.optBoolean("done", false)) {
                        allDone = false;
                        break;
                    }
                }
                try {
                    if (allDone) {
                        ch.put("state", "done");
                    }
                    state.put("cooldownUntil", 0L);
                    state.put("message", "");
                } catch (JSONException ignored) {
                    // ignore
                }
            }
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    @Nullable
    public JSONObject updateCooldown(long cooldownUntilMs, String message) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false) || state.optBoolean("pausedForPlayback", false)) {
                return null;
            }
            try {
                state.put("status", "running");
                state.put("phase", cooldownUntilMs > System.currentTimeMillis() ? "cooldown" : "synthesizing");
                state.put("cooldownUntil", Math.max(0L, cooldownUntilMs));
                if (message != null) {
                    state.put("message", message);
                }
            } catch (JSONException ignored) {
                // ignore
            }
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    @Nullable
    public JSONObject markDone() throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false)) {
                return null;
            }
            JSONObject computed = buildSanitizedSnapshotLocked(state);
            int ready = computed.optInt("ready", 0);
            try {
                if (ready == 0) {
                    state.put("status", "error");
                    state.put("phase", "error");
                    state.put("recoverable", false);
                    state.put("message", "所选章节没有可缓存的 MiMo 配音，请先为旁白或角色绑定 MiMo 音色。");
                } else {
                    state.put("status", "done");
                    state.put("phase", "done");
                    state.put("recoverable", false);
                    state.put("message", "");
                }
                state.put("cooldownUntil", 0L);
                state.put("pausedForPlayback", false);
            } catch (JSONException ignored) {
                // ignore
            }
            // 终态立即清理磁盘凭据与参考音频临时副本
            clearCredentialsAndVoicesLocked(state);
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    @Nullable
    public JSONObject pause(boolean forPlayback, @NonNull String reason) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false)) {
                return state == null ? null : buildSanitizedSnapshotLocked(state);
            }
            if (!isActiveQueue(state)) {
                return buildSanitizedSnapshotLocked(state);
            }
            revertRunningChaptersLocked(state);
            try {
                state.put("pausedForPlayback", forPlayback);
                state.put("status", "paused");
                state.put("phase", "paused");
                state.put("recoverable", true);
                state.put("cooldownUntil", 0L);
                state.put("message", reason);
            } catch (JSONException ignored) {
                // ignore
            }
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    @Nullable
    public JSONObject markRetryWait(@NonNull String reason) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false) || state.optBoolean("pausedForPlayback", false)) {
                return null;
            }
            revertRunningChaptersLocked(state);
            try {
                state.put("status", "error");
                state.put("phase", "retry_wait");
                state.put("recoverable", true);
                state.put("cooldownUntil", 0L);
                state.put("message", reason);
            } catch (JSONException ignored) {
                // ignore
            }
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    @Nullable
    public JSONObject resume(@Nullable JSONObject optionalMimo, @Nullable JSONObject optionalVoices) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false) || !hasPendingSegmentsLocked(state)) {
                throw new IllegalStateException("当前没有可恢复的后台缓存队列");
            }
            saveVoiceRefsLocked(optionalVoices);
            try {
                if (optionalMimo != null) {
                    state.put("mimo", new JSONObject(optionalMimo.toString()));
                }
                state.put("manualStopped", false);
                state.put("pausedForPlayback", false);
                state.put("status", "running");
                state.put("phase", "queued");
                state.put("recoverable", false);
                state.put("cooldownUntil", 0L);
                state.put("message", "");
            } catch (JSONException ignored) {
                // ignore
            }
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    /**
     * 用户手动停止（通知栏「停止缓存」与应用内「停止缓存」共用唯一入口）：
     * 原子写入 manualStopped=true、清空待办与磁盘凭据，重启也不自启。
     */
    @Nullable
    public JSONObject manualStop(@Nullable String optionalBookId) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null) {
                return null;
            }
            String currentBookId = state.optString("bookId", "");
            if (optionalBookId != null && !optionalBookId.isEmpty() && !optionalBookId.equals(currentBookId)) {
                return buildSanitizedSnapshotLocked(state);
            }
            try {
                state.put("manualStopped", true);
                state.put("pausedForPlayback", false);
                state.put("status", "stopped");
                state.put("phase", "stopped");
                state.put("recoverable", false);
                state.put("cooldownUntil", 0L);
                state.put("message", "已手动停止，已缓存的音频会保留。");
                // 仅移除未完成章节的待办，保留已完成章节计数供本次提示查看；后续重启也不再恢复
                JSONArray chapters = state.optJSONArray("chapters");
                if (chapters != null) {
                    for (int i = 0; i < chapters.length(); i++) {
                        JSONObject ch = chapters.optJSONObject(i);
                        if (ch != null && "running".equals(ch.optString("state", ""))) {
                            ch.put("state", "queued");
                        }
                    }
                }
            } catch (JSONException ignored) {
                // ignore
            }
            clearCredentialsAndVoicesLocked(state);
            saveStateLocked(state);
            snapshot = buildSanitizedSnapshotLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    private static boolean hasPendingSegmentsLocked(JSONObject state) {
        JSONArray chapters = state.optJSONArray("chapters");
        if (chapters == null) {
            return false;
        }
        for (int i = 0; i < chapters.length(); i++) {
            JSONObject ch = chapters.optJSONObject(i);
            if (ch != null && !"done".equals(ch.optString("state", ""))) {
                return true;
            }
        }
        return false;
    }

    private static void revertRunningChaptersLocked(JSONObject state) {
        JSONArray chapters = state.optJSONArray("chapters");
        if (chapters == null) {
            return;
        }
        for (int i = 0; i < chapters.length(); i++) {
            JSONObject ch = chapters.optJSONObject(i);
            if (ch != null && "running".equals(ch.optString("state", ""))) {
                try {
                    ch.put("state", "queued");
                } catch (JSONException ignored) {
                    // ignore
                }
            }
        }
    }

    /** 构造对 Web/通知安全可见的进度快照（严格剥离 apiKey、messages 与参考音频） */
    private JSONObject buildSanitizedSnapshotLocked(JSONObject state) {
        JSONObject out = new JSONObject();
        JSONArray outChapters = new JSONArray();
        int total = 0;
        int cacheableTotal = 0;
        int ready = 0;
        int hits = 0;
        int offline = 0;

        JSONArray chapters = state.optJSONArray("chapters");
        int chapterCount = chapters != null ? chapters.length() : 0;
        int activeIdx = Math.min(
            Math.max(0, state.optInt("currentChapterIndexInQueue", 0)),
            Math.max(0, chapterCount - 1)
        );
        String activeChapterTitle = "";

        if (chapters != null) {
            for (int i = 0; i < chapterCount; i++) {
                JSONObject ch = chapters.optJSONObject(i);
                if (ch == null) {
                    continue;
                }
                int chTotal = ch.optInt("totalLines", 0);
                int chCacheable = ch.optInt("cacheableLines", 0);
                int chOffline = ch.optInt("offlineLines", 0);
                int chReady = 0;
                int chHits = 0;
                JSONArray segments = ch.optJSONArray("segments");
                if (segments != null) {
                    for (int j = 0; j < segments.length(); j++) {
                        JSONObject seg = segments.optJSONObject(j);
                        if (seg != null && seg.optBoolean("done", false)) {
                            int lc = seg.optInt("lineCount", 1);
                            chReady += lc;
                            if (seg.optBoolean("hit", false)) {
                                chHits += lc;
                            }
                        }
                    }
                }

                total += chTotal;
                cacheableTotal += chCacheable;
                ready += chReady;
                hits += chHits;
                offline += chOffline;

                String title = ch.optString("title", "");
                if (i == activeIdx) {
                    activeChapterTitle = title;
                }

                JSONObject item = new JSONObject();
                try {
                    item.put("chapterId", ch.optString("chapterId", ""));
                    item.put("chapterIndex", ch.optInt("chapterIndex", 0));
                    item.put("title", title);
                    item.put("state", ch.optString("state", "queued"));
                    item.put("totalLines", chTotal);
                    item.put("cacheableLines", chCacheable);
                    item.put("readyLines", chReady);
                    item.put("offlineLines", chOffline);
                } catch (JSONException ignored) {
                    // ignore
                }
                outChapters.put(item);
            }
        }

        try {
            out.put("status", state.optString("status", "stopped"));
            out.put("phase", state.optString("phase", "stopped"));
            out.put("bookId", state.optString("bookId", ""));
            out.put("bookTitle", state.optString("bookTitle", ""));
            out.put("chapterTitle", activeChapterTitle);
            out.put("chapterNumber", chapterCount > 0 ? activeIdx + 1 : 0);
            out.put("chapterCount", chapterCount);
            out.put("total", total);
            out.put("cacheableTotal", cacheableTotal);
            out.put("ready", ready);
            out.put("hits", hits);
            out.put("offline", offline);
            out.put("segmentNumber", state.optInt("segmentNumber", 0));
            out.put("segmentCount", state.optInt("segmentCount", 0));
            out.put("cooldownUntil", state.optLong("cooldownUntil", 0L));
            out.put("message", state.optString("message", ""));
            out.put("recoverable", state.optBoolean("recoverable", false));
            out.put("manualStopped", state.optBoolean("manualStopped", false));
            out.put("pausedForPlayback", state.optBoolean("pausedForPlayback", false));
            out.put("nativeBackground", true);
            out.put("chapters", outChapters);
        } catch (JSONException ignored) {
            // ignore
        }
        return out;
    }
}
