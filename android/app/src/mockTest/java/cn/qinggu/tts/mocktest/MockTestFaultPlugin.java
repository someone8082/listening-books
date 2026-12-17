package cn.qinggu.tts.mocktest;

import cn.qinggu.tts.backup.BackupStore;
import cn.qinggu.tts.idlecache.IdleCacheDiagnostics;
import cn.qinggu.tts.idlecache.NativeAudioCacheStore;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import org.json.JSONObject;

/**
 * 仅限 mockTest 构建变体打包的受控故障注入与直读诊断插件。
 *
 * 安全边界：
 * - 位于 android/app/src/mockTest/java/，debug / preview / release 构建产物完全不包含此类；
 * - 不新增对外暴露 Android 组件，不新增权限，不接受任意路径输入；
 * - 所有操作严格限定在应用自身 backup/ 目录与内存故障标志位内。
 */
@CapacitorPlugin(name = "MockTestFault")
public final class MockTestFaultPlugin extends Plugin {

    private static final Pattern GEN_FILE_PATTERN = Pattern.compile("^gen-(\\d{6})\\.enc$");

    private static final AtomicBoolean failKeystore = new AtomicBoolean(false);
    private static final AtomicBoolean failDiskSpace = new AtomicBoolean(false);
    private static final AtomicBoolean failWriteOnce = new AtomicBoolean(false);

    @Override
    public void load() {
        BackupStore.setFaultHooks(
            new BackupStore.FaultHooks() {
                @Override
                public boolean shouldFailKeystore() {
                    return failKeystore.get();
                }

                @Override
                public boolean shouldFailDiskSpace() {
                    return failDiskSpace.get();
                }

                @Override
                public boolean consumeWriteCrash() {
                    return failWriteOnce.getAndSet(false);
                }
            }
        );
    }

    @PluginMethod
    public void resetFaults(PluginCall call) {
        failKeystore.set(false);
        failDiskSpace.set(false);
        failWriteOnce.set(false);
        NativeAudioCacheStore.setFailNextDeleteForMockTest(false);
        JSObject ret = new JSObject();
        ret.put("reset", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void injectKeystoreUnavailable(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        failKeystore.set(enabled);
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    @PluginMethod
    public void injectDiskFull(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        failDiskSpace.set(enabled);
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    @PluginMethod
    public void injectWriteCrash(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        failWriteOnce.set(enabled);
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    @PluginMethod
    public void injectNativeAudioDeleteFailure(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", true));
        NativeAudioCacheStore.setFailNextDeleteForMockTest(enabled);
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    /** 仅破坏 backup/manifests/ 下编号最大的世代清单文件（用于 D08-02 复测） */
    @PluginMethod
    public void corruptLatestBackupManifest(PluginCall call) {
        try {
            File manifestsDir = new File(BackupStore.getInstance(getContext()).getRootDir(), "manifests");
            File[] files = manifestsDir.listFiles((dir, name) -> GEN_FILE_PATTERN.matcher(name).matches());
            if (files == null || files.length == 0) {
                call.reject("未找到可破坏的备份世代文件");
                return;
            }
            Arrays.sort(files, (a, b) -> b.getName().compareTo(a.getName()));
            File latest = files[0];
            try (FileOutputStream fos = new FileOutputStream(latest)) {
                fos.write("MOCK_CORRUPT_MANIFEST".getBytes(StandardCharsets.UTF_8));
                fos.flush();
            }
            JSObject ret = new JSObject();
            ret.put("corruptedFile", latest.getName());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("破坏最新备份清单失败: " + e.getMessage(), e);
        }
    }

    /** 仅破坏 backup/manifests/index.enc（用于 D08-12 索引损坏重扫复测） */
    @PluginMethod
    public void corruptBackupIndex(PluginCall call) {
        try {
            File indexFile = new File(
                new File(BackupStore.getInstance(getContext()).getRootDir(), "manifests"),
                "index.enc"
            );
            try (FileOutputStream fos = new FileOutputStream(indexFile)) {
                fos.write("MOCK_CORRUPT_INDEX".getBytes(StandardCharsets.UTF_8));
                fos.flush();
            }
            JSObject ret = new JSObject();
            ret.put("corrupted", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("破坏备份索引失败: " + e.getMessage(), e);
        }
    }

    /** 直读原生内存/状态诊断（无需切换设置页，降低模拟器 CDP 导航风险） */
    @PluginMethod
    public void getMemoryDiagnostics(PluginCall call) {
        try {
            BackupStore store = BackupStore.getInstance(getContext());
            JSONObject payload = new JSONObject();
            payload.put("backupStatus", store.getStatus());
            payload.put("backupEvents", store.getDiagnosticsEvents());
            payload.put("idleCacheEvents", IdleCacheDiagnostics.snapshot(getContext()));
            payload.put("pid", android.os.Process.myPid());
            call.resolve(JSObject.fromJSONObject(payload));
        } catch (Exception e) {
            call.reject("读取原生诊断失败: " + e.getMessage(), e);
        }
    }
}
