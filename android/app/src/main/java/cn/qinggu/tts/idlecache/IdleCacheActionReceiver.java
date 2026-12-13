package cn.qinggu.tts.idlecache;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 通知栏「停止缓存」动作接收器（仅应用内部可见，exported=false）。
 * 与应用内「停止缓存」按钮调用同一个 IdleCacheController.manualStop，确保写入同一份持久状态。
 */
public final class IdleCacheActionReceiver extends BroadcastReceiver {

    private static final ExecutorService RECEIVER_EXECUTOR = Executors.newSingleThreadExecutor();

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) {
            return;
        }
        if (!IdleCacheNotifier.ACTION_STOP.equals(intent.getAction())) {
            return;
        }
        final Context appContext = context.getApplicationContext();
        final PendingResult pendingResult = goAsync();
        RECEIVER_EXECUTOR.execute(() -> {
            try {
                IdleCacheController.manualStop(appContext, null);
            } catch (Exception ignored) {
                // 广播内兜底不抛未捕获异常
            } finally {
                pendingResult.finish();
            }
        });
    }
}
