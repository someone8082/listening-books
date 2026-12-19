package cn.qinggu.tts.idlecache;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.annotation.Nullable;
import cn.qinggu.tts.MainActivity;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 闲时后台缓存与原生音频文件缓存 Capacitor 插件。
 *
 * 职责边界：
 * - 暴露入队/追加、暂停、恢复、停止、状态查询、通知权限按需申请、以及原生音频文件读写与清理；
 * - 所有文件 I/O 与 WorkManager 查询卸载到单线程后台执行器，绝不阻塞主线程；
 * - Android 13+ 拒绝 POST_NOTIFICATIONS 时正常 resolve { state: "denied" }，前台服务照常启动。
 */
@CapacitorPlugin(
    name = "IdleCacheNative",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
    }
)
public final class IdleCacheNativePlugin extends Plugin {

    private ExecutorService ioExecutor;
    private volatile IdleCacheStore store;
    private volatile IdleCacheStore.StateListener stateListener;
    private static volatile IdleCacheNativePlugin instanceRef;

    @Override
    public void load() {
        instanceRef = this;
        ioExecutor = Executors.newSingleThreadExecutor();
        final IdleCacheStore.StateListener listener = snapshot -> {
            JSObject payload = new JSObject();
            if (snapshot != null) {
                try {
                    payload.put("state", JSObject.fromJSONObject(snapshot));
                } catch (Exception ignored) {
                    payload.put("state", JSONObject.NULL);
                }
            } else {
                payload.put("state", JSONObject.NULL);
            }
            notifyListeners("stateChange", payload);
        };
        this.stateListener = listener;
        // 延后到后台单线程再触盘/建目录，避免 load()（主线程）构造 Store 时同步 mkdirs 触发 StrictMode/ANR；
        // 若极速 handleOnDestroy 已把监听置空/替换，则不再注册，避免注册 null/已销毁监听
        ioExecutor.execute(() -> {
            // 预热 SharedPreferences，避免首次 onResume 主线程阻塞读盘（StrictMode）
            prefs();
            if (stateListener != listener) {
                return;
            }
            IdleCacheStore s = IdleCacheStore.getInstance(getContext());
            store = s;
            s.addListener(listener);
        });
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        // 权限状态在主线程读取（涉及 Activity 查询），从系统设置返回后即时刷新并推送给前端
        final String permState = computeNotificationPermissionState();
        JSObject perm = new JSObject();
        perm.put("state", permState);
        notifyListeners("notificationPermissionChange", perm);
        JSObject battery = new JSObject();
        battery.put("ignoring", isIgnoringBatteryOptimizations());
        notifyListeners("batteryOptimizationChange", battery);
        if (ioExecutor == null || ioExecutor.isShutdown()) {
            return;
        }
        ioExecutor.execute(() -> {
            JSONObject snapshot = IdleCacheController.reconcileAndGetSnapshot(getContext());
            final IdleCacheStore.StateListener listener = stateListener;
            if (snapshot != null && listener != null) {
                listener.onStateChanged(snapshot);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        if (instanceRef == this) {
            instanceRef = null;
        }
        if (stateListener != null && store != null) {
            store.removeListener(stateListener);
        }
        stateListener = null;
        store = null;
        if (ioExecutor != null) {
            ioExecutor.shutdownNow();
            ioExecutor = null;
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getNotificationPermissionStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("state", computeNotificationPermissionState());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || IdleCacheNotifier.hasPostNotificationPermission(getContext())) {
            JSObject ret = new JSObject();
            ret.put("state", computeNotificationPermissionState());
            call.resolve(ret);
            return;
        }
        // 仅记录「是否已询问过」（不缓存授权结果）；系统弹窗本身不会重复打扰
        prefs().edit().putBoolean(PREF_NOTIF_ASKED, true).apply();
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("state", computeNotificationPermissionState());
        call.resolve(ret);
    }

    /** 主动打开系统通知设置（优先应用通知设置，低于 O 回退应用详情），供「拒绝后恢复入口」使用。 */
    @PluginMethod
    public void openAppNotificationSettings(PluginCall call) {
        try {
            String pkg = getContext().getPackageName();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    Intent appNotif = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                    appNotif.putExtra(Settings.EXTRA_APP_PACKAGE, pkg);
                    appNotif.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(appNotif);
                    call.resolve();
                    return;
                } catch (ActivityNotFoundException notFound) {
                    // 部分设备未提供应用通知设置页，回退到应用详情
                }
            }
            Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            details.setData(Uri.fromParts("package", pkg, null));
            details.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(details);
            call.resolve();
        } catch (RuntimeException e) {
            // 绝不让设置跳转的未捕获异常经 Capacitor Bridge 崩掉进程
            call.reject(e.getMessage() != null ? e.getMessage() : "无法打开系统通知设置", e);
        }
    }

    private static final String PREFS = "qinggu_idle_cache";
    private static final String PREF_NOTIF_ASKED = "notif_asked_once";

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /**
     * 通知权限四态：granted / prompt / rationale / permanently_denied。
     * 综合 checkSelfPermission、areNotificationsEnabled（通知被关也视为未开）、
     * shouldShowRequestPermissionRationale 与「是否询问过」的持久化偏好；不缓存授权结果。
     */
    private String computeNotificationPermissionState() {
        boolean enabled = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return enabled ? "granted" : "denied";
        }
        boolean granted = IdleCacheNotifier.hasPostNotificationPermission(getContext());
        if (granted) {
            return enabled ? "granted" : "denied";
        }
        boolean asked = prefs().getBoolean(PREF_NOTIF_ASKED, false);
        Activity activity = getActivity();
        boolean rationale = activity != null
            && ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.POST_NOTIFICATIONS);
        if (rationale) {
            return "rationale";
        }
        return asked ? "permanently_denied" : "prompt";
    }

    /** 原生诊断：脱敏事件环（最近 40 条）+ 当前 state 脱敏摘要 + 电池优化放行态 + 通知权限态。 */
    @PluginMethod
    public void getDiagnostics(PluginCall call) {
        runIo(call, () -> {
            JSObject ret = new JSObject();
            ret.put("events", IdleCacheDiagnostics.snapshot(getContext()));
            try {
                JSONObject snap = IdleCacheStore.getInstance(getContext()).getSnapshot();
                ret.put("state", snap != null ? JSObject.fromJSONObject(snap) : JSONObject.NULL);
            } catch (Exception e) {
                ret.put("state", JSONObject.NULL);
            }
            ret.put("batteryOptimizationIgnored", isIgnoringBatteryOptimizations());
            ret.put("notificationPermission", computeNotificationPermissionState());
            ret.put("httpStats", JSObject.fromJSONObject(IdleCacheDiagnostics.httpStatsSnapshot(getContext())));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void getBatteryOptimizationStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ignoring", isIgnoringBatteryOptimizations());
        call.resolve(ret);
    }

    /** 打开应用详情设置（只读引导用户改省电策略；不申请任何忽略电池优化权限）。 */
    @PluginMethod
    public void openAppSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.fromParts("package", getContext().getPackageName(), null));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (RuntimeException e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "无法打开应用设置", e);
        }
    }

    /** 前端消费一次「点通知打开缓存面板」动作。 */
    @PluginMethod
    public void consumePendingOpenAction(PluginCall call) {
        JSObject ret = new JSObject();
        boolean open = MainActivity.consumePendingOpenIdleCache();
        String bookId = MainActivity.consumePendingIdleCacheBookId();
        ret.put("open", open);
        ret.put("bookId", bookId != null ? bookId : JSONObject.NULL);
        call.resolve(ret);
    }

    /** 主线程热切回时由 MainActivity.onNewIntent 调用：向前端派发实时 openIdleCacheAction 事件。 */
    public static boolean emitOpenIdleCacheAction(@Nullable String bookId) {
        IdleCacheNativePlugin p = instanceRef;
        if (p == null || !p.hasListeners("openIdleCacheAction")) {
            return false;
        }
        JSObject payload = new JSObject();
        payload.put("open", true);
        payload.put("bookId", bookId != null ? bookId : JSONObject.NULL);
        p.notifyListeners("openIdleCacheAction", payload);
        return true;
    }

    private boolean isIgnoringBatteryOptimizations() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
                return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
            }
        } catch (Exception ignored) {
            // ignore
        }
        return true;
    }

    @PluginMethod
    public void enqueueChapters(PluginCall call) {
        final String bookId = call.getString("bookId", "");
        final String bookTitle = call.getString("bookTitle", "");
        final JSArray chapters = call.getArray("chapters");
        final JSObject mimo = call.getObject("mimo");
        final JSObject voices = call.getObject("voices");

        if (bookId == null || bookId.isEmpty() || chapters == null || mimo == null) {
            call.reject("缺少入队参数（bookId / chapters / mimo）");
            return;
        }

        runIo(call, () -> {
            IdleCacheStore.EnqueueOutcome outcome = IdleCacheController.enqueueChapters(
                getContext(),
                bookId,
                bookTitle != null ? bookTitle : "",
                chapters,
                mimo,
                voices
            );
            JSObject ret = new JSObject();
            ret.put("addedCount", outcome.addedCount);
            ret.put("skippedDuplicates", outcome.skippedDuplicates);
            ret.put("state", JSObject.fromJSONObject(outcome.snapshot));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void beginExport(PluginCall call) {
        runIo(call, () -> {
            String owner = java.util.UUID.randomUUID().toString();
            IdleCacheStore store = IdleCacheStore.getInstance(getContext());
            JSONObject snap = store.pause(false, "正在导出，稍后自动继续缓存", owner);
            if (snap != null && owner.equals(snap.optString("exportOwner"))) {
                IdleCacheDiagnostics.record(getContext(), "export.hold", "drain");
                resolveAfterDrain(call, store);
            } else {
                resolveWithState(call, null);
            }
        });
    }

    @PluginMethod
    public void exportKeys(PluginCall call) {
        runIo(call, () -> {
            JSObject result = new JSObject();
            result.put("keys", IdleCacheStore.getInstance(getContext()).exportKeys(call.getString("owner", "")));
            call.resolve(result);
        });
    }

    @PluginMethod
    public void endExport(PluginCall call) {
        runIo(call, () -> {
            IdleCacheStore store = IdleCacheStore.getInstance(getContext());
            String owner = call.getString("owner", "");
            if (owner.isEmpty()) throw new IllegalArgumentException("缺少导出任务标识");
            JSONObject snap = store.resume(null, null, owner);
            if (snap != null) {
                if (!store.hasPendingSegments()) {
                    store.finishIfDrained();
                } else if (!IdleCacheForegroundService.start(getContext())) {
                    IdleCacheController.scheduleWork(getContext(), true);
                }
                IdleCacheDiagnostics.record(getContext(), "export.release", "resumed");
            }
            resolveWithState(call, store.getSnapshot());
        });
    }

    // Keep the plugin IO queue available for explicit stop and cached playback.
    private void resolveAfterDrain(PluginCall call, IdleCacheStore store) {
        java.util.concurrent.CompletableFuture.runAsync(() -> {
            IdleCacheWorker.awaitDrain();
            runIo(call, () -> resolveWithState(call, store.getSnapshot()));
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        final boolean forPlayback = Boolean.TRUE.equals(call.getBoolean("forPlayback", false));
        final String reason = call.getString("reason", "已暂停缓存，待办章节与已缓存音频均已保留。");
        runIo(call, () -> {
            if (forPlayback && Boolean.TRUE.equals(call.getBoolean("drain", false))) {
                IdleCacheStore store = IdleCacheStore.getInstance(getContext());
                store.pause(true, reason != null ? reason : "播放优先，已暂停缓存");
                resolveAfterDrain(call, store);
                return;
            }
            JSONObject snap = IdleCacheController.pause(
                getContext(),
                forPlayback,
                reason != null ? reason : "已暂停缓存，待办章节与已缓存音频均已保留。"
            );
            resolveWithState(call, snap);
        });
    }

    @PluginMethod
    public void resume(PluginCall call) {
        final JSObject mimo = call.getObject("mimo");
        final JSObject voices = call.getObject("voices");
        runIo(call, () -> {
            JSONObject snap = IdleCacheController.resume(getContext(), mimo, voices);
            resolveWithState(call, snap);
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        final String bookId = call.getString("bookId");
        runIo(call, () -> {
            JSONObject snap = IdleCacheController.manualStop(getContext(), bookId);
            resolveWithState(call, snap);
        });
    }

    @PluginMethod
    public void getState(PluginCall call) {
        runIo(call, () -> {
            JSONObject snap = IdleCacheController.reconcileAndGetSnapshot(getContext());
            resolveWithState(call, snap);
        });
    }

    @PluginMethod
    public void getInFlightCacheKey(PluginCall call) {
        JSObject ret = new JSObject();
        String key = IdleCacheController.getInFlightCacheKey();
        ret.put("cacheKey", key != null ? key : JSONObject.NULL);
        call.resolve(ret);
    }

    @PluginMethod
    public void hasCachedAudioBatch(PluginCall call) {
        final JSArray keys = call.getArray("keys");
        runIo(call, () -> {
            NativeAudioCacheStore audioStore = NativeAudioCacheStore.getInstance(getContext());
            JSONArray existing = new JSONArray();
            if (keys != null) {
                for (int i = 0; i < keys.length(); i++) {
                    String key = keys.optString(i, "");
                    if (audioStore.has(key)) {
                        existing.put(key);
                    }
                }
            }
            JSObject ret = new JSObject();
            ret.put("existingKeys", existing);
            call.resolve(ret);
        });
    }

    /** 将 IndexedDB 已命中的音频导入原生文件缓存（双缓存交接一致性，避免原生再次合成） */
    @PluginMethod
    public void importCachedAudio(PluginCall call) {
        String key = call.getString("key", "");
        String bookId = call.getString("bookId", "");
        String mimeType = call.getString("mimeType", "audio/wav");
        String base64 = call.getString("base64", "");
        if (key == null || key.isEmpty() || bookId == null || bookId.isEmpty() || base64 == null || base64.isEmpty()) {
            call.reject("缺少 importCachedAudio 参数");
            return;
        }
        runIo(call, () -> {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                NativeAudioCacheStore.getInstance(getContext()).put(key, bookId, mimeType, bytes);
                JSObject ret = new JSObject();
                ret.put("stored", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("importCachedAudio 失败: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void readCachedAudio(PluginCall call) {
        final String key = call.getString("key", "");
        runIo(call, () -> {
            NativeAudioCacheStore.AudioRecord rec = NativeAudioCacheStore.getInstance(getContext()).read(key);
            JSObject ret = new JSObject();
            if (rec == null) {
                ret.put("found", false);
                call.resolve(ret);
                return;
            }
            ret.put("found", true);
            ret.put("key", rec.key);
            ret.put("bookId", rec.bookId);
            ret.put("mimeType", rec.mimeType);
            ret.put("sizeBytes", rec.bytes.length);
            ret.put("createdAt", rec.createdAt);
            ret.put("base64", Base64.encodeToString(rec.bytes, Base64.NO_WRAP));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void deleteCachedAudio(PluginCall call) {
        final String key = call.getString("key", "");
        runIo(call, () -> {
            NativeAudioCacheStore.getInstance(getContext()).delete(key);
            call.resolve();
        });
    }

    @PluginMethod
    public void clearBookCache(PluginCall call) {
        final String bookId = call.getString("bookId", "");
        runIo(call, () -> {
            if (bookId != null && !bookId.isEmpty()) {
                IdleCacheController.manualStop(getContext(), bookId);
                NativeAudioCacheStore.getInstance(getContext()).clearBook(bookId);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void clearAllCache(PluginCall call) {
        runIo(call, () -> {
            IdleCacheController.manualStop(getContext(), null);
            NativeAudioCacheStore.getInstance(getContext()).clearAll();
            call.resolve();
        });
    }

    @PluginMethod
    public void getCacheStats(PluginCall call) {
        final String bookId = call.getString("bookId");
        runIo(call, () -> {
            NativeAudioCacheStore.CacheStats stats = NativeAudioCacheStore.getInstance(getContext()).getStats(bookId);
            JSObject ret = new JSObject();
            ret.put("count", stats.count);
            ret.put("sizeBytes", stats.sizeBytes);
            call.resolve(ret);
        });
    }

    private interface IoTask {
        void run() throws Exception;
    }

    private void runIo(PluginCall call, IoTask task) {
        ExecutorService executor = ioExecutor;
        if (executor == null || executor.isShutdown()) {
            call.reject("后台缓存插件未就绪");
            return;
        }
        executor.execute(() -> {
            try {
                task.run();
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "原生后台缓存操作失败", e);
            }
        });
    }

    private static void resolveWithState(PluginCall call, JSONObject snap) throws Exception {
        JSObject ret = new JSObject();
        if (snap != null) {
            ret.put("state", JSObject.fromJSONObject(snap));
        } else {
            ret.put("state", JSONObject.NULL);
        }
        call.resolve(ret);
    }
}
