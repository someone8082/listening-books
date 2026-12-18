package cn.qinggu.tts.backup;

import android.util.Base64;
import androidx.annotation.Nullable;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 本地加密自动备份 Capacitor 原生插件（NativeBackup）。
 *
 * 所有文件 I/O 与 AES-GCM 加解密统一在后台单线程执行器运行，不阻塞 UI 主线程。
 */
@CapacitorPlugin(name = "NativeBackup")
public final class NativeBackupPlugin extends Plugin {

    private ExecutorService ioExecutor;

    @Override
    public void load() {
        ioExecutor = Executors.newSingleThreadExecutor();
    }

    @Override
    protected void handleOnDestroy() {
        if (ioExecutor != null) {
            ioExecutor.shutdownNow();
            ioExecutor = null;
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        runIo(call, () -> {
            JSONObject status = BackupStore.getInstance(getContext()).getStatus();
            call.resolve(JSObject.fromJSONObject(status));
        });
    }

    @PluginMethod
    public void putChunk(PluginCall call) {
        final String category = call.getString("category", "");
        final String key = call.getString("key", "");
        final String text = call.getString("text");
        final String base64 = call.getString("base64");
        final String expectedSha256 = call.getString("sha256");

        if (category == null || category.isEmpty() || key == null || key.isEmpty()) {
            call.reject("缺少 category 或 key 参数");
            return;
        }
        if (text == null && base64 == null) {
            call.reject("缺少 text 或 base64 数据");
            return;
        }

        runIo(call, () -> {
            byte[] bytes = base64 != null
                ? Base64.decode(base64, Base64.DEFAULT)
                : text.getBytes(StandardCharsets.UTF_8);
            String sha = BackupStore.getInstance(getContext()).putChunk(category, key, bytes, expectedSha256);
            JSObject ret = new JSObject();
            ret.put("sha256", sha);
            ret.put("sizeBytes", bytes.length);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void hasChunks(PluginCall call) {
        final String category = call.getString("category", "");
        final JSArray keysArr = call.getArray("keys");
        final JSObject hashesObj = call.getObject("expectedHashes");
        if (category == null || category.isEmpty()) {
            call.reject("缺少 category 参数");
            return;
        }
        runIo(call, () -> {
            List<String> keys = new ArrayList<>();
            if (keysArr != null) {
                for (int i = 0; i < keysArr.length(); i++) {
                    String k = keysArr.optString(i, "");
                    if (!k.isEmpty()) keys.add(k);
                }
            }
            java.util.Map<String, String> expectedHashes = null;
            if (hashesObj != null) {
                expectedHashes = new java.util.HashMap<>();
                java.util.Iterator<String> it = hashesObj.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    String v = hashesObj.optString(k, "");
                    if (!v.isEmpty()) expectedHashes.put(k, v);
                }
            }
            List<String> existing = BackupStore.getInstance(getContext()).hasChunks(category, keys, expectedHashes);
            JSObject ret = new JSObject();
            ret.put("existingKeys", new JSONArray(existing));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        final String category = call.getString("category", "");
        final String key = call.getString("key", "");
        final String encoding = call.getString("encoding", "utf8");
        if (category == null || category.isEmpty() || key == null || key.isEmpty()) {
            call.reject("缺少 category 或 key 参数");
            return;
        }
        runIo(call, () -> {
            byte[] plain = BackupStore.getInstance(getContext()).readChunk(category, key);
            JSObject ret = new JSObject();
            ret.put("sha256", BackupCrypto.sha256Hex(plain));
            ret.put("sizeBytes", plain.length);
            if ("base64".equals(encoding)) {
                ret.put("base64", Base64.encodeToString(plain, Base64.NO_WRAP));
            } else {
                ret.put("text", new String(plain, StandardCharsets.UTF_8));
            }
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void commitGeneration(PluginCall call) {
        final JSObject manifest = call.getObject("manifest");
        final int retainCount = call.getInt("retainCount", BackupStore.MIN_RETAINED_GENERATIONS);
        final Integer expectedLatestGeneration = call.getInt("expectedLatestGeneration");
        final Long expectedRestoreEpoch = extractOptionalLong(call.getData(), "expectedRestoreEpoch");
        final boolean allowMissingOverride = Boolean.TRUE.equals(call.getBoolean("allowMissingOverride", false));
        if (manifest == null) {
            call.reject("缺少 manifest 参数");
            return;
        }
        runIo(call, () -> {
            JSONObject committed = BackupStore.getInstance(getContext())
                .commitGeneration(
                    manifest,
                    retainCount,
                    expectedLatestGeneration,
                    expectedRestoreEpoch,
                    allowMissingOverride
                );
            call.resolve(JSObject.fromJSONObject(committed));
        });
    }

    @PluginMethod
    public void listGenerations(PluginCall call) {
        runIo(call, () -> {
            JSONObject ret = BackupStore.getInstance(getContext()).listGenerations();
            call.resolve(JSObject.fromJSONObject(ret));
        });
    }

    @PluginMethod
    public void readGenerationManifest(PluginCall call) {
        final Integer generation = call.getInt("generation");
        if (generation == null || generation <= 0) {
            call.reject("缺少合法 generation 参数");
            return;
        }
        runIo(call, () -> {
            JSONObject manifest = BackupStore.getInstance(getContext()).readGenerationManifest(generation);
            call.resolve(JSObject.fromJSONObject(manifest));
        });
    }

    @PluginMethod
    public void verifyGeneration(PluginCall call) {
        final Integer generation = call.getInt("generation");
        if (generation == null || generation <= 0) {
            call.reject("缺少合法 generation 参数");
            return;
        }
        runIo(call, () -> {
            JSONObject report = BackupStore.getInstance(getContext()).verifyGeneration(generation);
            call.resolve(JSObject.fromJSONObject(report));
        });
    }

    @PluginMethod
    public void savePreRestoreSnapshot(PluginCall call) {
        final JSObject manifest = call.getObject("manifest");
        if (manifest == null) {
            call.reject("缺少 manifest 参数");
            return;
        }
        runIo(call, () -> {
            BackupStore.getInstance(getContext()).savePreRestoreSnapshot(manifest);
            JSObject ret = new JSObject();
            ret.put("saved", true);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void readPreRestoreSnapshot(PluginCall call) {
        runIo(call, () -> {
            JSONObject manifest = BackupStore.getInstance(getContext()).readPreRestoreSnapshot();
            JSObject ret = new JSObject();
            ret.put("manifest", manifest != null ? JSObject.fromJSONObject(manifest) : JSONObject.NULL);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void clearPreRestoreSnapshot(PluginCall call) {
        runIo(call, () -> {
            BackupStore.getInstance(getContext()).clearPreRestoreSnapshot();
            call.resolve();
        });
    }

    @PluginMethod
    public void recordOperation(PluginCall call) {
        final String opId = call.getString("opId", "");
        final String type = call.getString("type", "");
        final String targetId = call.getString("targetId", "");
        final JSObject extra = call.getObject("extra");
        if (opId == null || opId.isEmpty() || type == null || type.isEmpty()) {
            call.reject("缺少 opId 或 type 参数");
            return;
        }
        runIo(call, () -> {
            BackupStore.getInstance(getContext()).recordOperation(opId, type, targetId, extra);
            call.resolve();
        });
    }

    @PluginMethod
    public void updateOperationStatus(PluginCall call) {
        final String opId = call.getString("opId", "");
        final String status = call.getString("status", "");
        final Boolean emptyIntent = call.getBoolean("emptyLibraryIntent");
        final String phase = call.getString("phase");
        if (opId == null || opId.isEmpty() || status == null || status.isEmpty()) {
            call.reject("缺少 opId 或 status 参数");
            return;
        }
        runIo(call, () -> {
            BackupStore.getInstance(getContext()).updateOperationStatus(opId, status, emptyIntent, phase);
            call.resolve();
        });
    }

    @PluginMethod
    public void reportBackgroundFailure(PluginCall call) {
        final String detail = call.getString("detail", "");
        BackupStore.getInstance(getContext()).reportBackgroundFailure(detail);
        call.resolve();
    }

    @PluginMethod
    public void setEmptyLibraryIntent(PluginCall call) {
        final boolean emptyIntent = Boolean.TRUE.equals(call.getBoolean("emptyLibraryIntent", false));
        runIo(call, () -> {
            BackupStore.getInstance(getContext()).setEmptyLibraryIntent(emptyIntent);
            call.resolve();
        });
    }

    @PluginMethod
    public void getOperationLog(PluginCall call) {
        runIo(call, () -> {
            JSONObject opLog = BackupStore.getInstance(getContext()).getOperationLog();
            call.resolve(JSObject.fromJSONObject(opLog));
        });
    }

    @PluginMethod
    public void beginRestore(PluginCall call) {
        long epoch = BackupStore.getInstance(getContext()).beginRestore();
        JSObject ret = new JSObject();
        ret.put("restoreInProgress", true);
        ret.put("restoreEpoch", epoch);
        call.resolve(ret);
    }

    @PluginMethod
    public void endRestore(PluginCall call) {
        BackupStore.getInstance(getContext()).endRestore();
        JSObject ret = new JSObject();
        ret.put("restoreInProgress", false);
        ret.put("restoreEpoch", BackupStore.getInstance(getContext()).getRestoreEpoch());
        call.resolve(ret);
    }

    @PluginMethod
    public void getRestoreState(PluginCall call) {
        BackupStore store = BackupStore.getInstance(getContext());
        JSObject ret = new JSObject();
        ret.put("restoreInProgress", store.isRestoreInProgress());
        ret.put("restoreEpoch", store.getRestoreEpoch());
        call.resolve(ret);
    }

    @PluginMethod
    public void getDiagnostics(PluginCall call) {
        BackupStore store = BackupStore.getInstance(getContext());
        JSObject ret = new JSObject();
        ret.put("events", store.getDiagnosticsEvents());
        try {
            ret.put("perfMetrics", JSObject.fromJSONObject(store.getPerfMetrics()));
        } catch (Exception ignored) {
            // 性能指标序列化失败不影响基础诊断返回
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void getPerfMetrics(PluginCall call) {
        try {
            JSONObject metrics = BackupStore.getInstance(getContext()).getPerfMetrics();
            call.resolve(JSObject.fromJSONObject(metrics));
        } catch (Exception e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "读取备份性能指标失败", e);
        }
    }

    /**
     * Capacitor 的 PluginCall.getLong() 仅接受 instanceof Long，但 org.json 会把小整数（如 0/1）解析为 Integer，
     * 导致 call.getLong("expectedRestoreEpoch") 静默返回 null。此处统一按 Number / String 提取。
     */
    @Nullable
    static Long extractOptionalLong(@Nullable JSONObject data, @Nullable String key) {
        if (data == null || key == null || !data.has(key) || data.isNull(key)) {
            return null;
        }
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        if (raw instanceof String) {
            try {
                return Long.parseLong(((String) raw).trim());
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    private interface IoTask {
        void run() throws Exception;
    }

    private void runIo(PluginCall call, IoTask task) {
        ExecutorService executor = ioExecutor;
        if (executor == null || executor.isShutdown()) {
            call.reject("本地备份插件未就绪");
            return;
        }
        final long submittedNanos = System.nanoTime();
        final android.content.Context appCtx = getContext().getApplicationContext();
        executor.execute(() -> {
            BackupStore.getInstance(appCtx).recordQueueWaitNanos(System.nanoTime() - submittedNanos);
            try {
                task.run();
            } catch (BackupCrypto.KeystoreUnavailableException e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Keystore 不可用", "KEYSTORE_UNAVAILABLE", e);
            } catch (BackupStore.StaleGenerationException e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "并发备份世代冲突", "STALE_GENERATION", e);
            } catch (BackupStore.RestoreBarrierException e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "恢复屏障拦截过期备份", "RESTORE_BARRIER", e);
            } catch (BackupStore.UnexpectedDataLossException e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "检测到意外数据缺失，拒绝覆盖历史备份", "UNEXPECTED_DATA_LOSS", e);
            } catch (BackupStore.ImmutableChunkConflictException e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "不可变分片键冲突", "IMMUTABLE_CONFLICT", e);
            } catch (BackupStore.InsufficientSpaceException e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "存储空间不足", "INSUFFICIENT_SPACE", e);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "本地备份操作失败", e);
            }
        });
    }
}
