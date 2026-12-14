package cn.qinggu.tts.idlecache;

import android.app.Notification;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.IBinder;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.work.WorkManager;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * 前景直启的闲时缓存前台服务（dataSync）。
 *
 * 第二轮 P0 修复后：
 * - 与 Worker 分工：本服务**独占**通知栏生命周期与前台资格；running 为 true 时 Worker 不再 setForegroundAsync，
 *   非终态也不调用 IdleCacheNotifier.cancel()（避免抢占同一 NOTIFICATION_ID 把保活通知抹掉）；
 * - onStartCommand 返回 START_NOT_STICKY（STICKY 会用 null intent 后台重启，触发 dataSync FGS 限制）；
 * - enterForeground 返回 boolean，失败立即 return START_NOT_STICKY；
 * - 主线程只做「取内存快照 + 立即 startForeground」，诊断写盘 / scheduleWork / 回调注册全部卸载到后台单线程；
 * - onTimeout（Android 15+）先 abort 连接、取消唯一 Worker（不递归 stopService）、stopForeground(STOP_FOREGROUND_REMOVE)、stopSelf(startId)；
 * - NetworkCallback.onAvailable 仅在 Worker 未 RUNNING 时用 REPLACE 立即唤醒退避中的 Worker（绝不打断正在跑的段）。
 */
public final class IdleCacheForegroundService extends Service {

    public static final String ACTION_START = "cn.qinggu.tts.action.START_IDLE_FGS";
    public static final String ACTION_STOP = "cn.qinggu.tts.action.STOP_IDLE_FGS";

    private static volatile boolean running = false;

    private volatile ConnectivityManager.NetworkCallback networkCallback;
    private volatile IdleCacheStore.StateListener stateListener;
    private ExecutorService bgExecutor;
    private volatile boolean networkLost = false;

    /** 保活服务是否正在前台（Worker 据此跳过自己的 setForegroundAsync 与 cancel）。 */
    public static boolean isRunning() {
        return running;
    }

    public static boolean start(@NonNull Context context) {
        try {
            Intent intent = new Intent(context, IdleCacheForegroundService.class);
            intent.setAction(ACTION_START);
            ContextCompat.startForegroundService(context, intent);
            return true;
        } catch (Exception ignored) {
            // 后台启动受限等异常忽略，WorkManager 兜底
            return false;
        }
    }

    public static void stop(@NonNull Context context) {
        try {
            context.stopService(new Intent(context, IdleCacheForegroundService.class));
        } catch (Exception ignored) {
            // ignore
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        bgExecutor = Executors.newSingleThreadExecutor();
        IdleCacheNotifier.ensureChannel(this);
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        IdleCacheStore store = IdleCacheStore.getInstance(getApplicationContext());
        // 主线程只做这件事：立即 startForeground（空队列也先 startForeground 再停，避免超时崩溃）
        if (!enterForeground(store.getSnapshot())) {
            return START_NOT_STICKY;
        }
        running = true;
        final ExecutorService exec = bgExecutor;
        if (exec == null || exec.isShutdown()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        exec.execute(() -> {
            IdleCacheDiagnostics.record(this, "service.start", null);
            registerNetworkCallback();
            registerStoreListener(store);
            IdleCacheController.scheduleWork(this, true);
            maybeStopIfDrained(store);
        });
        return START_NOT_STICKY;
    }

    private boolean enterForeground(@Nullable JSONObject snapshot) {
        try {
            Notification notification = IdleCacheNotifier.buildProgressNotification(getApplicationContext(), snapshot);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    IdleCacheNotifier.NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                );
            } else {
                startForeground(IdleCacheNotifier.NOTIFICATION_ID, notification);
            }
            return true;
        } catch (Exception ignored) {
            stopSelf();
            return false;
        }
    }

