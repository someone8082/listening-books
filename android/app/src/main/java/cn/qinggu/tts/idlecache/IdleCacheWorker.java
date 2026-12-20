package cn.qinggu.tts.idlecache;

import android.app.Notification;
import android.content.Context;
import android.os.Build;
import android.util.Base64;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.work.WorkInfo;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 闲时音频缓存后台 Worker（WorkManager + dataSync 前台服务）。
 *
 * 严格约束：
 * - 单执行者互斥锁 + 串行并发度 1，不与实时播放争抢限流槽；
 * - 严格遵守 minIntervalMs / cloneMinIntervalMs、多 Key 池轮询与 429 Retry-After 退避；
 * - 每段合成成功立刻原子落盘到 NativeAudioCacheStore 并推进 state.json；
 * - 区分 manualStopped / pausedForPlayback / Android 15+ FGS 超时 / 网络中断与系统配额；
 * - 严禁在任何日志或报错中输出 API Key、Authorization 或参考音频。
 */
public final class IdleCacheWorker extends Worker {

    private static final int CONNECT_TIMEOUT_MS = 25_000;
    private static final int READ_TIMEOUT_MS = 90_000;
    private static final int MAX_RATE_LIMIT_RETRIES = 3;
    private static final int MAX_TRANSIENT_RETRIES = 2;

    private static final ReentrantLock EXECUTOR_LOCK = new ReentrantLock();
    private static final ConcurrentHashMap<String, Long> LAST_ENDED_BY_KEY_MODE = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, Long> COOLDOWN_UNTIL_BY_KEY_MODE = new ConcurrentHashMap<>();
    private static final AtomicInteger KEY_POOL_CURSOR = new AtomicInteger(0);

    private static volatile HttpURLConnection activeConnection;
    /** 当前正在合成的段级缓存键（供播放端交接，避免前后台对同一段重复合成）。 */
    private static volatile String currentInFlightCacheKey = null;

    // Called only from the plugin IO executor after durable pause. Let the current HTTP finish.
    static void awaitDrain() {
        EXECUTOR_LOCK.lock();
        EXECUTOR_LOCK.unlock();
    }

