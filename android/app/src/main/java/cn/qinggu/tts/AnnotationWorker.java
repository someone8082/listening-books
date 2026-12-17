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
import cn.qinggu.tts.backup.BackupStore;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/** 独立于 Activity 的解析执行环境。仅加载 APK 内脚本，与主页面共享 localhost 下的 IndexedDB。 */
public final class AnnotationWorker extends Worker {
    private static final String CHANNEL = "qinggu_annotation";
    private static final int NOTIFICATION = 41931;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CountDownLatch finished = new CountDownLatch(1);
    private final AnnotationTransport transport = new AnnotationTransport();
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
        transport.close();
        main.post(() -> {
            if (runtime == null) return;
            runtime.destroy();
            runtime = null;
        });
    }

    private void startRuntime() {
        if (isStopped() || finished.getCount() == 0) return;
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
            transport.post(url, authorization, body, response -> main.post(() -> {
                if (runtime != null && !isStopped()) {
                    runtime.evaluateJavascript("window.receiveAnnotation(" + response + ")", null);
                }
            }));
        }

        @JavascriptInterface
        public void progress(String value, String label) {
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

        @JavascriptInterface
        public String backupGetStatus() {
            try {
                return BackupStore.getInstance(getApplicationContext()).getStatus().toString();
            } catch (Exception e) {
                return "{\"available\":false,\"error\":\"status_failed\"}";
            }
        }

        @JavascriptInterface
        public String backupHasChunks(String category, String keysJson, String expectedHashesJson) {
            try {
                JSONArray arr = new JSONArray(keysJson);
                List<String> keys = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    String k = arr.optString(i, "");
                    if (!k.isEmpty()) keys.add(k);
                }
                java.util.Map<String, String> hashes = null;
                if (expectedHashesJson != null && !expectedHashesJson.isEmpty()) {
                    JSONObject obj = new JSONObject(expectedHashesJson);
                    hashes = new java.util.HashMap<>();
                    java.util.Iterator<String> it = obj.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        String v = obj.optString(k, "");
                        if (!v.isEmpty()) hashes.put(k, v);
                    }
                }
                List<String> existing = BackupStore.getInstance(getApplicationContext()).hasChunks(category, keys, hashes);
                return new JSONObject().put("ok", true).put("existingKeys", new JSONArray(existing)).toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            }
        }

        @JavascriptInterface
        public String backupPutChunk(String category, String key, String text, String expectedSha256) {
            try {
                byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
                String sha = BackupStore.getInstance(getApplicationContext())
                    .putChunk(category, key, bytes, expectedSha256 != null && !expectedSha256.isEmpty() ? expectedSha256 : null);
                return new JSONObject().put("ok", true).put("sha256", sha).put("sizeBytes", bytes.length).toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            }
        }

        @JavascriptInterface
        public String backupCommitGeneration(
            String manifestJson,
            int retainCount,
            int expectedLatestGeneration,
            long expectedRestoreEpoch
        ) {
            try {
                Integer expectedGen = expectedLatestGeneration >= 0 ? Integer.valueOf(expectedLatestGeneration) : null;
                Long expectedEpoch = expectedRestoreEpoch >= 0L ? Long.valueOf(expectedRestoreEpoch) : null;
                // 后台解析永远禁止绕过意外缺失保护（allowMissingOverride=false）
                JSONObject committed = BackupStore.getInstance(getApplicationContext())
                    .commitGeneration(new JSONObject(manifestJson), retainCount, expectedGen, expectedEpoch, false);
                return new JSONObject().put("ok", true).put("generation", committed).toString();
            } catch (BackupStore.StaleGenerationException e) {
                return "{\"ok\":false,\"code\":\"STALE_GENERATION\",\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            } catch (BackupStore.RestoreBarrierException e) {
                return "{\"ok\":false,\"code\":\"RESTORE_BARRIER\",\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            } catch (BackupStore.UnexpectedDataLossException e) {
                return "{\"ok\":false,\"code\":\"UNEXPECTED_DATA_LOSS\",\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            }
        }

        @JavascriptInterface
        public String backupSetEmptyLibraryIntent(boolean emptyIntent) {
            try {
                BackupStore.getInstance(getApplicationContext()).setEmptyLibraryIntent(emptyIntent);
                return "{\"ok\":true}";
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"" + sanitizeBridgeErr(e) + "\"}";
            }
        }

        @JavascriptInterface
        public void backupReportFailure(String detail) {
            BackupStore.getInstance(getApplicationContext()).reportBackgroundFailure(detail);
        }

        private String sanitizeBridgeErr(Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
            return msg.replace("\\", "\\\\").replace("\"", "'").replace("\n", " ");
        }
    }
}
