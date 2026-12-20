package cn.qinggu.tts.credentials;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import android.util.AtomicFile;
import java.io.FileOutputStream;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/**
 * V2.0 M2 凭据库文件存储（AES-256-GCM，密钥由 SecureCredentialPlugin 的 AndroidKeyStore 别名托管）。
 *
 * 落盘格式：[MAGIC "QGCV"(4B)][VER 1(1B)][IVLEN 12(1B)][IV(12B)][CIPHERTEXT+GCM TAG]
 * 与自动备份（BackupCrypto / BackupStore）物理隔离：独立密钥别名与独立 vault.enc 文件。
 */
public final class CredentialVault {

    public static final String KEY_ALIAS = "qinggu_credentials_aes256_v1";
    public static final byte[] MAGIC = new byte[] { 'Q', 'G', 'C', 'V' };
    public static final byte FORMAT_VERSION = 1;
    public static final int GCM_IV_BYTES = 12;
    public static final int GCM_TAG_BITS = 128;

    private final File file;
    private final SecretKey key;
    static final Object LOCK = new Object();

    public CredentialVault(File file, SecretKey key) {
        this.file = file;
        this.key = key;
    }

    public File getFile() {
        return file;
    }

    public JSONObject load() throws IOException {
        if (!file.exists() && !new File(file.getPath() + ".bak").exists()) return new JSONObject();
        try {
            byte[] encoded = new AtomicFile(file).readFully();
            byte[] plain = decrypt(key, encoded);
            return new JSONObject(new String(plain, StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new IOException("凭据库读取或解密失败", e);
        }
    }

    public void save(JSONObject map) throws IOException {
        try {
            File parent = file.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            byte[] plain = map.toString().getBytes(StandardCharsets.UTF_8);
            byte[] encoded = encrypt(key, plain);
            AtomicFile atomic = new AtomicFile(file);
            FileOutputStream out = atomic.startWrite();
            try {
                out.write(encoded);
                atomic.finishWrite(out);
            } catch (Exception failure) {
                atomic.failWrite(out);
                throw failure;
            }
        } catch (Exception e) {
            throw new IOException("凭据库加密写入失败", e);
        }
    }

    public String get(String ref) throws IOException {
        JSONObject map = load();
        return map.has(ref) && !map.isNull(ref) ? map.optString(ref, null) : null;
    }

    public void put(String ref, String value) throws IOException {
        JSONObject map = load();
        try {
            map.put(ref, value);
        } catch (org.json.JSONException e) {
            throw new IOException("凭据引用无效", e);
        }
        save(map);
    }

    public void remove(String ref) throws IOException {
        JSONObject map = load();
        map.remove(ref);
        save(map);
    }

    public int size() throws IOException {
        return load().length();
    }

    public byte[] encrypt(SecretKey key, byte[] plaintext) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        if (iv.length != GCM_IV_BYTES) throw new IOException("无效的 GCM IV 长度");
        byte[] ciphertext = cipher.doFinal(plaintext);
        ByteBuffer out = ByteBuffer.allocate(4 + 1 + 1 + GCM_IV_BYTES + ciphertext.length);
        out.put(MAGIC);
        out.put(FORMAT_VERSION);
        out.put((byte) GCM_IV_BYTES);
        out.put(iv);
        out.put(ciphertext);
        return out.array();
    }

    public static byte[] decrypt(SecretKey key, byte[] encoded) throws Exception {
        if (encoded.length < 4 + 1 + 1 + GCM_IV_BYTES + 16) {
            throw new IOException("凭据库密文长度不足");
        }
        if (encoded[0] != MAGIC[0] || encoded[1] != MAGIC[1] || encoded[2] != MAGIC[2] || encoded[3] != MAGIC[3]) {
            throw new IOException("凭据库密文魔数不匹配");
        }
        if (encoded[4] != FORMAT_VERSION) throw new IOException("不支持的凭据库密文版本");
        int ivLen = encoded[5] & 0xFF;
        if (ivLen != GCM_IV_BYTES) throw new IOException("非法 GCM IV 长度");
        byte[] iv = new byte[ivLen];
        System.arraycopy(encoded, 6, iv, 0, ivLen);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
        return cipher.doFinal(encoded, 6 + ivLen, encoded.length - 6 - ivLen);
    }
}
