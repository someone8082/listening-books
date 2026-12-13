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
import org.json.JSONObject;

/**
 * 前景直启的闲时缓存前台服务（dataSync）。
 *
 * 设计要点（第二轮 P0）：
 * - 用户在前台点「开始 / 继续」时由 {@link IdleCacheController} 通过 startForegroundService 启动本服务；
 * - onStartCommand 立即 startForeground（队列为空也先 startForeground 再 stopSelf，避免 startForeground 超时崩溃）；
 * - 本服务持有 dataSync 前台资格，使同进程内 WorkManager Worker 的 setForegroundAsync 免于
 *   ForegroundServiceStartNotAllowedException（应用已有 FGS running 即视为前台，可再启动 FGS）；
 * - 注册 NetworkCallback：网络恢复时就地唤醒 Worker（scheduleWork KEEP）并刷新通知，不轻易退出丢失前台资格；
 * - Android 15+ onTimeout 优雅落盘 retry_wait 并 stopSelf；onTaskRemoved 仅记日志不自停。
 * - 合成仍由唯一的 WorkManager Worker 串行执行（单执行者），本服务只做前台保活与恢复，杜绝双跑。
 */
public final class IdleCacheForegroundService extends Service {

    public static final String ACTION_START = "cn.qinggu.tts.action.START_IDLE_FGS";
    public static final String ACTION_STOP = "cn.qinggu.tts.action.STOP_IDLE_FGS";

    private ConnectivityManager.NetworkCallback networkCallback;
    private IdleCacheStore.StateListener stateListener;

    public static void start(@NonNull Context context) {
        try {
            Intent intent = new Intent(context, IdleCacheForegroundService.class);
            intent.setAction(ACTION_START);
            ContextCompat.startForegroundService(context, intent);
        } catch (Exception ignored) {
            // 后台启动受限等异常忽略，WorkManager 兜底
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
        IdleCacheNotifier.ensureChannel(this);
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        IdleCacheStore store = IdleCacheStore.getInstance(getApplicationContext());
        // 必须先 startForeground 再判断队列，避免空队列时未进前台就 stopSelf 触发超时崩溃
        enterForeground(store.getSnapshot());
        IdleCacheDiagnostics.record(this, "service.start", null);

        registerNetworkCallback();
        registerStoreListener(store);
        // 前台资格已就绪，唤醒/保持唯一 Worker（KEEP 不打断在跑任务）
        IdleCacheController.scheduleWork(this, false);

        // 若启动时队列已空或终态，尽快优雅退出
        maybeStopIfDrained(store);
        return START_STICKY;
    }

    private void enterForeground(@Nullable JSONObject snapshot) {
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
        } catch (Exception ignored) {
            // startForeground 失败（极少）时停止，避免崩溃
            stopSelf();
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
                    IdleCacheDiagnostics.record(IdleCacheForegroundService.this, "service.network_available", null);
                    refreshNotification();
                    IdleCacheController.scheduleWork(IdleCacheForegroundService.this, false);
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
            IdleCacheStore.getInstance(getApplicationContext()).markRetryWait(
                "已达到系统后台前台服务运行时限，已保存全部进度；回到应用点「重试继续」即可只补缺段。"
            );
        } catch (Exception ignored) {
            // ignore
        }
        stopSelf();
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        // 划掉最近任务：仅记日志，不自停（保持前台资格让 Worker 继续；是否继续由系统/HyperOS 策略决定）
        IdleCacheDiagnostics.record(this, "service.task_removed", null);
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        IdleCacheDiagnostics.record(this, "service.destroy", null);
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
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(@Nullable Intent intent) {
        return null;
    }
}
