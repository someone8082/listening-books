package cn.qinggu.tts.idlecache;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.work.ForegroundInfo;
import cn.qinggu.tts.MainActivity;
import org.json.JSONObject;

/**
 * 闲时后台缓存前台通知管理：
 * - Android 13+ 启动 dataSync 前台服务本身无需先获 POST_NOTIFICATIONS，
 *   但仍需提供合法 Notification 给 WorkManager 的 ForegroundInfo；
 * - 提供「停止缓存」按钮直连 IdleCacheActionReceiver，与应用内停止共享同一份持久状态。
 */
public final class IdleCacheNotifier {

    public static final String CHANNEL_ID = "qinggu_idle_cache_v1";
    public static final int NOTIFICATION_ID = 23029;
    public static final String ACTION_STOP = "cn.qinggu.tts.action.STOP_IDLE_CACHE";

    private IdleCacheNotifier() {}

    public static void ensureChannel(@NonNull Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            return;
        }
        if (nm.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "闲时音频缓存",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("后台串行合成有声书音频时展示进度，并提供一键停止入口");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    public static boolean hasPostNotificationPermission(@NonNull Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true;
        }
        return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED;
    }

    @NonNull
    public static Notification buildProgressNotification(
        @NonNull Context context,
        @Nullable JSONObject snapshot
    ) {
        ensureChannel(context);

        String bookTitle = snapshot != null ? snapshot.optString("bookTitle", "轻咕听书") : "轻咕听书";
        String chapterTitle = snapshot != null ? snapshot.optString("chapterTitle", "") : "";
        int ready = snapshot != null ? snapshot.optInt("ready", 0) : 0;
        int total = snapshot != null ? snapshot.optInt("cacheableTotal", 0) : 0;
        String phase = snapshot != null ? snapshot.optString("phase", "synthesizing") : "synthesizing";
        long cooldownUntil = snapshot != null ? snapshot.optLong("cooldownUntil", 0L) : 0L;

        String title = "闲时缓存 · " + (bookTitle.isEmpty() ? "轻咕听书" : bookTitle);
        StringBuilder content = new StringBuilder();
        if (!chapterTitle.isEmpty()) {
            content.append(chapterTitle).append(" · ");
        }
        if (total > 0) {
            content.append(ready).append("/").append(total).append(" 句");
        } else {
            content.append("准备缓存队列…");
        }
        if ("cooldown".equals(phase) && cooldownUntil > System.currentTimeMillis()) {
            long remainSec = Math.max(1L, (cooldownUntil - System.currentTimeMillis() + 999L) / 1000L);
            content.append("（限流冷却 ").append(remainSec).append("s）");
        }

        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentPendingIntent = PendingIntent.getActivity(
            context,
            1001,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent stopIntent = new Intent(context, IdleCacheActionReceiver.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPendingIntent = PendingIntent.getBroadcast(
            context,
            1002,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(content.toString())
            .setContentIntent(contentPendingIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "停止缓存", stopPendingIntent);

        if (total > 0) {
            builder.setProgress(total, Math.min(ready, total), false);
        } else {
            builder.setProgress(0, 0, true);
        }
        return builder.build();
    }

    @NonNull
    public static ForegroundInfo createForegroundInfo(
        @NonNull Context context,
        @NonNull Notification notification
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return new ForegroundInfo(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        }
        return new ForegroundInfo(NOTIFICATION_ID, notification);
    }

    public static void updateIfPermitted(@NonNull Context context, @Nullable JSONObject snapshot) {
        if (!hasPostNotificationPermission(context)) {
            return;
        }
        try {
            Notification notification = buildProgressNotification(context, snapshot);
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification);
        } catch (SecurityException ignored) {
            // 运行时通知权限被撤回时静默忽略，不影响后台继续缓存
        }
    }

    public static void cancel(@NonNull Context context) {
        try {
            NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID);
        } catch (Exception ignored) {
            // ignore
        }
    }
}
