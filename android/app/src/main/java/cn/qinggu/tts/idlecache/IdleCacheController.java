package cn.qinggu.tts.idlecache;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import java.io.IOException;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 闲时后台缓存调度总控：
 * - 单一唯一 WorkManager 任务（UNIQUE_WORK_NAME），确保全局单执行者、串行合成；
 * - 统一协调持久队列状态、通知栏清理与正在进行的 HTTP 连接中止。
 */
public final class IdleCacheController {

    public static final String UNIQUE_WORK_NAME = "qinggu_idle_cache_v1";

    private IdleCacheController() {}

    public static boolean isWorkerRunning(@NonNull Context context) {
        try {
            List<WorkInfo> infos = WorkManager.getInstance(context)
                .getWorkInfosForUniqueWork(UNIQUE_WORK_NAME)
                .get(3, TimeUnit.SECONDS);
            if (infos == null) {
                return false;
            }
            for (WorkInfo info : infos) {
                if (info.getState() == WorkInfo.State.RUNNING) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            // ignore
        }
        return false;
    }

    public static boolean isWorkerActive(@NonNull Context context) {
        try {
            List<WorkInfo> infos = WorkManager.getInstance(context)
                .getWorkInfosForUniqueWork(UNIQUE_WORK_NAME)
                .get(3, TimeUnit.SECONDS);
            if (infos == null) {
                return false;
            }
            for (WorkInfo info : infos) {
                WorkInfo.State st = info.getState();
                if (st == WorkInfo.State.RUNNING || st == WorkInfo.State.ENQUEUED || st == WorkInfo.State.BLOCKED) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            // ignore
        }
        return false;
    }

    /** 调度唯一后台任务：运行中绝不打断当前段（KEEP），否则允许立即替换旧退避任务（REPLACE） */
    public static void scheduleWork(@NonNull Context context, boolean replaceIfIdle) {
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(IdleCacheWorker.class)
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .build();

        ExistingWorkPolicy policy;
        if (!replaceIfIdle) {
            policy = ExistingWorkPolicy.KEEP;
        } else if (isWorkerRunning(context)) {
            // 运行中追加：不打断当前段，同时保证旧 Worker 收尾后由后继任务接手新待办（P1 交接）
            policy = ExistingWorkPolicy.APPEND_OR_REPLACE;
        } else {
            policy = ExistingWorkPolicy.REPLACE;
        }

        WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE_WORK_NAME, policy, request);
    }

    public static void cancelWork(@NonNull Context context) {
        WorkManager.getInstance(context).cancelUniqueWork(UNIQUE_WORK_NAME);
        IdleCacheWorker.abortActiveConnection();
        IdleCacheNotifier.cancel(context);
        IdleCacheForegroundService.stop(context);
    }

    /** 当前原生 Worker 正在合成的段级缓存键（无则 null），供播放端交接去重。 */
    @Nullable
    public static String getInFlightCacheKey() {
        return IdleCacheWorker.getCurrentInFlightCacheKey();
    }

    public static IdleCacheStore.EnqueueOutcome enqueueChapters(
        @NonNull Context context,
        @NonNull String bookId,
        @NonNull String bookTitle,
        @NonNull JSONArray chapters,
        @NonNull JSONObject mimo,
        @Nullable JSONObject voices
    ) throws IOException, JSONException {
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        IdleCacheStore.EnqueueOutcome outcome = store.enqueueChapters(bookId, bookTitle, chapters, mimo, voices);
        if (store.isPendingEndpointDecision()) {
            // 端点变更被置为等待确认：立即中止正在运行的旧 Worker 连接，避免它继续把旧待办发往新端点
            cancelWork(context);
            return outcome;
        }
        if (outcome.shouldScheduleWorker) {
            // 先启保活前台服务：成功则由其 onStartCommand（running=true 后）统一 scheduleWork，
            // 失败才由 Controller 兜底调度（避免 Worker 抢先 setForegroundAsync 抢同一通知 ID）
            if (!IdleCacheForegroundService.start(context)) {
                scheduleWork(context, true);
            }
        }
        return outcome;
    }

    @Nullable
    public static JSONObject pause(
        @NonNull Context context,
        boolean forPlayback,
        @NonNull String reason
    ) throws IOException {
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONObject snapshot = store.pause(forPlayback, reason);
        cancelWork(context);
        return snapshot;
    }

    @Nullable
    public static JSONObject resume(
        @NonNull Context context,
        @Nullable JSONObject optionalMimo,
        @Nullable JSONObject optionalVoices
    ) throws IOException {
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONObject snapshot = store.resume(optionalMimo, optionalVoices);
        if (!IdleCacheForegroundService.start(context)) {
            scheduleWork(context, true);
        }
        return snapshot;
    }

    @Nullable
    public static JSONObject manualStop(
        @NonNull Context context,
        @Nullable String optionalBookId
    ) throws IOException {
        IdleCacheStore store = IdleCacheStore.getInstance(context);
        JSONObject snapshot = store.manualStop(optionalBookId);
        IdleCacheDiagnostics.record(context, "manual_stop", optionalBookId);
        if (optionalBookId == null || optionalBookId.isEmpty() || snapshot == null || snapshot.optBoolean("manualStopped", false)) {
            cancelWork(context);
        }
        return snapshot;
    }

    @Nullable
    public static JSONObject reconcileAndGetSnapshot(@NonNull Context context) {
        boolean active = isWorkerActive(context);
        return IdleCacheStore.getInstance(context).reconcileWithWorkerState(active);
    }
}