    public IdleCacheWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    public static void abortActiveConnection() {
        HttpURLConnection conn = activeConnection;
        activeConnection = null;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
                // ignore
            }
        }
    }

    /** 暴露当前在途合成的段级缓存键；无在途返回 null。 */
    @Nullable
    public static String getCurrentInFlightCacheKey() {
        return currentInFlightCacheKey;
    }

    @Override
    public void onStopped() {
        super.onStopped();
        abortActiveConnection();
    }

    @NonNull
    @Override
    public Result doWork() {
        Context appContext = getApplicationContext();
        IdleCacheStore store = IdleCacheStore.getInstance(appContext);
        NativeAudioCacheStore audioStore = NativeAudioCacheStore.getInstance(appContext);

        EXECUTOR_LOCK.lock();
        try {
            if (isStopped() || store.isManualStopped() || store.isPaused()
                || store.isPendingEndpointDecision() || store.isUnrecoverableError() || !store.hasPendingSegments()) {
                IdleCacheNotifier.cancel(appContext);
                return Result.success();
            }

            // 保活服务已在运行时独占通知栏/前台资格：Worker 跳过 setForegroundAsync，避免抢占同一通知 ID
            if (!IdleCacheForegroundService.isRunning()) {
                if (!promoteToForeground(appContext, store)) {
                    return Result.success();
                }
            }

            while (!isStopped()) {
                if (store.isManualStopped() || store.isPaused() || store.isPendingEndpointDecision()
                    || store.isUnrecoverableError()) {
                    IdleCacheNotifier.cancel(appContext);
                    return Result.success();
                }

                IdleCacheStore.NextSegmentTask task;
                try {
                    task = store.claimNextPendingSegment();
                } catch (IOException e) {
                    return handleRecoverableFailure(appContext, store, "读取缓存队列失败，已保留进度，可稍后继续");
                }

                if (task == null) {
                    if (store.isManualStopped() || store.isPaused() || store.isPendingEndpointDecision()
                        || store.isUnrecoverableError()) {
                        IdleCacheNotifier.cancel(appContext);
                        return Result.success();
                    }
                    IdleCacheStore.FinishOutcome finish;
                    try {
                        finish = store.finishIfDrained();
                    } catch (IOException e) {
                        return handleRecoverableFailure(appContext, store, "收尾写入缓存状态失败，已保留进度，可稍后继续");
                    }
                    if (!finish.finished) {
                        // 收尾瞬间队列被并发追加了新章节：继续本轮循环处理，绝不把新章节误标完成
                        continue;
                    }
                    IdleCacheNotifier.cancel(appContext);
                    return Result.success();
                }

                IdleCacheNotifier.updateIfPermitted(appContext, store.getSnapshot());

                if (audioStore.has(task.cacheKey)) {
                    try {
                        JSONObject snap = store.markSegmentCompleted(task.chapterId, task.cacheKey, true);
                        IdleCacheNotifier.updateIfPermitted(appContext, snap);
                    } catch (IOException ignored) {
                        // ignore
                    }
                    continue;
                }

                SegmentOutcome outcome = synthesizeAndPersistSegment(appContext, store, audioStore, task);
                if (outcome.kind == SegmentOutcome.Kind.SUCCESS) {
                    try {
                        JSONObject snap = store.markSegmentCompleted(task.chapterId, task.cacheKey, false);
                        IdleCacheNotifier.updateIfPermitted(appContext, snap);
                    } catch (IOException ignored) {
                        // ignore
                    }
                    continue;
                }

                if (outcome.kind == SegmentOutcome.Kind.ABORTED) {
                    break;
                }

                if (outcome.kind == SegmentOutcome.Kind.RETRY_LATER) {
                    return handleRecoverableFailure(appContext, store, outcome.message);
                }

                // 不可自动重试的配置/鉴权错误：落盘 retry_wait 等待用户修正设置后手动点「重试继续」
                IdleCacheDiagnostics.record(appContext, "segment.err", outcome.message);
                try {
                    store.markRetryWait(outcome.message);
                } catch (IOException ignored) {
                    // ignore
                }
                IdleCacheNotifier.cancel(appContext);
                return Result.success();
            }

            return handleStoppedExit(appContext, store);
        } finally {
            abortActiveConnection();
            EXECUTOR_LOCK.unlock();
        }
    }

    private boolean promoteToForeground(@NonNull Context appContext, @NonNull IdleCacheStore store) {
        try {
            Notification notification = IdleCacheNotifier.buildProgressNotification(appContext, store.getSnapshot());
            setForegroundAsync(IdleCacheNotifier.createForegroundInfo(appContext, notification)).get();
            return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        } catch (ExecutionException | RuntimeException e) {
            Throwable root = e instanceof ExecutionException && e.getCause() != null ? e.getCause() : e;
            if (isForegroundServiceRestriction(root)) {
                // P0：后台无法启动 FGS 时不再 Result.success() 杀死队列，降级为无 FGS 在系统允许窗口内继续补段
                IdleCacheDiagnostics.record(appContext, "worker.fgs_fallback", "degraded_no_fgs");
                return true;
            }
            String msg = "无法启动前台缓存服务，已保存当前进度；打开应用点击「重试继续」即可只补缺段。";
            try {
                store.markRetryWait(msg);
            } catch (IOException ignored) {
                // ignore
            }
            IdleCacheNotifier.cancel(appContext);
            return false;
        }
    }

    private static boolean isForegroundServiceRestriction(@Nullable Throwable error) {
        Throwable cursor = error;
        int depth = 0;
        while (cursor != null && depth < 6) {
            String simpleName = cursor.getClass().getSimpleName();
            if (
                simpleName.contains("ForegroundServiceStartNotAllowed") ||
                simpleName.contains("ServiceStartNotAllowed") ||
                cursor instanceof IllegalStateException
            ) {
                return true;
            }
            cursor = cursor.getCause();
            depth += 1;
        }
        return false;
    }

    @NonNull
    private Result handleRecoverableFailure(
        @NonNull Context appContext,
        @NonNull IdleCacheStore store,
        @NonNull String message
    ) {
        if (store.isManualStopped() || store.isPaused() || store.isPendingEndpointDecision()) {
            IdleCacheNotifier.cancel(appContext);
            return Result.success();
        }
        try {
            store.markRetryWait(message);
        } catch (IOException ignored) {
            // ignore
        }
        if (!IdleCacheForegroundService.isRunning()) {
            IdleCacheNotifier.cancel(appContext);
        }
        return Result.retry();
    }

    @NonNull
    private Result handleStoppedExit(@NonNull Context appContext, @NonNull IdleCacheStore store) {
        if (!IdleCacheForegroundService.isRunning()) {
            IdleCacheNotifier.cancel(appContext);
        }
        if (store.isManualStopped() || store.isPaused() || store.isPendingEndpointDecision()) {
            return Result.success();
        }
        int reason = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
            ? getStopReason()
            : WorkInfo.STOP_REASON_UNKNOWN;
        IdleCacheDiagnostics.record(appContext, "worker.stop", "reason=" + reason);
        if (reason == WorkInfo.STOP_REASON_CANCELLED_BY_APP) {
            // A replacement or explicit cancellation owns the next state.
            return Result.success();
        }
        if (reason == WorkInfo.STOP_REASON_FOREGROUND_SERVICE_TIMEOUT) {
            try {
                store.markRetryWait(
                    "已达到系统后台前台服务运行时限，已保存全部进度；回到应用点击「重试继续」即可只补缺段。"
                );
            } catch (IOException ignored) {
                // ignore
            }
            return Result.success();
        }
        try {
            store.markRetryWait(
                "后台任务中断（原因码 " + reason + "），已保留进度。若未自动恢复，请点「重试继续」。"
            );
        } catch (IOException ignored) {
            // ignore
        }
        return Result.retry();
    }

    private static final class SegmentOutcome {
        enum Kind {
            SUCCESS,
            ABORTED,
            RETRY_LATER,
            WAIT_USER_FIX,
        }

        final Kind kind;
        final String message;

        private SegmentOutcome(Kind kind, String message) {
            this.kind = kind;
            this.message = message;
        }

        static SegmentOutcome success() {
            return new SegmentOutcome(Kind.SUCCESS, "");
        }

        static SegmentOutcome aborted() {
            return new SegmentOutcome(Kind.ABORTED, "");
        }

        static SegmentOutcome retryLater(String message) {
            return new SegmentOutcome(Kind.RETRY_LATER, message);
        }

        static SegmentOutcome waitUserFix(String message) {
            return new SegmentOutcome(Kind.WAIT_USER_FIX, message);
        }
    }

    private SegmentOutcome synthesizeAndPersistSegment(
        @NonNull Context appContext,
        @NonNull IdleCacheStore store,
        @NonNull NativeAudioCacheStore audioStore,
        @NonNull IdleCacheStore.NextSegmentTask task
    ) {
        // 在整个「请求 → 解码 → 写缓存」期间持有在途标记，落盘提交后才清除。
        // 若在 HTTP 响应返回就清（旧实现），前台在解码/落盘窗口会误判无在途而重复合成（P2）。
        currentInFlightCacheKey = task.cacheKey;
        try {
            return synthesizeAndPersistSegmentLocked(appContext, store, audioStore, task);
        } finally {
            currentInFlightCacheKey = null;
        }
    }

    private SegmentOutcome synthesizeAndPersistSegmentLocked(
        @NonNull Context appContext,
        @NonNull IdleCacheStore store,
        @NonNull NativeAudioCacheStore audioStore,
        @NonNull IdleCacheStore.NextSegmentTask task
    ) {
        String baseUrl = (task.endpoint != null && !task.endpoint.isEmpty())
            ? task.endpoint
            : task.mimo.optString("baseUrl", "https://api.xiaomimimo.com/v1");
        String endpoint = joinMimoEndpoint(baseUrl);
        String ref = task.mimo.optString("credentialRef", "");
        String resolved = ref.isEmpty() ? task.mimo.optString("apiKey", "")
            : cn.qinggu.tts.credentials.SecureCredentialPlugin.resolve(appContext, "mimo", ref, endpoint);
        List<String> keys = parseApiKeys(resolved);
        if (keys.isEmpty()) return SegmentOutcome.waitUserFix("凭据不可用，请检查模型服务后重试。");
        String authHeader = task.mimo.optString("authHeader", "api-key");
        long baseMinInterval = Math.max(0L, task.mimo.optLong("minIntervalMs", 2000L));
        long cloneMinInterval = Math.max(baseMinInterval, task.mimo.optLong("cloneMinIntervalMs", 4000L));
        long minIntervalMs = "mimo_clone".equals(task.mode) ? cloneMinInterval : baseMinInterval;
        int defaultCooldownSec = Math.max(5, task.mimo.optInt("rateLimitCooldownSec", 60));

        byte[] payloadBytes;
        try {
            payloadBytes = buildPayloadBytes(store, task);
        } catch (IllegalStateException | JSONException e) {
            String msg = e.getMessage() != null ? e.getMessage() : "构造 MiMo 合成请求失败";
            return SegmentOutcome.waitUserFix(msg);
        }

        int rateLimitAttempts = 0;
        int transientAttempts = 0;

        while (!shouldAbort(store)) {
            SelectedKey selected = selectUsableKey(keys, task.mode);
            if (selected.waitMs > 0) {
                long untilMs = System.currentTimeMillis() + selected.waitMs;
                if (!waitCooldownInterruptibly(appContext, store, untilMs)) {
                    return SegmentOutcome.aborted();
                }
                continue;
            }

            long lastEnded = LAST_ENDED_BY_KEY_MODE.getOrDefault(selected.slotKey, 0L);
            long intervalWait = (lastEnded + minIntervalMs) - System.currentTimeMillis();
            if (intervalWait > 0) {
                if (!sleepInterruptibly(store, intervalWait)) {
                    return SegmentOutcome.aborted();
                }
            }

            if (shouldAbort(store) || store.isPendingEndpointDecision()) {
                return SegmentOutcome.aborted();
            }

            // P2：前台可能刚把同一段写好，发请求前再确认一次，避免前后台重复合成
            if (audioStore.has(task.cacheKey)) {
                return SegmentOutcome.success();
            }
            HttpResult http;
            IdleCacheDiagnostics.recordHttpCounter(appContext, "requests");
            IdleCacheDiagnostics.record(appContext, "native.http.request", "mode=" + task.mode);
            try {
                http = executePost(endpoint, authHeader, selected.apiKey, payloadBytes);
            } catch (SocketTimeoutException e) {
                IdleCacheDiagnostics.recordHttpCounter(appContext, "failed");
                IdleCacheDiagnostics.record(appContext, "native.http.error", "timeout");
                LAST_ENDED_BY_KEY_MODE.put(selected.slotKey, System.currentTimeMillis());
                if (shouldAbort(store)) {
                    return SegmentOutcome.aborted();
                }
                transientAttempts += 1;
                if (transientAttempts <= MAX_TRANSIENT_RETRIES) {
                    IdleCacheDiagnostics.recordHttpCounter(appContext, "retries");
                    if (!sleepInterruptibly(store, transientAttempts * 3000L)) {
                        return SegmentOutcome.aborted();
                    }
                    continue;
                }
                return SegmentOutcome.retryLater("连接小米 MiMo 超时（已保留队列与已写音频，恢复后只补缺段）。");
            } catch (IOException e) {
                IdleCacheDiagnostics.recordHttpCounter(appContext, "failed");
                IdleCacheDiagnostics.record(appContext, "native.http.error", "io_error");
                LAST_ENDED_BY_KEY_MODE.put(selected.slotKey, System.currentTimeMillis());
                if (shouldAbort(store)) {
                    return SegmentOutcome.aborted();
                }
                transientAttempts += 1;
                if (transientAttempts <= MAX_TRANSIENT_RETRIES) {
                    IdleCacheDiagnostics.recordHttpCounter(appContext, "retries");
                    if (!sleepInterruptibly(store, transientAttempts * 3000L)) {
                        return SegmentOutcome.aborted();
                    }
                    continue;
                }
                return SegmentOutcome.retryLater("网络断开或连接失败（已保留队列与已写音频，联网后将自动或手动只补缺段）。");
            }

            LAST_ENDED_BY_KEY_MODE.put(selected.slotKey, System.currentTimeMillis());
            IdleCacheDiagnostics.record(appContext, "native.http.response", "status=" + http.status);
            if (http.status == 200) {
                IdleCacheDiagnostics.recordHttpCounter(appContext, "success");
            } else {
                IdleCacheDiagnostics.recordHttpCounter(appContext, "failed");
            }

            if (http.status == 200) {
                if (store.isManualStopped()) {
                    return SegmentOutcome.aborted();
                }
                try {
                    DecodedAudio decoded = decodeMimoAudio(http.body, task.format);
                    if (store.isManualStopped()) {
                        return SegmentOutcome.aborted();
                    }
                    audioStore.put(task.cacheKey, task.bookId, decoded.mimeType, decoded.bytes);
                    return SegmentOutcome.success();
                } catch (Exception e) {
                    String err = e.getMessage() != null ? e.getMessage() : "MiMo 返回音频解析失败";
                    return SegmentOutcome.waitUserFix(err);
                }
            }

            if (http.status == 429) {
                int waitSec = parseRetryAfterSec(http.retryAfter, defaultCooldownSec);
                long untilMs = System.currentTimeMillis() + waitSec * 1000L;
                COOLDOWN_UNTIL_BY_KEY_MODE.put(selected.slotKey, untilMs);

                // 多 Key 池还有可用 Key 时直接换下一把，不计入冷却等待耗尽
                SelectedKey fallback = selectUsableKey(keys, task.mode);
                if (fallback.waitMs == 0) {
                    continue;
                }

                rateLimitAttempts += 1;
                if (rateLimitAttempts > MAX_RATE_LIMIT_RETRIES) {
                    return SegmentOutcome.retryLater(
                        "触发 MiMo 限流（429），已保留剩余队列与已写音频，稍后自动或点击「重试继续」只补缺段。"
                    );
                }
                if (!waitCooldownInterruptibly(appContext, store, System.currentTimeMillis() + fallback.waitMs)) {
                    return SegmentOutcome.aborted();
                }
                continue;
            }

            if (http.status == 401 || http.status == 403) {
                return SegmentOutcome.waitUserFix(
                    "MiMo 鉴权失败（HTTP " + http.status + "），请检查 API Key 或认证头后点击「重试继续」。"
                );
            }

            if (http.status == 400 || http.status == 404) {
                return SegmentOutcome.waitUserFix(
                    "MiMo 请求不被接受（HTTP " + http.status + "），请检查 Base URL 或音色配置后重试。"
                );
            }

            // 5xx 或其它服务端瞬时错误：短退避重试后交由 WorkManager 稍后补齐
            transientAttempts += 1;
            if (transientAttempts <= MAX_TRANSIENT_RETRIES) {
                if (!sleepInterruptibly(store, transientAttempts * 3000L)) {
                    return SegmentOutcome.aborted();
                }
                continue;
            }
            return SegmentOutcome.retryLater(
                "MiMo 服务暂时不可用（HTTP " + http.status + "），已保留剩余队列与已写音频，稍后只补缺段。"
            );
        }

        return SegmentOutcome.aborted();
    }

    private boolean shouldAbort(@NonNull IdleCacheStore store) {
        return isStopped() || store.isManualStopped() || store.isPaused()
            || store.isPendingEndpointDecision();
    }

    private boolean waitCooldownInterruptibly(
        @NonNull Context appContext,
        @NonNull IdleCacheStore store,
        long untilMs
    ) {
        try {
            JSONObject snap = store.updateCooldown(untilMs, "");
            IdleCacheNotifier.updateIfPermitted(appContext, snap);
        } catch (IOException ignored) {
            // ignore
        }
        long lastNotifAt = System.currentTimeMillis();
        while (!shouldAbort(store)) {
            long remain = untilMs - System.currentTimeMillis();
            if (remain <= 0) {
                try {
                    store.updateCooldown(0L, "");
                } catch (IOException ignored) {
                    // ignore
                }
                return true;
            }
            long now = System.currentTimeMillis();
            if (now - lastNotifAt >= 5000L) {
                lastNotifAt = now;
                IdleCacheNotifier.updateIfPermitted(appContext, store.getSnapshot());
            }
            if (!sleepInterruptibly(store, Math.min(250L, remain))) {
                return false;
            }
        }
        return false;
    }

    private boolean sleepInterruptibly(@NonNull IdleCacheStore store, long totalMs) {
        long deadline = System.currentTimeMillis() + Math.max(0L, totalMs);
        while (!shouldAbort(store)) {
            long remain = deadline - System.currentTimeMillis();
            if (remain <= 0) {
                return true;
            }
            try {
                Thread.sleep(Math.min(250L, remain));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
        return false;
    }

    private byte[] buildPayloadBytes(
        @NonNull IdleCacheStore store,
        @NonNull IdleCacheStore.NextSegmentTask task
    ) throws JSONException {
        JSONObject payload = new JSONObject();
        payload.put("model", task.model);
        payload.put("messages", task.messages);

        JSONObject audio = new JSONObject();
        audio.put("format", "wav".equals(task.format) ? "wav" : "mp3");
        if ("mimo_clone".equals(task.mode)) {
            String voiceDataUri = store.readVoiceDataUri(task.voiceRefId);
            if (voiceDataUri == null || voiceDataUri.isEmpty()) {
                throw new IllegalStateException("找不到克隆音色参考音频，请重新打开应用后恢复缓存。");
            }
            audio.put("voice", voiceDataUri);
        } else if ("mimo_preset".equals(task.mode)) {
            String voice = task.presetVoice.isEmpty() ? "mimo_default" : task.presetVoice;
            audio.put("voice", voice);
        }
        // mimo_design 按规范不传 audio.voice
        payload.put("audio", audio);
        return payload.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static final class HttpResult {
        final int status;
        final String body;
        @Nullable
        final String retryAfter;

        HttpResult(int status, String body, @Nullable String retryAfter) {
            this.status = status;
            this.body = body;
            this.retryAfter = retryAfter;
        }
    }

    private HttpResult executePost(
        @NonNull String endpoint,
        @NonNull String authHeader,
        @NonNull String apiKey,
        @NonNull byte[] bodyBytes
    ) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint).openConnection();
        activeConnection = conn;
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setDoOutput(true);
            conn.setUseCaches(false);
            conn.setRequestProperty("Content-Type", "application/json");
            if ("bearer".equalsIgnoreCase(authHeader)) {
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
            } else {
                conn.setRequestProperty("api-key", apiKey);
            }

            try (OutputStream out = conn.getOutputStream()) {
                out.write(bodyBytes);
                out.flush();
            }

            int status = conn.getResponseCode();
            String retryAfter = conn.getHeaderField("Retry-After");
            InputStream stream = status >= 200 && status < 400 ? conn.getInputStream() : conn.getErrorStream();
            String respText = stream != null ? readStreamToString(stream) : "";
            return new HttpResult(status, respText, retryAfter);
        } finally {
            if (activeConnection == conn) {
                activeConnection = null;
            }
            conn.disconnect();
        }
    }

    private static String readStreamToString(@NonNull InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(16384);
        try (InputStream closeable = in) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = closeable.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static final class DecodedAudio {
        final byte[] bytes;
        final String mimeType;

        DecodedAudio(byte[] bytes, String mimeType) {
            this.bytes = bytes;
            this.mimeType = mimeType;
        }
    }

    private static DecodedAudio decodeMimoAudio(@NonNull String responseBody, @NonNull String fallbackFormat)
        throws JSONException {
        JSONObject root = new JSONObject(responseBody);
        JSONArray choices = root.optJSONArray("choices");
        JSONObject first = choices != null && choices.length() > 0 ? choices.optJSONObject(0) : null;
        JSONObject message = first != null ? first.optJSONObject("message") : null;
        JSONObject audio = message != null ? message.optJSONObject("audio") : null;
        String b64 = audio != null ? audio.optString("data", "").trim() : "";
        int commaIdx = b64.indexOf(',');
        if (b64.startsWith("data:") && commaIdx >= 0) {
            b64 = b64.substring(commaIdx + 1).trim();
        }
        if (b64.isEmpty()) {
            throw new IllegalStateException("MiMo 返回中缺少音频数据（choices[0].message.audio.data）");
        }
        byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
        if (bytes == null || bytes.length == 0) {
            throw new IllegalStateException("MiMo 返回的音频数据为空");
        }
        String detected = NativeAudioCacheStore.detectSupportedAudioMime(bytes);
        String mimeType = detected != null ? detected : ("wav".equals(fallbackFormat) ? "audio/wav" : "audio/mpeg");
        return new DecodedAudio(bytes, mimeType);
    }

    private static final class SelectedKey {
        final String apiKey;
        final String slotKey;
        final long waitMs;

        SelectedKey(String apiKey, String slotKey, long waitMs) {
            this.apiKey = apiKey;
            this.slotKey = slotKey;
            this.waitMs = waitMs;
        }
    }

    private static SelectedKey selectUsableKey(@NonNull List<String> keys, @NonNull String mode) {
        long now = System.currentTimeMillis();
        int count = keys.size();
        int start = Math.floorMod(KEY_POOL_CURSOR.getAndIncrement(), count);

        long earliestUntil = Long.MAX_VALUE;
        String earliestKey = keys.get(0);
        String earliestSlot = keyFingerprint(earliestKey) + ":" + mode;

        for (int offset = 0; offset < count; offset++) {
            String key = keys.get((start + offset) % count);
            String slot = keyFingerprint(key) + ":" + mode;
            long until = COOLDOWN_UNTIL_BY_KEY_MODE.getOrDefault(slot, 0L);
            if (until <= now) {
                return new SelectedKey(key, slot, 0L);
            }
            if (until < earliestUntil) {
                earliestUntil = until;
                earliestKey = key;
                earliestSlot = slot;
            }
        }
        return new SelectedKey(earliestKey, earliestSlot, Math.max(1000L, earliestUntil - now));
    }

    private static List<String> parseApiKeys(@Nullable String raw) {
        LinkedHashSet<String> set = new LinkedHashSet<>();
        if (raw != null) {
            String[] parts = raw.split("[,;\\r\\n]+");
            for (String p : parts) {
                String trimmed = p.trim();
                if (!trimmed.isEmpty()) {
                    set.add(trimmed);
                }
            }
        }
        return new ArrayList<>(set);
    }

    private static String keyFingerprint(@NonNull String key) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(key.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(16);
            for (int i = 0; i < 8 && i < digest.length; i++) {
                sb.append(Character.forDigit((digest[i] >> 4) & 0xF, 16));
                sb.append(Character.forDigit(digest[i] & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(key.hashCode());
        }
    }

    private static String joinMimoEndpoint(@Nullable String baseUrl) {
        String trimmed = baseUrl == null ? "" : baseUrl.trim();
        if (trimmed.isEmpty()) {
            trimmed = "https://api.xiaomimimo.com/v1";
        }
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        if (trimmed.endsWith("/chat/completions")) {
            return trimmed;
        }
        return trimmed + "/chat/completions";
    }

    private static int parseRetryAfterSec(@Nullable String header, int fallbackSec) {
        if (header == null || header.trim().isEmpty()) {
            return fallbackSec;
        }
        String trimmed = header.trim();
        try {
            int parsed = Integer.parseInt(trimmed);
            return Math.max(1, Math.min(600, parsed));
        } catch (NumberFormatException ignored) {
            // 尝试 RFC 1123 日期格式
        }
        try {
            SimpleDateFormat fmt = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US);
            fmt.setTimeZone(TimeZone.getTimeZone("GMT"));
            Date target = fmt.parse(trimmed);
            if (target != null) {
                long diffSec = (target.getTime() - System.currentTimeMillis() + 999L) / 1000L;
                return (int) Math.max(1L, Math.min(600L, diffSec));
            }
        } catch (ParseException ignored) {
            // ignore
        }
        return fallbackSec;
    }
}
