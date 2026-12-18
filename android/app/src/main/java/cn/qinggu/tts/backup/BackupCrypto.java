package cn.qinggu.tts.backup;

import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import androidx.annotation.NonNull;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 本地自动备份加解密组件（默认强制 Android Keystore + AES-256-GCM）。
 *
 * 二进制密文格式：
 * [MAGIC "QGBK" (4B)] [VERSION = 1 (1B)] [IV_LEN = 12 (1B)] [IV (12B)] [CIPHERTEXT + 16B GCM TAG]
 *
 * 安全约束：
 * - 密钥由 AndroidKeyStore 托管，绝不导出、绝不写入备份文件、日志或前端配置；
 * - 每次加密强制使用独立随机 12 字节 IV/nonce；
 * - 密钥不可用时显式抛出 {@link KeystoreUnavailableException}，绝不降级明文写入。
 */
public final class BackupCrypto {

    public static final byte[] MAGIC = new byte[] { 'Q', 'G', 'B', 'K' };
    public static final byte FORMAT_VERSION = 1;
    public static final int GCM_IV_BYTES = 12;
    public static final int GCM_TAG_BITS = 128;
    public static final int HEADER_BYTES = 4 + 1 + 1 + GCM_IV_BYTES;
    public static final String KEY_ALIAS = "qinggu_auto_backup_aes256_v1";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";

    /** 密钥不可用（Keystore 异常、密钥丢失或被故障注入阻塞） */
    public static final class KeystoreUnavailableException extends IOException {
        public KeystoreUnavailableException(String message, Throwable cause) {
            super(message, cause);
        }

        public KeystoreUnavailableException(String message) {
            super(message);
        }
    }

    /** 密文损坏或认证标签校验失败 */
    public static final class CorruptCiphertextException extends IOException {
        public CorruptCiphertextException(String message, Throwable cause) {
            super(message, cause);
        }

        public CorruptCiphertextException(String message) {
            super(message);
        }
    }

    /** 可注入的密钥提供者（生产默认 AndroidKeyStore；JVM 单测可注入内存 AES 密钥） */
    public interface KeyProvider {
        @NonNull
        SecretKey getOrCreateKey() throws KeystoreUnavailableException;

        boolean usesKeyStoreGeneratedIv();
    }

    private final KeyProvider keyProvider;
    private final SecureRandom secureRandom = new SecureRandom();

    private final java.util.concurrent.atomic.AtomicLong keystoreCalls = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong keystoreNanos = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong encryptCount = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong encryptNanos = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong encryptBytes = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong decryptCount = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong decryptNanos = new java.util.concurrent.atomic.AtomicLong(0L);
    private final java.util.concurrent.atomic.AtomicLong decryptBytes = new java.util.concurrent.atomic.AtomicLong(0L);
    private static final java.util.concurrent.atomic.AtomicLong sha256Count = new java.util.concurrent.atomic.AtomicLong(0L);
    private static final java.util.concurrent.atomic.AtomicLong sha256Nanos = new java.util.concurrent.atomic.AtomicLong(0L);

    public BackupCrypto() {
        this(new AndroidKeyStoreProvider());
    }

    public BackupCrypto(@NonNull KeyProvider keyProvider) {
        this.keyProvider = keyProvider;
    }

