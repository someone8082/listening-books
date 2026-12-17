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

    public BackupCrypto() {
        this(new AndroidKeyStoreProvider());
    }

    public BackupCrypto(@NonNull KeyProvider keyProvider) {
        this.keyProvider = keyProvider;
    }

    public boolean isKeyAvailable() {
        try {
            keyProvider.getOrCreateKey();
            return true;
        } catch (KeystoreUnavailableException e) {
            return false;
        }
    }

    @NonNull
    public byte[] encrypt(@NonNull byte[] plaintext) throws IOException {
        SecretKey key = keyProvider.getOrCreateKey();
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
            throw e;
        } catch (GeneralSecurityException | RuntimeException e) {
            throw new KeystoreUnavailableException("备份加密失败（Keystore 不可用或密钥异常）", e);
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

        SecretKey key = keyProvider.getOrCreateKey();
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
            return cipher.doFinal(encoded, cipherOffset, cipherLen);
        } catch (GeneralSecurityException e) {
            throw new CorruptCiphertextException("备份解密或认证标签校验失败", e);
        } catch (RuntimeException e) {
            throw new KeystoreUnavailableException("解密期间 Keystore 异常", e);
        }
    }

    @NonNull
    public static String sha256Hex(@NonNull byte[] data) {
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
        }
    }

    /** Android 系统 Keystore 密钥提供者（AES-256-GCM，随机 IV 强制开启） */
    public static final class AndroidKeyStoreProvider implements KeyProvider {

        @Override
        @NonNull
        public synchronized SecretKey getOrCreateKey() throws KeystoreUnavailableException {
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
                return created;
            } catch (KeystoreUnavailableException e) {
                throw e;
            } catch (Exception e) {
                throw new KeystoreUnavailableException("AndroidKeyStore 访问失败", e);
            }
        }

        @Override
        public boolean usesKeyStoreGeneratedIv() {
            return true;
        }
    }
}
