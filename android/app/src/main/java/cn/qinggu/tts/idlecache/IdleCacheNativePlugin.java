package cn.qinggu.tts.idlecache;

import android.Manifest;
import android.os.Build;
import android.util.Base64;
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
    private IdleCacheStore.StateListener stateListener;

    @Override
    public void load() {
        ioExecutor = Executors.newSingleThreadExecutor();
        stateListener = snapshot -> {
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
        // 延后到后台单线程再触盘/建目录，避免在 load()（主线程）构造 Store 时同步 mkdirs 触发 StrictMode/ANR
        ioExecutor.execute(() -> IdleCacheStore.getInstance(getContext()).addListener(stateListener));
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (ioExecutor == null || ioExecutor.isShutdown()) {
            return;
        }
        ioExecutor.execute(() -> {
            JSONObject snapshot = IdleCacheController.reconcileAndGetSnapshot(getContext());
            if (snapshot != null && stateListener != null) {
                stateListener.onStateChanged(snapshot);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        if (stateListener != null) {
            IdleCacheStore.getInstance(getContext()).removeListener(stateListener);
            stateListener = null;
        }
        if (ioExecutor != null) {
            ioExecutor.shutdownNow();
            ioExecutor = null;
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getNotificationPermissionStatus(PluginCall call) {
        JSObject ret = new JSObject();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            ret.put("state", "granted");
            call.resolve(ret);
            return;
        }
        boolean granted = IdleCacheNotifier.hasPostNotificationPermission(getContext());
        ret.put("state", granted ? "granted" : "prompt");
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject ret = new JSObject();
            ret.put("state", "granted");
            call.resolve(ret);
            return;
        }
        if (IdleCacheNotifier.hasPostNotificationPermission(getContext())) {
            JSObject ret = new JSObject();
            ret.put("state", "granted");
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        boolean granted = IdleCacheNotifier.hasPostNotificationPermission(getContext());
        ret.put("state", granted ? "granted" : "denied");
        call.resolve(ret);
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
    public void pause(PluginCall call) {
        final boolean forPlayback = Boolean.TRUE.equals(call.getBoolean("forPlayback", false));
        final String reason = call.getString("reason", "已暂停缓存，待办章节与已缓存音频均已保留。");
        runIo(call, () -> {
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
