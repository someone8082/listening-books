package cn.qinggu.tts;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Data;
import androidx.work.ForegroundInfo;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import cn.qinggu.tts.backup.BackupCrypto;
import cn.qinggu.tts.backup.BackupStore;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/** 独立于 Activity 的解析执行环境。仅加载 APK 内脚本，与主页面共享 localhost 下的 IndexedDB。 */
public final class AnnotationWorker extends Worker {
    private static final String CHANNEL = "qinggu_annotation";
    private static final int NOTIFICATION = 41931;
    private static final int MAX_PENDING_BACKUP_TASKS = 64;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CountDownLatch finished = new CountDownLatch(1);
    private final AnnotationTransport transport = new AnnotationTransport();
    private final ExecutorService backupExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "qinggu-annotation-backup");
        t.setDaemon(true);
        return t;
    });
    private final AtomicInteger pendingBackupTasks = new AtomicInteger(0);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private volatile long heartbeat = android.os.SystemClock.elapsedRealtime();
    private volatile Result outcome = Result.retry();
    private WebView runtime;

    public AnnotationWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    private ForegroundInfo foreground(String label) {
        Context context = getApplicationContext();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "AI 角色解析", NotificationManager.IMPORTANCE_LOW));
        }
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("轻咕听书 · AI 解析")
            .setContentText(label).setOnlyAlertOnce(true).setOngoing(true)
            .addAction(android.R.drawable.ic_media_pause, "暂停解析",
                WorkManager.getInstance(context).createCancelPendingIntent(getId()));
        return new ForegroundInfo(NOTIFICATION, builder.build(),
            Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC : 0);
    }

    @Override @NonNull
    public Result doWork() {
        try {
            if (getRunAttemptCount() >= 5) {
                return Result.success(new Data.Builder().putString("message", "系统多次中断解析，进度已保留，请手动继续").build());
            }
            setForegroundAsync(foreground("正在准备章节")).get(15, TimeUnit.SECONDS);
            main.post(this::startRuntime);
            while (!finished.await(5, TimeUnit.SECONDS)) {
                if (isStopped()) return Result.retry();
                if (android.os.SystemClock.elapsedRealtime() - heartbeat > 240000L) {
                    return Result.retry();
                }
            }
            return outcome;
        } catch (Exception error) {
            return Result.retry();
        } finally {
            closeRuntime();
        }
    }

    @Override
    public void onStopped() {
        finished.countDown();
        closeRuntime();
    }

    private void closeRuntime() {
        closed.set(true);
        transport.close();
        backupExecutor.shutdownNow();
        main.post(() -> {
            if (runtime == null) return;
            runtime.destroy();
            runtime = null;
        });
    }

    private void startRuntime() {
        if (closed.get() || isStopped() || finished.getCount() == 0) return;
        try {
            runtime = new WebView(getApplicationContext());
            runtime.getSettings().setAllowFileAccess(false);
            runtime.getSettings().setAllowContentAccess(false);
            runtime.getSettings().setDomStorageEnabled(true);
            runtime.getSettings().setJavaScriptEnabled(true);
            runtime.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return true;
                }

                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    String path = request.getUrl().getPath();
                    if ("https".equals(request.getUrl().getScheme()) && "localhost".equals(request.getUrl().getAuthority())
                        && path != null && (path.equals("/annotation.html") || path.matches("/assets/[a-zA-Z0-9_.-]+\\.js"))) {
                        try {
                            return new WebResourceResponse(path.endsWith(".js") ? "application/javascript" : "text/html",
                                "UTF-8", getApplicationContext().getAssets().open("public" + path));
                        } catch (IOException error) {
                            finished.countDown();
                        }
                    }
                    return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
                }
            });
            runtime.addJavascriptInterface(new Runner(), "AnnotationHost");
            runtime.loadUrl("https://localhost/annotation.html");
        } catch (RuntimeException error) {
            finished.countDown();
        }
    }

    public final class Runner {
        @JavascriptInterface
        public String input() {
            return new JSONObject(getInputData().getKeyValueMap()).toString();
        }

        @JavascriptInterface
        public void request(String url, String authorization, String body) {
            heartbeat = android.os.SystemClock.elapsedRealtime();
            if (authorization.startsWith("Bearer cred:llm:")) {
                String key = cn.qinggu.tts.credentials.SecureCredentialPlugin.resolve(
                    getApplicationContext(), "llm", authorization.substring(7), url);
                if (key.isEmpty()) {
                    main.post(() -> {
                        if (runtime != null) runtime.evaluateJavascript("window.receiveAnnotation({status:401})", null);
                    });
                    return;
                }
                authorization = "Bearer " + key.trim();
            }
            transport.post(url, authorization, body, response -> main.post(() -> {
                if (runtime != null && !isStopped()) {
                    runtime.evaluateJavascript("window.receiveAnnotation(" + response + ")", null);
                }
            }));
        }

        @JavascriptInterface
        public void progress(String value, String label) {
            if (!isStopped() && label.startsWith("正在重试解析")) transport.noteRetry();
            if (isStopped()) return;
            heartbeat = android.os.SystemClock.elapsedRealtime();
            setProgressAsync(new Data.Builder().putString("progress", value).build());
            setForegroundAsync(foreground(label));
        }

        @JavascriptInterface
        public void finish(String message, boolean retry, boolean completed) {
            outcome = retry ? Result.retry() : Result.success(new Data.Builder()
                .putString("message", message).putBoolean("completed", completed).build());
            finished.countDown();
        }

        @JavascriptInterface
        public boolean isRestoreInProgress() {
            return BackupStore.getInstance(getApplicationContext()).isRestoreInProgress();
        }

        @JavascriptInterface
        public long getRestoreEpoch() {
            return BackupStore.getInstance(getApplicationContext()).getRestoreEpoch();
        }

        /**
         * 真异步原生备份桥：仅做入队后立即返回，所有 BackupStore 加密/分片/校验 I/O 在独立后台线程执行，
         * 完成后通过 window.__qgBackupAsyncResult(json) 异步回传，彻底杜绝阻塞 WebView 共享渲染主线程。
         */
        @JavascriptInterface
        public void backupInvokeAsync(String requestId, String method, String payloadJson) {
            if (requestId == null || requestId.isEmpty()) return;
            heartbeat = android.os.SystemClock.elapsedRealtime();
            if (closed.get() || isStopped() || backupExecutor.isShutdown()) {
                deliverBackupAsyncResult(buildAsyncError(requestId, "WORKER_CLOSED", "后台解析上下文已关闭"));
                return;
            }
            int queued = pendingBackupTasks.incrementAndGet();
            if (queued > MAX_PENDING_BACKUP_TASKS) {
                pendingBackupTasks.decrementAndGet();
                deliverBackupAsyncResult(buildAsyncError(requestId, "QUEUE_OVERFLOW", "后台备份队列已满，稍后重试"));
                return;
            }
            final long submittedNanos = System.nanoTime();
            final Context appCtx = getApplicationContext();
            try {
                backupExecutor.execute(() -> {
                    try {
                        if (closed.get() || isStopped()) return;
                        BackupStore store = BackupStore.getInstance(appCtx);
                        store.recordQueueWaitNanos(System.nanoTime() - submittedNanos);
                        String responseJson = executeBackupAsyncCommand(store, requestId, method, payloadJson);
                        heartbeat = android.os.SystemClock.elapsedRealtime();
                        deliverBackupAsyncResult(responseJson);
                    } finally {
                        pendingBackupTasks.decrementAndGet();
                    }
                });
            } catch (RuntimeException rejected) {
                pendingBackupTasks.decrementAndGet();
                deliverBackupAsyncResult(buildAsyncError(requestId, "WORKER_CLOSED", "后台备份执行器已停止"));
            }
        }

        @JavascriptInterface
        public void backupReportFailure(String detail) {
            BackupStore.getInstance(getApplicationContext()).reportBackgroundFailure(detail);
        }

        private void deliverBackupAsyncResult(String responseJson) {
            main.post(() -> {
                if (runtime == null || closed.get() || isStopped()) return;
                runtime.evaluateJavascript(
                    "window.__qgBackupAsyncResult && window.__qgBackupAsyncResult(" + JSONObject.quote(responseJson) + ")",
                    null
                );
            });
        }
    }

    /** 可由 Robolectric 直接单测的异步命令分发实现（不含任何阻塞等待）。 */
    static String executeBackupAsyncCommand(
        BackupStore store,
        String requestId,
        String method,
        String payloadJson
    ) {
        try {
            JSONObject payload = (payloadJson != null && !payloadJson.isEmpty())
                ? new JSONObject(payloadJson)
                : new JSONObject();
            JSONObject resp = new JSONObject();
            resp.put("requestId", requestId);
            resp.put("ok", true);
            if ("getStatus".equals(method)) {
                resp.put("data", store.getStatus());
            } else if ("hasChunks".equals(method)) {
                String category = payload.optString("category", "");
                JSONArray arr = payload.optJSONArray("keys");
                List<String> keys = new ArrayList<>();
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        String k = arr.optString(i, "");
                        if (!k.isEmpty()) keys.add(k);
                    }
                }
                JSONObject hashObj = payload.optJSONObject("expectedHashes");
                java.util.Map<String, String> hashes = null;
                if (hashObj != null) {
                    hashes = new java.util.HashMap<>();
                    java.util.Iterator<String> it = hashObj.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        String v = hashObj.optString(k, "");
                        if (!v.isEmpty()) hashes.put(k, v);
                    }
                }
                List<String> existing = store.hasChunks(category, keys, hashes);
                resp.put("data", new JSONObject().put("existingKeys", new JSONArray(existing)));
            } else if ("putChunk".equals(method)) {
                String category = payload.optString("category", "");
                String key = payload.optString("key", "");
                String text = payload.optString("text", "");
                String expectedSha256 = payload.optString("sha256", "");
                byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
                String sha = store.putChunk(
                    category,
                    key,
                    bytes,
                    !expectedSha256.isEmpty() ? expectedSha256 : null
                );
                resp.put("data", new JSONObject().put("sha256", sha).put("sizeBytes", bytes.length));
            } else if ("commitGeneration".equals(method)) {
                JSONObject manifest = payload.getJSONObject("manifest");
                int retainCount = payload.optInt("retainCount", BackupStore.MIN_RETAINED_GENERATIONS);
                int expectedGenRaw = payload.optInt("expectedLatestGeneration", -1);
                long expectedEpochRaw = payload.optLong("expectedRestoreEpoch", -1L);
                Integer expectedGen = expectedGenRaw >= 0 ? Integer.valueOf(expectedGenRaw) : null;
                Long expectedEpoch = expectedEpochRaw >= 0L ? Long.valueOf(expectedEpochRaw) : null;
                // 后台解析永远禁止绕过意外缺失保护（allowMissingOverride=false）
                JSONObject committed = store.commitGeneration(manifest, retainCount, expectedGen, expectedEpoch, false);
                resp.put("data", committed);
            } else if ("setEmptyLibraryIntent".equals(method)) {
                store.setEmptyLibraryIntent(payload.optBoolean("emptyLibraryIntent", false));
                resp.put("data", new JSONObject().put("ok", true));
            } else if ("getRestoreState".equals(method)) {
                resp.put(
                    "data",
                    new JSONObject()
                        .put("restoreInProgress", store.isRestoreInProgress())
                        .put("restoreEpoch", store.getRestoreEpoch())
                );
            } else if ("reportFailure".equals(method)) {
                store.reportBackgroundFailure(payload.optString("detail", ""));
                resp.put("data", new JSONObject().put("ok", true));
            } else {
                return buildAsyncError(requestId, "UNSUPPORTED_METHOD", "不支持的后台备份方法: " + method);
            }
            return resp.toString();
        } catch (BackupCrypto.KeystoreUnavailableException e) {
            return buildAsyncError(requestId, "KEYSTORE_UNAVAILABLE", sanitizeBridgeErr(e));
        } catch (BackupStore.StaleGenerationException e) {
            return buildAsyncError(requestId, "STALE_GENERATION", sanitizeBridgeErr(e));
        } catch (BackupStore.RestoreBarrierException e) {
            return buildAsyncError(requestId, "RESTORE_BARRIER", sanitizeBridgeErr(e));
        } catch (BackupStore.UnexpectedDataLossException e) {
            return buildAsyncError(requestId, "UNEXPECTED_DATA_LOSS", sanitizeBridgeErr(e));
        } catch (BackupStore.ImmutableChunkConflictException e) {
            return buildAsyncError(requestId, "IMMUTABLE_CONFLICT", sanitizeBridgeErr(e));
        } catch (BackupStore.InsufficientSpaceException e) {
            return buildAsyncError(requestId, "INSUFFICIENT_SPACE", sanitizeBridgeErr(e));
        } catch (Exception e) {
            return buildAsyncError(requestId, "ERROR", sanitizeBridgeErr(e));
        }
    }

    private static String buildAsyncError(String requestId, String code, String message) {
        try {
            return new JSONObject()
                .put("requestId", requestId)
                .put("ok", false)
                .put("code", code)
                .put("error", message != null ? message : "后台备份操作失败")
                .toString();
        } catch (Exception ignored) {
            return "{\"requestId\":\"\",\"ok\":false,\"code\":\"ERROR\",\"error\":\"serialize_failed\"}";
        }
    }

    private static String sanitizeBridgeErr(Exception e) {
        String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
        return msg.replace("\\", "\\\\").replace("\"", "'").replace("\n", " ");
    }
}