    private void registerNetworkCallback() {
        if (networkCallback != null) {
            return;
        }
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return;
            }
            NetworkRequest request = new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    final ExecutorService exec = bgExecutor;
                    if (exec == null || exec.isShutdown()) {
                        return;
                    }
                    final boolean wasLost = networkLost;
                    networkLost = false;
                    exec.execute(() -> {
                        IdleCacheDiagnostics.record(IdleCacheForegroundService.this, "service.network_available", null);
                        refreshNotification();
                        // 仅「确实断过网」或 Worker 已不活跃时才 REPLACE 唤醒；避免初始注册瞬间误顶掉刚排队的 Worker
                        if (wasLost || !IdleCacheController.isWorkerActive(IdleCacheForegroundService.this)) {
                            IdleCacheController.scheduleWork(IdleCacheForegroundService.this, true);
                        }
                    });
                }

                @Override
                public void onLost(@NonNull Network network) {
                    networkLost = true;
                    final ExecutorService exec = bgExecutor;
                    if (exec != null && !exec.isShutdown()) {
                        exec.execute(() ->
                            IdleCacheDiagnostics.record(IdleCacheForegroundService.this, "service.network_lost", null));
                    }
                }
            };
            cm.registerNetworkCallback(request, networkCallback);
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private void registerStoreListener(@NonNull IdleCacheStore store) {
        if (stateListener != null) {
            return;
        }
        stateListener = snapshot -> {
            refreshNotification();
            maybeStopIfDrained(store);
        };
        store.addListener(stateListener);
    }

    private void refreshNotification() {
        if (!IdleCacheNotifier.hasPostNotificationPermission(this)) {
            return;
        }
        try {
            JSONObject snapshot = IdleCacheStore.getInstance(getApplicationContext()).getSnapshot();
            Notification n = IdleCacheNotifier.buildProgressNotification(getApplicationContext(), snapshot);
            NotificationManagerCompat.from(this).notify(IdleCacheNotifier.NOTIFICATION_ID, n);
        } catch (Exception ignored) {
            // ignore
        }
    }

    private void maybeStopIfDrained(@NonNull IdleCacheStore store) {
        boolean terminal;
        try {
            terminal = !store.hasPendingSegments() || store.isManualStopped()
                || store.isPausedForPlayback() || store.isPendingEndpointDecision() || store.isUnrecoverableError();
        } catch (Exception e) {
            terminal = true;
        }
        if (terminal) {
            IdleCacheDiagnostics.record(this, "service.drained", null);
            stopSelf();
        }
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        // Android 15+ 前台服务时限：优雅落盘 retry_wait 后停止
        IdleCacheDiagnostics.record(this, "service.timeout", "fgsType=" + fgsType);
        try {
            IdleCacheWorker.abortActiveConnection();
            WorkManager.getInstance(getApplicationContext()).cancelUniqueWork(IdleCacheController.UNIQUE_WORK_NAME);
            IdleCacheStore.getInstance(getApplicationContext()).markRetryWait(
                "已达到系统后台前台服务运行时限，已保存全部进度；回到应用点「重试继续」即可只补缺段。"
            );
        } catch (Exception ignored) {
            // ignore
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // ignore
        }
        stopSelf(startId);
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        // 划掉最近任务：仅异步记日志，不自停
        final ExecutorService exec = bgExecutor;
        if (exec != null && !exec.isShutdown()) {
            exec.execute(() -> IdleCacheDiagnostics.record(this, "service.task_removed", null));
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        final ExecutorService exec = bgExecutor;
        if (exec != null && !exec.isShutdown()) {
            exec.execute(() -> IdleCacheDiagnostics.record(this, "service.destroy", null));
        }
        if (networkCallback != null) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) {
                    cm.unregisterNetworkCallback(networkCallback);
                }
            } catch (Exception ignored) {
                // ignore
            }
            networkCallback = null;
        }
        if (stateListener != null) {
            IdleCacheStore.getInstance(getApplicationContext()).removeListener(stateListener);
            stateListener = null;
        }
        if (bgExecutor != null) {
            bgExecutor.shutdown();
            bgExecutor = null;
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(@Nullable Intent intent) {
        return null;
    }
}