    private SecretKey acquireKeyTimed() throws KeystoreUnavailableException {
        long t0 = System.nanoTime();
        try {
            return keyProvider.getOrCreateKey();
        } finally {
            keystoreCalls.incrementAndGet();
            keystoreNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private void invalidateProviderCacheIfSupported() {
        if (keyProvider instanceof AndroidKeyStoreProvider) {
            ((AndroidKeyStoreProvider) keyProvider).invalidateCache();
        }
    }

    @NonNull
    public org.json.JSONObject getMetricsSnapshot() throws org.json.JSONException {
        org.json.JSONObject obj = new org.json.JSONObject();
        obj.put("keystoreCalls", keystoreCalls.get());
        obj.put("keystoreMs", Math.round(keystoreNanos.get() / 1_000_000.0));
        obj.put("encryptCount", encryptCount.get());
        obj.put("encryptMs", Math.round(encryptNanos.get() / 1_000_000.0));
        obj.put("encryptBytes", encryptBytes.get());
        obj.put("decryptCount", decryptCount.get());
        obj.put("decryptMs", Math.round(decryptNanos.get() / 1_000_000.0));
        obj.put("decryptBytes", decryptBytes.get());
        obj.put("sha256Count", sha256Count.get());
        obj.put("sha256Ms", Math.round(sha256Nanos.get() / 1_000_000.0));
        return obj;
    }

    public boolean isKeyAvailable() {
        try {
            acquireKeyTimed();
            return true;
        } catch (KeystoreUnavailableException e) {
            return false;
        }
    }

    @NonNull
    public byte[] encrypt(@NonNull byte[] plaintext) throws IOException {
        SecretKey key = acquireKeyTimed();
        long t0 = System.nanoTime();
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            byte[] iv;
            if (keyProvider.usesKeyStoreGeneratedIv()) {
                cipher.init(Cipher.ENCRYPT_MODE, key);
                iv = cipher.getIV();
                if (iv == null || iv.length != GCM_IV_BYTES) {
                    throw new KeystoreUnavailableException("Keystore 未返回 12 字节随机 GCM IV");
                }
            } else {
                iv = new byte[GCM_IV_BYTES];
                secureRandom.nextBytes(iv);
                cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
            }
            byte[] ciphertext = cipher.doFinal(plaintext);
            byte[] out = new byte[HEADER_BYTES + ciphertext.length];
            System.arraycopy(MAGIC, 0, out, 0, 4);
            out[4] = FORMAT_VERSION;
            out[5] = (byte) iv.length;
            System.arraycopy(iv, 0, out, 6, iv.length);
            System.arraycopy(ciphertext, 0, out, HEADER_BYTES, ciphertext.length);
            return out;
        } catch (KeystoreUnavailableException e) {
            invalidateProviderCacheIfSupported();
            throw e;
        } catch (GeneralSecurityException | RuntimeException e) {
            invalidateProviderCacheIfSupported();
            throw new KeystoreUnavailableException("备份加密失败（Keystore 不可用或密钥异常）", e);
        } finally {
            encryptCount.incrementAndGet();
            encryptBytes.addAndGet(plaintext.length);
            encryptNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    @NonNull
    public byte[] decrypt(@NonNull byte[] encoded) throws IOException {
        if (encoded.length <= HEADER_BYTES + 16) {
            throw new CorruptCiphertextException("备份密文长度不足");
        }
        if (
            encoded[0] != MAGIC[0] ||
            encoded[1] != MAGIC[1] ||
            encoded[2] != MAGIC[2] ||
            encoded[3] != MAGIC[3]
        ) {
            throw new CorruptCiphertextException("备份密文魔数不匹配");
        }
        if (encoded[4] != FORMAT_VERSION) {
            throw new CorruptCiphertextException("不支持的备份密文版本: " + encoded[4]);
        }
        int ivLen = encoded[5] & 0xFF;
        if (ivLen != GCM_IV_BYTES) {
            throw new CorruptCiphertextException("非法 GCM IV 长度: " + ivLen);
        }
        byte[] iv = new byte[ivLen];
        System.arraycopy(encoded, 6, iv, 0, ivLen);
        int cipherOffset = 6 + ivLen;
        int cipherLen = encoded.length - cipherOffset;

        SecretKey key = acquireKeyTimed();
        long t0 = System.nanoTime();
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
            return cipher.doFinal(encoded, cipherOffset, cipherLen);
        } catch (GeneralSecurityException e) {
            throw new CorruptCiphertextException("备份解密或认证标签校验失败", e);
        } catch (RuntimeException e) {
            invalidateProviderCacheIfSupported();
            throw new KeystoreUnavailableException("解密期间 Keystore 异常", e);
        } finally {
            decryptCount.incrementAndGet();
            decryptBytes.addAndGet(cipherLen);
            decryptNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    @NonNull
    public static String sha256Hex(@NonNull byte[] data) {
        long t0 = System.nanoTime();
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(data);
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >>> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 不可用", e);
        } finally {
            sha256Count.incrementAndGet();
            sha256Nanos.addAndGet(System.nanoTime() - t0);
        }
    }

    /** Android 系统 Keystore 密钥提供者（AES-256-GCM，随机 IV 强制开启，进程内缓存不透明句柄避免高频 Binder IPC） */
    public static final class AndroidKeyStoreProvider implements KeyProvider {

        private volatile SecretKey cachedKey;

        public void invalidateCache() {
            cachedKey = null;
        }

        @Override
        @NonNull
        public SecretKey getOrCreateKey() throws KeystoreUnavailableException {
            SecretKey existingCached = cachedKey;
            if (existingCached != null) {
                return existingCached;
            }
            synchronized (this) {
                if (cachedKey != null) {
                    return cachedKey;
                }
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    throw new KeystoreUnavailableException("当前 Android 版本低于 API 23，不支持 AndroidKeyStore AES-GCM");
                }
                try {
                    KeyStore keyStore = KeyStore.getInstance(ANDROID_KEYSTORE);
                    keyStore.load(null);
                    if (keyStore.containsAlias(KEY_ALIAS)) {
                        KeyStore.Entry entry = keyStore.getEntry(KEY_ALIAS, null);
                        if (entry instanceof KeyStore.SecretKeyEntry) {
                            SecretKey existing = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                            if (existing != null) {
                                cachedKey = existing;
                                return existing;
                            }
                        }
                        throw new KeystoreUnavailableException("AndroidKeyStore 密钥条目类型异常");
                    }
                    KeyGenerator keyGenerator = KeyGenerator.getInstance(
                        KeyProperties.KEY_ALGORITHM_AES,
                        ANDROID_KEYSTORE
                    );
                    KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                        KEY_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
                    )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .setRandomizedEncryptionRequired(true)
                        .build();
                    keyGenerator.init(spec);
                    SecretKey created = keyGenerator.generateKey();
                    if (created == null) {
                        throw new KeystoreUnavailableException("生成 AndroidKeyStore 密钥返回空");
                    }
                    cachedKey = created;
                    return created;
                } catch (KeystoreUnavailableException e) {
                    throw e;
                } catch (Exception e) {
                    throw new KeystoreUnavailableException("AndroidKeyStore 访问失败", e);
                }
            }
        }

        @Override
        public boolean usesKeyStoreGeneratedIv() {
            return true;
        }
    }
}
