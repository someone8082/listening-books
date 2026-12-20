package cn.qinggu.tts.credentials;

import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.security.KeyStore;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.json.JSONObject;

/**
 * V2.0 M2 Android Keystore 凭据库 Capacitor 原生插件（SecureCredential）。
 *
 * - 独立密钥别名 qinggu_credentials_aes256_v1（与自动备份 qinggu_auto_backup_aes256_v1 物理隔离）
 * - 落盘 files/credentials/vault.enc（应用私有目录；allowBackup=false 与 dataExtractionRules 保护）
 * - 所有 I/O 在单线程后台执行器执行，不阻塞 UI 主线程
 * - Keystore 不可用时明确 reject（不静默清空用户已有 Key）
 */
@CapacitorPlugin(name = "SecureCredential")
public final class SecureCredentialPlugin extends Plugin {

    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private ExecutorService ioExecutor;
    private SecretKey cachedKey;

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

    private interface IoTask {
        void run() throws Exception;
    }

    private void runIo(PluginCall call, IoTask task) {
        ioExecutor.execute(() -> {
            try {
                synchronized (CredentialVault.LOCK) { task.run(); }
            } catch (Exception e) {
                call.reject(e.getMessage() == null ? "SecureCredential 失败" : e.getMessage(), e);
            }
        });
    }

    private synchronized SecretKey getOrCreateKey() throws Exception {
        if (cachedKey != null) return cachedKey;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            throw new IllegalStateException("当前 Android 版本不支持 AndroidKeyStore AES-GCM");
        }
        KeyStore keyStore = KeyStore.getInstance(ANDROID_KEYSTORE);
        keyStore.load(null);
        if (keyStore.containsAlias(CredentialVault.KEY_ALIAS)) {
            KeyStore.Entry entry = keyStore.getEntry(CredentialVault.KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                cachedKey = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                return cachedKey;
            }
            throw new IllegalStateException("AndroidKeyStore 凭据密钥条目类型异常");
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            CredentialVault.KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build();
        generator.init(spec);
        cachedKey = generator.generateKey();
        return cachedKey;
    }

    private CredentialVault vault() throws Exception {
        File file = new File(getContext().getFilesDir(), "credentials/vault.enc");
        return new CredentialVault(file, getOrCreateKey());
    }

    public static String resolve(android.content.Context context, String service, String ref, String url) {
        if (!ref.startsWith("cred:" + service + ":")) return "";
        synchronized (CredentialVault.LOCK) {
            try {
                KeyStore store = KeyStore.getInstance(ANDROID_KEYSTORE);
                store.load(null);
                SecretKey key = (SecretKey) store.getKey(CredentialVault.KEY_ALIAS, null);
                if (key == null) return "";
                File file = new File(context.getFilesDir(), "credentials/vault.enc");
                String value = new CredentialVault(file, key).get(ref);
                if (value == null) return "";
                JSONObject record = new JSONObject(value);
                if (!url.equals(record.getString("target"))) return "";
                return record.getString("apiKey");
            } catch (Exception unavailable) {
                return "";
            }
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        runIo(call, () -> {
            JSObject ret = new JSObject();
            File file = new File(getContext().getFilesDir(), "credentials/vault.enc");
            boolean available;
            try {
                getOrCreateKey();
                available = true;
            } catch (Exception e) {
                available = false;
            }
            ret.put("available", available);
            ret.put("alias", CredentialVault.KEY_ALIAS);
            ret.put("vaultPath", file.getAbsolutePath());
            ret.put("exists", file.exists());
            try {
                ret.put("count", available ? vault().size() : 0);
            } catch (Exception e) {
                ret.put("count", 0);
            }
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void get(PluginCall call) {
        String ref = call.getString("ref");
        if (ref == null || ref.isEmpty()) {
            call.reject("缺少 ref 参数");
            return;
        }
        runIo(call, () -> {
            JSObject ret = new JSObject();
            ret.put("value", vault().get(ref));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void set(PluginCall call) {
        String ref = call.getString("ref");
        String value = call.getString("value");
        if (ref == null || ref.isEmpty()) {
            call.reject("缺少 ref 参数");
            return;
        }
        runIo(call, () -> {
            vault().put(ref, value == null ? "" : value);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String ref = call.getString("ref");
        if (ref == null || ref.isEmpty()) {
            call.reject("缺少 ref 参数");
            return;
        }
        runIo(call, () -> {
            vault().remove(ref);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void migrate(PluginCall call) {
        JSArray entries = call.getArray("entries");
        if (entries == null) {
            call.reject("缺少 entries 参数");
            return;
        }
        runIo(call, () -> {
            CredentialVault v = vault();
            int migrated = 0;
            for (int i = 0; i < entries.length(); i++) {
                JSONObject entry = entries.optJSONObject(i);
                if (entry == null) continue;
                String ref = entry.optString("ref", "");
                String value = entry.optString("value", "");
                if (ref.isEmpty() || value.isEmpty()) continue;
                v.put(ref, value);
                if (value.equals(v.get(ref))) migrated += 1;
            }
            JSObject ret = new JSObject();
            ret.put("migrated", migrated);
            call.resolve(ret);
        });
    }
}
