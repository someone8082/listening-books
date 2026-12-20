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
        public final String endpoint;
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
            String endpoint,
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
            this.endpoint = endpoint;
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

    /** 测试用：重置单例，配合清空 files/idle_cache 后重建，从真实磁盘状态重新加载。 */
    static void resetSingletonForTest() {
        synchronized (IdleCacheStore.class) {
            instance = null;
        }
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
        File stateBackup = new File(stateFile.getPath() + ".bak");
        if ((!stateFile.exists() || !stateFile.isFile()) && !stateBackup.exists()) {
            return null;
        }
        try {
            // 原子读：上次写盘若在改名/落盘间隙被系统杀，AtomicFile 会先恢复 .bak 再读，避免半截状态
            byte[] raw = NativeAudioCacheStore.atomicRead(stateFile);
            cachedState = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            return cachedState;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void saveStateLocked(@Nullable JSONObject state) throws IOException {
        if (state == null) {
            if (stateFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                stateFile.delete();
            }
            cachedState = null;
            return;
        }
        ensureDirs();
        try {
            state.put("updatedAt", System.currentTimeMillis());
            NativeAudioCacheStore.atomicWrite(stateFile, state.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException | JSONException | RuntimeException e) {
            // 写盘失败：丢弃内存中的新状态，强制下次从磁盘（上一份有效状态）重载，
            // 避免「内存显示已变成 done/stopped，而磁盘仍是旧状态」的假成功。
            cachedState = null;
            if (e instanceof IOException) {
                throw (IOException) e;
            }
            throw new IOException("缓存状态持久化失败", e);
        }
        // 仅在确认落盘后才发布新状态
        cachedState = state;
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

    /** 仅清除内存状态里的明文凭据（mimo 与各端点配置），绝不在此删除参考音频文件。 */
    private void stripCredentialsLocked(@Nullable JSONObject state) {
        if (state != null) {
            JSONObject mimo = state.optJSONObject("mimo");
            if (mimo != null) {
                mimo.remove("credentialRef");
                mimo.remove("apiKey");
            }
            JSONObject configs = state.optJSONObject("configs");
            if (configs != null) {
                java.util.Iterator<String> cit = configs.keys();
                while (cit.hasNext()) {
                    JSONObject c = configs.optJSONObject(cit.next());
                    if (c != null) {
                        c.remove("credentialRef");
                        c.remove("apiKey");
                    }
                }
            }
        }
    }

    /** 清理参考音频临时文件（best-effort）：终态持久化成功后才调用；失败不影响已落盘的终态，下次启动再清理。 */
    private void deleteVoiceFilesBestEffort() {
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

    public JSONArray exportKeys(String owner) throws JSONException {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            JSONArray keys = new JSONArray();
            if (state == null || !owner.equals(state.optString("exportOwner"))) return keys;
            JSONArray chapters = state.getJSONArray("chapters");
            for (int i = 0; i < chapters.length(); i++) {
                JSONArray segments = chapters.getJSONObject(i).getJSONArray("segments");
                for (int n = 0; n < segments.length(); n++) {
                    JSONObject seg = segments.getJSONObject(n);
                    if (!seg.optBoolean("done")) keys.put(seg.getString("cacheKey"));
                }
            }
            return keys;
        }
    }

    public boolean isPaused() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state != null && "paused".equals(state.optString("status"));
        }
    }

    public boolean isPausedForPlayback() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state != null && state.optBoolean("pausedForPlayback", false);
        }
    }

    /** 是否处于「端点变更、等待用户明确选择」的持久暂停态。 */
    public boolean isPendingEndpointDecision() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state != null && state.optBoolean("pendingEndpointDecision", false);
        }
    }

    /** 是否处于不可恢复的终态错误（端点配置缺失/损坏等），Worker 不应再继续。 */
    public boolean isUnrecoverableError() {
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            return state != null
                && "error".equals(state.optString("status", ""))
                && !state.optBoolean("recoverable", false);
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
            boolean terminal = "done".equals(status) || "stopped".equals(status)
                || ("error".equals(status) && !state.optBoolean("recoverable", false));
            if (terminal) {
                // 冷启动补清：终态残留的参考音频（上次在 saveState 与 deleteVoiceFiles 之间被杀时遗留）
                deleteVoiceFilesBestEffort();
            }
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
            if (existing != null && existing.has("exportOwner")) {
                throw new IllegalStateException("导出期间暂不能追加缓存");
            }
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

            // 逐端点绑定凭据（P1）：同一端点下允许 Key 轮换/间隔更新；换端点时旧待办必须沿用其原端点凭据
            String endpointKey = normalizeEndpointKey(mimo.optString("endpoint", ""));
            if (endpointKey.isEmpty()) {
                endpointKey = normalizeEndpointKey(mimo.optString("baseUrl", ""));
            }

            JSONObject state = appendToSameBook ? existing : new JSONObject();
            JSONObject configs = state.optJSONObject("configs");
            if (configs == null) {
                configs = new JSONObject();
                state.put("configs", configs);
            }

            // 旧格式迁移（786ddfc 队列：无 configs / 无 primaryEndpoint / 段无 endpoint，端点与 Key 仅存于 state.mimo）。
            // 必须在覆盖 state.mimo 之前，用【旧 mimo 的端点】补录配置并回填旧段，绝不能用本批新端点。
            String prevPrimaryEndpoint = appendToSameBook && existing != null
                ? existing.optString("primaryEndpoint", "")
                : "";
            if (appendToSameBook && existing != null && prevPrimaryEndpoint.isEmpty()) {
                JSONObject legacyMimo = existing.optJSONObject("mimo");
                String legacyEndpoint = legacyMimo != null ? normalizeEndpointKey(legacyMimo.optString("baseUrl", "")) : "";
                if (!legacyEndpoint.isEmpty()) {
                    JSONObject legacyCfg = new JSONObject();
                    legacyCfg.put("baseUrl", legacyMimo.optString("baseUrl", ""));
                    legacyCfg.put("authHeader", legacyMimo.optString("authHeader", "api-key"));
                    legacyCfg.put("credentialRef", legacyMimo.optString("credentialRef", ""));
                    if (!legacyMimo.optString("apiKey", "").isEmpty()) legacyCfg.put("apiKey", legacyMimo.optString("apiKey"));
                    legacyCfg.put("minIntervalMs", legacyMimo.optLong("minIntervalMs", 2000L));
                    legacyCfg.put("cloneMinIntervalMs", legacyMimo.optLong("cloneMinIntervalMs", 4000L));
                    legacyCfg.put("rateLimitCooldownSec", legacyMimo.optInt("rateLimitCooldownSec", 60));
                    configs.put(legacyEndpoint, legacyCfg);
                    state.put("primaryEndpoint", legacyEndpoint);
                    // 旧段回填为【旧端点】，绝不回填为新端点
                    backfillSegmentEndpointsLocked(state, legacyEndpoint);
                    prevPrimaryEndpoint = legacyEndpoint;
                }
            }

            boolean endpointChanged = appendToSameBook && !prevPrimaryEndpoint.isEmpty()
                && !prevPrimaryEndpoint.equals(endpointKey) && hasUndoneSegmentsLocked(existing);

            state.put("version", 1);
            state.put("bookId", bookId);
            state.put("bookTitle", bookTitle);
            state.put("mimo", new JSONObject(mimo.toString()));
            // 端点 -> 凭据/间隔 配置表：Worker 按段的 endpoint 查本表，旧段永远取自己端点的 Key，绝不取最新配置
            JSONObject cfg = new JSONObject();
            cfg.put("baseUrl", mimo.optString("baseUrl", ""));
            cfg.put("authHeader", mimo.optString("authHeader", "api-key"));
            cfg.put("credentialRef", mimo.optString("credentialRef", ""));
            if (!mimo.optString("apiKey", "").isEmpty()) cfg.put("apiKey", mimo.optString("apiKey"));
            cfg.put("minIntervalMs", mimo.optLong("minIntervalMs", 2000L));
            cfg.put("cloneMinIntervalMs", mimo.optLong("cloneMinIntervalMs", 4000L));
            cfg.put("rateLimitCooldownSec", mimo.optInt("rateLimitCooldownSec", 60));
            configs.put(endpointKey, cfg);
            if (appendToSameBook && !endpointChanged) {
                // 同端点追加：把仍缺 endpoint 的段补为本批端点（legacy 已按旧端点回填，此处不会误改）
                backfillSegmentEndpointsLocked(state, endpointKey);
            }
            if (!endpointChanged) {
                state.put("primaryEndpoint", endpointKey);
                // 回到 / 仍在主端点：解除端点等待态（各段仍按各自端点凭据合成，安全）
                state.put("pendingEndpointDecision", false);
            }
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
                JSONObject normalized = normalizeIncomingChapterLocked(rawCh, endpointKey);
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
                stripCredentialsLocked(state);
                shouldScheduleWorker = false;
            } else if (!hasUndoneSegment) {
                state.put("status", "done");
                state.put("phase", "done");
                state.put("recoverable", false);
                state.put("pausedForPlayback", false);
                state.put("cooldownUntil", 0L);
                state.put("message", "");
                stripCredentialsLocked(state);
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

            if (endpointChanged) {
                // 端点变更：暂停旧待办，要求用户明确选择（继续=各按原端点凭据；停止后重新开始=按新端点重建）
                try {
                    state.put("status", "paused");
                    state.put("phase", "paused");
                    state.put("recoverable", true);
                    state.put("pausedForPlayback", false);
                    state.put("cooldownUntil", 0L);
                    state.put("pendingEndpointDecision", true);
                    state.put(
                        "message",
                        "缓存端点已变更：旧待办将沿用各自入队时的端点与凭据；如需改用新端点请「停止」后重新开始（重建），点「继续」则分别按各自端点合成。"
                    );
                } catch (JSONException ignored) {
                    // ignore
                }
                shouldScheduleWorker = false;
            }
            saveStateLocked(state);
            boolean terminal = "done".equals(state.optString("status", ""))
                || ("error".equals(state.optString("status", "")) && !state.optBoolean("recoverable", false));
            if (terminal) {
                // 终态已成功落盘后再清理参考音频，避免「先删样本、后写盘失败、旧队列不可用」
                deleteVoiceFilesBestEffort();
            }
            JSONObject snapshot = buildSanitizedSnapshotLocked(state);
            outcome = new EnqueueOutcome(addedCount, skippedDuplicates, shouldScheduleWorker, snapshot);
        }
        notifyListeners(outcome.snapshot);
        return outcome;
    }

    private JSONObject normalizeIncomingChapterLocked(JSONObject rawCh, String endpointKey) throws JSONException {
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
                // P1：逐段绑定入队端点并归一化；缺省时回退本批端点，避免 Worker 查 configs 落空误判损坏
                String normalizedEndpoint = normalizeEndpointKey(rawSeg.optString("endpoint", ""));
                if (normalizedEndpoint.isEmpty()) {
                    normalizedEndpoint = endpointKey == null ? "" : endpointKey;
                }
                seg.put("endpoint", normalizedEndpoint);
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
            if (state == null || state.optBoolean("manualStopped", false) || "paused".equals(state.optString("status")) || state.optBoolean("pausedForPlayback", false)) {
                return null;
            }
            if (state.optBoolean("pendingEndpointDecision", false)) {
                // 端点已变更、等待用户明确确认：不领取任何段，避免旧 Worker 继续把待办发往新端点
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
                // P1：先按段端点解析其凭据配置；有配置表却找不到匹配项（旧格式/不完整记录）时停在待处理态，
                // 绝不回退到队列最新 mimo，避免旧待办被发往当前端点
                JSONObject configs = state.optJSONObject("configs");
                String segEndpoint = targetSeg != null ? targetSeg.optString("endpoint", "") : "";
                JSONObject segConfig = (configs != null && !segEndpoint.isEmpty())
                    ? configs.optJSONObject(segEndpoint)
                    : null;
                if (configs != null && (segEndpoint.isEmpty() || segConfig == null)) {
                    // 非空端点却查不到配置 = 队列损坏/残缺，属不可恢复；引导「停止」重建，绝不引导「继续」以免死循环
                    try {
                        state.put("pendingEndpointDecision", false);
                        state.put("status", "error");
                        state.put("phase", "error");
                        state.put("recoverable", false);
                        state.put("pausedForPlayback", false);
                        state.put("cooldownUntil", 0L);
                        state.put("message", "缓存队列的端点配置记录缺失或损坏，无法继续；请「停止」后重新开始（重建）。");
                    } catch (JSONException ignored) {
                        // ignore
                    }
                    // 与其它终态一致：先清内存明文 Key 再落盘，落盘成功后再清理参考音频
                    stripCredentialsLocked(state);
                    saveStateLocked(state);
                    deleteVoiceFilesBestEffort();
                    snapshotToEmit = buildSanitizedSnapshotLocked(state);
                    task = null;
                    break;
                }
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
                // 凭据配置已在上方按段端点解析（configs/segEndpoint/segConfig）
                JSONObject mimoCopy;
                try {
                    mimoCopy = new JSONObject((segConfig != null ? segConfig : mimo).toString());
                } catch (JSONException e) {
                    mimoCopy = new JSONObject();
                }
                String segRequestEndpoint = mimoCopy.optString("baseUrl", segEndpoint);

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
                    segRequestEndpoint,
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
                    if (!state.optBoolean("pendingEndpointDecision", false) && !"paused".equals(state.optString("status"))) {
                        state.put("message", "");
                    }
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
            if (state == null || state.optBoolean("manualStopped", false)
                || "paused".equals(state.optString("status")) || state.optBoolean("pausedForPlayback", false) || state.optBoolean("pendingEndpointDecision", false)) {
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
            snapshot = finalizeDoneLocked(state);
        }
        notifyListeners(snapshot);
        return snapshot;
    }

    /** 收尾结果：finished=false 表示收尾瞬间仍有未完成段（被并发追加），Worker 应继续本轮循环。 */
    public static final class FinishOutcome {
        public final boolean finished;
        @Nullable
        public final JSONObject snapshot;

        public FinishOutcome(boolean finished, @Nullable JSONObject snapshot) {
            this.finished = finished;
            this.snapshot = snapshot;
        }
    }

    /**
     * 收尾（P1 修复）：在同一把状态锁内复查是否仍有未完成段。
     * - 有 → 保持 running 并返回 finished=false，交回 Worker 继续处理，绝不把刚追加的章节误标 done；
     * - 无 → 结算 done 并清理磁盘凭据与参考音频临时副本。
     * 与 enqueueChapters / claimNextPendingSegment 共用同一把 lock，覆盖「旧 Worker 即将退出时追加」的交接。
     */
    public FinishOutcome finishIfDrained() throws IOException {
        FinishOutcome outcome;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null) {
                return new FinishOutcome(true, null);
            }
            if (state.optBoolean("pendingEndpointDecision", false)) {
                // 等待用户确认端点变更：不结算、不写回 running，保持暂停态，交回 Worker 结束
                return new FinishOutcome(true, buildSanitizedSnapshotLocked(state));
            }
            if ("error".equals(state.optString("status", "")) && !state.optBoolean("recoverable", false)) {
                // 不可恢复错误：不结算、不resurrect为 running，交回 Worker 结束
                return new FinishOutcome(true, buildSanitizedSnapshotLocked(state));
            }
            if (state.optBoolean("manualStopped", false) || "paused".equals(state.optString("status")) || state.optBoolean("pausedForPlayback", false)) {
                return new FinishOutcome(true, buildSanitizedSnapshotLocked(state));
            }
            if (hasUndoneSegmentsLocked(state)) {
                try {
                    state.put("status", "running");
                    if ("done".equals(state.optString("phase", ""))) {
                        state.put("phase", "queued");
                    }
                } catch (JSONException ignored) {
                    // ignore
                }
                saveStateLocked(state);
                outcome = new FinishOutcome(false, buildSanitizedSnapshotLocked(state));
            } else {
                outcome = new FinishOutcome(true, finalizeDoneLocked(state));
            }
        }
        notifyListeners(outcome.snapshot);
        return outcome;
    }

    /**
     * 端点归一化（去首尾空白/尾斜杠、scheme 与 host 小写、保留端口与路径），
     * 与前端 normalizeMimoEndpoint 对齐，避免历史库 baseUrl 带尾 `/` 时多触发一次无谓的暂停确认。
     */
    static String normalizeEndpointKey(@Nullable String url) {
        String trimmed = url == null ? "" : url.trim();
        if (trimmed.isEmpty()) {
            return "";
        }
        try {
            java.net.URI uri = new java.net.URI(trimmed);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            String path = uri.getPath() == null ? "" : uri.getPath();
            if (scheme != null && host != null) {
                while (path.endsWith("/")) {
                    path = path.substring(0, path.length() - 1);
                }
                int port = uri.getPort();
                String hostPort = host.toLowerCase() + (port > 0 ? ":" + port : "");
                return scheme.toLowerCase() + "://" + hostPort + path;
            }
        } catch (Exception ignored) {
            // fall through to simple trim
        }
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed;
    }

    /** 升级兼容：把缺少 endpoint 的段回填为指定端点（旧版队列只有单一端点，回填后可按端点查凭据）。 */
    private static void backfillSegmentEndpointsLocked(@Nullable JSONObject state, @NonNull String endpoint) {
        if (state == null || endpoint.isEmpty()) {
            return;
        }
        JSONArray chapters = state.optJSONArray("chapters");
        if (chapters == null) {
            return;
        }
        for (int i = 0; i < chapters.length(); i++) {
            JSONObject ch = chapters.optJSONObject(i);
            if (ch == null) {
                continue;
            }
            JSONArray segs = ch.optJSONArray("segments");
            if (segs == null) {
                continue;
            }
            for (int j = 0; j < segs.length(); j++) {
                JSONObject seg = segs.optJSONObject(j);
                if (seg == null) {
                    continue;
                }
                if (seg.optString("endpoint", "").isEmpty()) {
                    try {
                        seg.put("endpoint", endpoint);
                    } catch (JSONException ignored) {
                        // ignore
                    }
                }
            }
        }
    }

    private static boolean hasUndoneSegmentsLocked(JSONObject state) {
        JSONArray chapters = state.optJSONArray("chapters");
        if (chapters == null) {
            return false;
        }
        for (int i = 0; i < chapters.length(); i++) {
            JSONObject ch = chapters.optJSONObject(i);
            if (ch == null || "done".equals(ch.optString("state", ""))) {
                continue;
            }
            JSONArray segs = ch.optJSONArray("segments");
            if (segs == null) {
                continue;
            }
            for (int j = 0; j < segs.length(); j++) {
                JSONObject s = segs.optJSONObject(j);
                if (s != null && !s.optBoolean("done", false)) {
                    return true;
                }
            }
        }
        return false;
    }

    private JSONObject finalizeDoneLocked(JSONObject state) throws IOException {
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
        // 先清除内存 Key 并持久化终态，落盘成功后再清理参考音频（best-effort），避免先删样本导致旧队列不可恢复
        stripCredentialsLocked(state);
        saveStateLocked(state);
        deleteVoiceFilesBestEffort();
        return buildSanitizedSnapshotLocked(state);
    }

    @Nullable
    public JSONObject pause(boolean forPlayback, @NonNull String reason) throws IOException {
        return pause(forPlayback, reason, null);
    }

    @Nullable
    public JSONObject pause(boolean forPlayback, @NonNull String reason, @Nullable String owner) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (state == null || state.optBoolean("manualStopped", false)) {
                return state == null ? null : buildSanitizedSnapshotLocked(state);
            }
            if (owner != null && (!"running".equals(state.optString("status"))
                || state.optBoolean("pendingEndpointDecision") || !hasPendingSegmentsLocked(state))) {
                return buildSanitizedSnapshotLocked(state);
            }
            if (!isActiveQueue(state)) {
                return buildSanitizedSnapshotLocked(state);
            }
            revertRunningChaptersLocked(state);
            try {
                state.put("exportOwner", owner);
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
            if (state == null || state.optBoolean("manualStopped", false)
                || "paused".equals(state.optString("status")) || state.optBoolean("pausedForPlayback", false) || state.optBoolean("pendingEndpointDecision", false)) {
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
        return resume(optionalMimo, optionalVoices, null);
    }

    @Nullable
    public JSONObject resume(@Nullable JSONObject optionalMimo, @Nullable JSONObject optionalVoices,
                             @Nullable String owner) throws IOException {
        JSONObject snapshot;
        synchronized (lock) {
            JSONObject state = loadStateLocked();
            if (owner != null && (state == null || !owner.equals(state.optString("exportOwner"))
                || !"paused".equals(state.optString("status")) || state.optBoolean("pendingEndpointDecision")
                || state.optBoolean("manualStopped"))) return null;
            if (owner == null && state != null && state.has("exportOwner")) {
                throw new IllegalStateException("导出尚未结束，请稍后继续");
            }
            if (state == null || state.optBoolean("manualStopped", false) || (owner == null && !hasPendingSegmentsLocked(state))) {
                throw new IllegalStateException("当前没有可恢复的后台缓存队列");
            }
            if ("error".equals(state.optString("status", "")) && !state.optBoolean("recoverable", false)) {
                // 端点配置缺失/损坏等不可恢复态：不允许「继续」，只能停止后重建，避免死循环
                throw new IllegalStateException("队列端点配置缺失或损坏，无法继续；请「停止」后重新开始（重建）。");
            }
            saveVoiceRefsLocked(optionalVoices);
            String primaryEndpoint = state.optString("primaryEndpoint", "");
            String resumeEndpoint = optionalMimo != null
                ? normalizeEndpointKey(optionalMimo.optString("endpoint", optionalMimo.optString("baseUrl", "")))
                : "";
            // 旧格式迁移：primaryEndpoint 为空且有旧 mimo → 先按【旧端点】补录配置并回填旧段，绝不使用 resumeEndpoint
            if (primaryEndpoint.isEmpty() && state.optJSONObject("mimo") != null) {
                JSONObject legacyMimo = state.optJSONObject("mimo");
                String legacyEndpoint = normalizeEndpointKey(legacyMimo.optString("baseUrl", ""));
                if (!legacyEndpoint.isEmpty()) {
                    try {
                        JSONObject legacyConfigs = state.optJSONObject("configs");
                        if (legacyConfigs == null) {
                            legacyConfigs = new JSONObject();
                            state.put("configs", legacyConfigs);
                        }
                        JSONObject legacyCfg = new JSONObject();
                        legacyCfg.put("baseUrl", legacyMimo.optString("baseUrl", ""));
                        legacyCfg.put("authHeader", legacyMimo.optString("authHeader", "api-key"));
                        legacyCfg.put("credentialRef", legacyMimo.optString("credentialRef", ""));
                        if (!legacyMimo.optString("apiKey", "").isEmpty()) legacyCfg.put("apiKey", legacyMimo.optString("apiKey"));
                        legacyCfg.put("minIntervalMs", legacyMimo.optLong("minIntervalMs", 2000L));
                        legacyCfg.put("cloneMinIntervalMs", legacyMimo.optLong("cloneMinIntervalMs", 4000L));
                        legacyCfg.put("rateLimitCooldownSec", legacyMimo.optInt("rateLimitCooldownSec", 60));
                        legacyConfigs.put(legacyEndpoint, legacyCfg);
                        state.put("primaryEndpoint", legacyEndpoint);
                        backfillSegmentEndpointsLocked(state, legacyEndpoint);
                        primaryEndpoint = legacyEndpoint;
                    } catch (JSONException ignored) {
                        // ignore
                    }
                }
            }
            boolean endpointDiffers = optionalMimo != null && !primaryEndpoint.isEmpty()
                && !primaryEndpoint.equals(resumeEndpoint) && hasUndoneSegmentsLocked(state);
            try {
                if (optionalMimo != null) {
                    state.put("mimo", new JSONObject(optionalMimo.toString()));
                    // 仅新增/更新「该端点自己的」凭据条目，绝不动其它端点的旧配置（旧段仍取自己的端点与 Key）
                    JSONObject configs = state.optJSONObject("configs");
                    if (configs == null) {
                        configs = new JSONObject();
                        state.put("configs", configs);
                    }
                    JSONObject cfg = new JSONObject();
                    cfg.put("baseUrl", optionalMimo.optString("baseUrl", ""));
                    cfg.put("authHeader", optionalMimo.optString("authHeader", "api-key"));
                    cfg.put("credentialRef", optionalMimo.optString("credentialRef", ""));
                    if (!optionalMimo.optString("apiKey", "").isEmpty()) cfg.put("apiKey", optionalMimo.optString("apiKey"));
                    cfg.put("minIntervalMs", optionalMimo.optLong("minIntervalMs", 2000L));
                    cfg.put("cloneMinIntervalMs", optionalMimo.optLong("cloneMinIntervalMs", 4000L));
                    cfg.put("rateLimitCooldownSec", optionalMimo.optInt("rateLimitCooldownSec", 60));
                    configs.put(resumeEndpoint, cfg);
                }
                state.remove("exportOwner");
                state.put("manualStopped", false);
                state.put("pausedForPlayback", false);
                state.put("status", "running");
                state.put("phase", "queued");
                state.put("recoverable", false);
                state.put("cooldownUntil", 0L);
                // 用户点「继续」= 明确选择沿用各段原端点凭据；清除端点等待态，让 Worker 继续（各段各用自己端点）
                state.put("pendingEndpointDecision", false);
                state.put(
                    "message",
                    endpointDiffers
                        ? "缓存端点与队列主端点不同：旧待办按各自端点的凭据继续合成；如需统一端点请「停止」后重新开始。"
                        : ""
                );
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
                state.remove("exportOwner");
                state.put("manualStopped", true);
                state.put("pausedForPlayback", false);
                state.put("pendingEndpointDecision", false);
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
            stripCredentialsLocked(state);
            saveStateLocked(state);
            deleteVoiceFilesBestEffort();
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
            if (state.has("exportOwner")) out.put("exportOwner", state.getString("exportOwner"));
            out.put("nativeBackground", true);
            out.put("chapters", outChapters);
        } catch (JSONException ignored) {
            // ignore
        }
        return out;
    }
}
