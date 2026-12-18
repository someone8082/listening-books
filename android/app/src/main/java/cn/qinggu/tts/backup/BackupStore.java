package cn.qinggu.tts.backup;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Android 原生加密分片自动备份存储引擎（位于 context.getFilesDir()/backup/）。
 *
 * 设计保障：
 * - 独立于 Chromium WebView/IndexedDB 目录，受 allowBackup=false 保护；
 * - 默认强制 Android Keystore + AES-256-GCM 加密，临时文件与最终文件均不落明文；
 * - 不可变世代文件（gen-NNNNNN.enc）：写 .tmp → fsync → 回读解密+校验 → 原子 rename → 更新 index.enc → 滞后清理；
 * - 至少保留最近 2 个有效历史版本；恢复前快照写入独立 recovery/pre-restore.enc，不挤占正式版本；
 * - index.enc 损坏或缺失时自动扫描 manifests/gen-*.enc 重建有效世代列表；
 * - 原生加密操作意图日志（operations/op-log.enc）追踪删书/清库/删音色/恢复的 pending → committed 状态；
 * - 进程级 restoreInProgress + restoreEpoch 屏障，跨主 WebView 与后台 AI 解析 WebView 共享。
 */
public final class BackupStore {

    public static final String DIR_NAME = "backup";
    public static final int MIN_RETAINED_GENERATIONS = 2;
    public static final long DEFAULT_MIN_FREE_BYTES = 5L * 1024L * 1024L;
    private static final int MAX_DIAG_EVENTS = 40;
    private static final int MAX_OP_LOG_ENTRIES = 64;
    private static final Pattern GEN_FILE_PATTERN = Pattern.compile("^gen-(\\d{6})\\.enc$");

    /** 仅允许由 mockTest 构建变体或单元测试注册的故障钩子（main 默认 null，零开销） */
    public interface FaultHooks {
        boolean shouldFailKeystore();

        boolean shouldFailDiskSpace();

        boolean consumeWriteCrash();
    }

    /** 磁盘空间不足异常 */
    public static final class InsufficientSpaceException extends IOException {
        public final long availableBytes;
        public final long requiredBytes;

        public InsufficientSpaceException(long availableBytes, long requiredBytes) {
            super(
                "本地剩余存储空间不足（可用 " +
                availableBytes +
                " 字节，至少需要 " +
                requiredBytes +
                " 字节），已保留原有有效备份"
            );
            this.availableBytes = availableBytes;
            this.requiredBytes = requiredBytes;
        }
    }

    /** 并发提交冲突：磁盘已有更新世代，拒绝使用旧缓存覆盖 */
    public static final class StaleGenerationException extends IOException {
        public final int expectedGeneration;
        public final int actualGeneration;

        public StaleGenerationException(int expectedGeneration, int actualGeneration) {
            super(
                "检测到并发新备份世代（期望基线 v" +
                expectedGeneration +
                "，当前最新 v" +
                actualGeneration +
                "），需刷新后重试"
            );
            this.expectedGeneration = expectedGeneration;
            this.actualGeneration = actualGeneration;
        }
    }

    /** 不可变分片键冲突：拒绝用不同摘要覆盖已有合法分片 */
    public static final class ImmutableChunkConflictException extends IOException {
        public ImmutableChunkConflictException(String message) {
            super(message);
        }
    }

    /** 恢复屏障冲突：恢复正在进行或备份计算期间已完成恢复，拒绝提交旧快照 */
    public static final class RestoreBarrierException extends IOException {
        public final boolean restoreActive;
        public final long expectedEpoch;
        public final long actualEpoch;

        public RestoreBarrierException(boolean restoreActive, long expectedEpoch, long actualEpoch) {
            super(
                restoreActive
                    ? "当前正在执行数据恢复，已拦截备份提交（epoch=" + actualEpoch + "）"
                    : "备份计算期间已完成数据恢复（期望 epoch=" +
                    expectedEpoch +
                    "，当前 epoch=" +
                    actualEpoch +
                    "），已丢弃过期快照"
            );
            this.restoreActive = restoreActive;
            this.expectedEpoch = expectedEpoch;
            this.actualEpoch = actualEpoch;
        }
    }

    /** 原生防覆盖保护：检测到历史书籍或克隆音色未经授权意外消失，拒绝覆盖历史备份 */
    public static final class UnexpectedDataLossException extends IOException {
        public UnexpectedDataLossException(String message) {
            super(message);
        }
    }

    private static volatile BackupStore instance;
    private static volatile FaultHooks faultHooks;

    public static void setFaultHooks(@Nullable FaultHooks hooks) {
        faultHooks = hooks;
    }

    static void resetSingletonForTest() {
        synchronized (BackupStore.class) {
            instance = null;
            faultHooks = null;
        }
    }

    public static BackupStore getInstance(@NonNull Context context) {
        if (instance == null) {
            synchronized (BackupStore.class) {
                if (instance == null) {
                    instance = new BackupStore(
                        new File(context.getApplicationContext().getFilesDir(), DIR_NAME),
                        new BackupCrypto(),
                        DEFAULT_MIN_FREE_BYTES
                    );
                }
            }
        }
        return instance;
    }

    /** 仅用于测试：允许自定义目录、加密提供者与最小空间阈值 */
    static BackupStore createForTest(
        @NonNull File rootDir,
        @NonNull BackupCrypto crypto,
        long minFreeBytes
    ) {
        return new BackupStore(rootDir, crypto, minFreeBytes);
    }

    private final File rootDir;
    private final File manifestsDir;
    private final File indexFile;
    private final File booksDir;
    private final File voicesDir;
    private final File progressDir;
    private final File operationsDir;
    private final File opLogFile;
    private final File recoveryDir;
    private final File preRestoreFile;

    private final BackupCrypto crypto;
    private final long minFreeBytes;
    private final Object ioLock = new Object();
    private final Object diagLock = new Object();
    private final List<JSONObject> diagRing = new ArrayList<>();

    private final AtomicBoolean restoreInProgress = new AtomicBoolean(false);
    private final AtomicLong restoreEpoch = new AtomicLong(0L);
    private volatile String lastError = null;

    /**
     * 密码学密文指纹缓存：key 为规范路径（如 books/b1/ch-0-abcd 或 manifests/index），
     * 每次命中都实际读取磁盘完整密文字节并计算软件 SHA-256 比对，且校验 Keystore 仍健康；
     * 任意 1 比特篡改（即使文件长度与 mtime 完全不变）均立即失配并回退硬件 AES-GCM 完整解密检错，
     * 从而在零降级安全性的前提下避免对未变化分片反复发起数千次 Keystore Binder IPC。
     */
    private static final class VerifiedCipherEntry {
        final String cipherSha256;
        final String plainSha256;
        final int cipherLength;
        @Nullable
        final String cachedText;

        VerifiedCipherEntry(
            @NonNull String cipherSha256,
            @NonNull String plainSha256,
            int cipherLength,
            @Nullable String cachedText
        ) {
            this.cipherSha256 = cipherSha256;
            this.plainSha256 = plainSha256;
            this.cipherLength = cipherLength;
            this.cachedText = cachedText;
        }
    }

    private final Map<String, VerifiedCipherEntry> verifiedCipherCache = new HashMap<>();
    private volatile long cachedStorageBytes = -1L;

    // 细粒度原生性能指标（全无锁原子累计，getPerfMetrics 永不等待 ioLock）
    private final AtomicLong metricQueueWaitCount = new AtomicLong(0L);
    private final AtomicLong metricQueueWaitNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxQueueWaitNanos = new AtomicLong(0L);
    private final AtomicLong metricLockWaitCount = new AtomicLong(0L);
    private final AtomicLong metricLockWaitNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxLockWaitNanos = new AtomicLong(0L);
    private final AtomicLong metricLockHoldCount = new AtomicLong(0L);
    private final AtomicLong metricLockHoldNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxLockHoldNanos = new AtomicLong(0L);
    private final AtomicLong metricGetStatusCount = new AtomicLong(0L);
    private final AtomicLong metricGetStatusNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxGetStatusNanos = new AtomicLong(0L);
    private final AtomicLong metricHasChunksCount = new AtomicLong(0L);
    private final AtomicLong metricHasChunksItems = new AtomicLong(0L);
    private final AtomicLong metricHasChunksNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxHasChunksNanos = new AtomicLong(0L);
    private final AtomicLong metricPutChunkCount = new AtomicLong(0L);
    private final AtomicLong metricPutChunkBytes = new AtomicLong(0L);
    private final AtomicLong metricPutChunkNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxPutChunkNanos = new AtomicLong(0L);
    private final AtomicLong metricCommitCount = new AtomicLong(0L);
    private final AtomicLong metricCommitNanos = new AtomicLong(0L);
    private final AtomicLong metricMaxCommitNanos = new AtomicLong(0L);
    private final AtomicLong metricScanManifestsCount = new AtomicLong(0L);
    private final AtomicLong metricScanManifestsNanos = new AtomicLong(0L);
    private final AtomicLong metricVerifyChunksCount = new AtomicLong(0L);
    private final AtomicLong metricVerifyChunksNanos = new AtomicLong(0L);
    private final AtomicLong metricCipherCacheHits = new AtomicLong(0L);
    private final AtomicLong metricCipherCacheMisses = new AtomicLong(0L);
    private final AtomicLong metricPruneGcCount = new AtomicLong(0L);
    private final AtomicLong metricPruneGcDeleted = new AtomicLong(0L);
    private final AtomicLong metricPruneGcNanos = new AtomicLong(0L);
    private final AtomicLong metricWriteIndexCount = new AtomicLong(0L);
    private final AtomicLong metricWriteIndexNanos = new AtomicLong(0L);
    private final AtomicLong metricFileReadNanos = new AtomicLong(0L);
    private final AtomicLong metricFileWriteNanos = new AtomicLong(0L);
    private final AtomicLong metricFsyncNanos = new AtomicLong(0L);
    private final AtomicLong metricStaleConflicts = new AtomicLong(0L);
    private final AtomicLong metricRestoreBarrierRejects = new AtomicLong(0L);
    private final AtomicLong metricUnexpectedLossRejects = new AtomicLong(0L);

    private static void updateMax(AtomicLong target, long candidate) {
        long prev = target.get();
        while (candidate > prev && !target.compareAndSet(prev, candidate)) {
            prev = target.get();
        }
    }

    public void recordQueueWaitNanos(long waitNanos) {
        if (waitNanos < 0L) return;
        metricQueueWaitCount.incrementAndGet();
        metricQueueWaitNanos.addAndGet(waitNanos);
        updateMax(metricMaxQueueWaitNanos, waitNanos);
    }

    private void recordLockWaitAndHold(long waitStartNanos, long acquiredNanos, long releasedNanos) {
        long wait = Math.max(0L, acquiredNanos - waitStartNanos);
        long hold = Math.max(0L, releasedNanos - acquiredNanos);
        metricLockWaitCount.incrementAndGet();
        metricLockWaitNanos.addAndGet(wait);
        updateMax(metricMaxLockWaitNanos, wait);
        metricLockHoldCount.incrementAndGet();
        metricLockHoldNanos.addAndGet(hold);
        updateMax(metricMaxLockHoldNanos, hold);
    }

    private static long nanosToMs(long nanos) {
        return Math.round(nanos / 1_000_000.0);
    }

    @NonNull
    public JSONObject getPerfMetrics() throws JSONException {
        JSONObject obj = new JSONObject();
        obj.put("queueWaitCount", metricQueueWaitCount.get());
        obj.put("queueWaitMs", nanosToMs(metricQueueWaitNanos.get()));
        obj.put("maxQueueWaitMs", nanosToMs(metricMaxQueueWaitNanos.get()));
        obj.put("lockWaitCount", metricLockWaitCount.get());
        obj.put("lockWaitMs", nanosToMs(metricLockWaitNanos.get()));
        obj.put("maxLockWaitMs", nanosToMs(metricMaxLockWaitNanos.get()));
        obj.put("lockHoldCount", metricLockHoldCount.get());
        obj.put("lockHoldMs", nanosToMs(metricLockHoldNanos.get()));
        obj.put("maxLockHoldMs", nanosToMs(metricMaxLockHoldNanos.get()));
        obj.put("getStatusCount", metricGetStatusCount.get());
        obj.put("getStatusMs", nanosToMs(metricGetStatusNanos.get()));
        obj.put("maxGetStatusMs", nanosToMs(metricMaxGetStatusNanos.get()));
        obj.put("hasChunksCount", metricHasChunksCount.get());
        obj.put("hasChunksItems", metricHasChunksItems.get());
        obj.put("hasChunksMs", nanosToMs(metricHasChunksNanos.get()));
        obj.put("maxHasChunksMs", nanosToMs(metricMaxHasChunksNanos.get()));
        obj.put("putChunkCount", metricPutChunkCount.get());
        obj.put("putChunkBytes", metricPutChunkBytes.get());
        obj.put("putChunkMs", nanosToMs(metricPutChunkNanos.get()));
        obj.put("maxPutChunkMs", nanosToMs(metricMaxPutChunkNanos.get()));
        obj.put("commitCount", metricCommitCount.get());
        obj.put("commitMs", nanosToMs(metricCommitNanos.get()));
        obj.put("maxCommitMs", nanosToMs(metricMaxCommitNanos.get()));
        obj.put("scanManifestsCount", metricScanManifestsCount.get());
        obj.put("scanManifestsMs", nanosToMs(metricScanManifestsNanos.get()));
        obj.put("verifyChunksCount", metricVerifyChunksCount.get());
        obj.put("verifyChunksMs", nanosToMs(metricVerifyChunksNanos.get()));
        obj.put("cipherCacheHits", metricCipherCacheHits.get());
        obj.put("cipherCacheMisses", metricCipherCacheMisses.get());
        obj.put("pruneGcCount", metricPruneGcCount.get());
        obj.put("pruneGcDeletedFiles", metricPruneGcDeleted.get());
        obj.put("pruneGcMs", nanosToMs(metricPruneGcNanos.get()));
        obj.put("writeIndexCount", metricWriteIndexCount.get());
        obj.put("writeIndexMs", nanosToMs(metricWriteIndexNanos.get()));
        obj.put("fileReadMs", nanosToMs(metricFileReadNanos.get()));
        obj.put("fileWriteMs", nanosToMs(metricFileWriteNanos.get()));
        obj.put("fsyncMs", nanosToMs(metricFsyncNanos.get()));
        obj.put("staleConflicts", metricStaleConflicts.get());
        obj.put("restoreBarrierRejects", metricRestoreBarrierRejects.get());
        obj.put("unexpectedLossRejects", metricUnexpectedLossRejects.get());
        obj.put("crypto", crypto.getMetricsSnapshot());
        return obj;
    }

    private BackupStore(@NonNull File rootDir, @NonNull BackupCrypto crypto, long minFreeBytes) {
        this.rootDir = rootDir;
        this.manifestsDir = new File(rootDir, "manifests");
        this.indexFile = new File(manifestsDir, "index.enc");
        this.booksDir = new File(rootDir, "books");
        this.voicesDir = new File(rootDir, "voices");
        this.progressDir = new File(rootDir, "progress");
        this.operationsDir = new File(rootDir, "operations");
        this.opLogFile = new File(operationsDir, "op-log.enc");
        this.recoveryDir = new File(rootDir, "recovery");
        this.preRestoreFile = new File(recoveryDir, "pre-restore.enc");
        this.crypto = crypto;
        this.minFreeBytes = Math.max(0L, minFreeBytes);
        ensureDirectories();
    }

    public File getRootDir() {
        return rootDir;
    }

    private void ensureDirectories() {
        for (File dir : new File[] {
            rootDir,
            manifestsDir,
            booksDir,
            voicesDir,
            progressDir,
            operationsDir,
            recoveryDir,
        }) {
            if (!dir.exists()) {
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
            }
        }
    }

    private void recordDiag(@NonNull String event, @Nullable String detail) {
        synchronized (diagLock) {
            try {
                JSONObject item = new JSONObject();
                item.put("at", System.currentTimeMillis());
                item.put("event", event);
                if (detail != null && !detail.isEmpty()) {
                    item.put("detail", detail.length() > 240 ? detail.substring(0, 240) : detail);
                }
                diagRing.add(item);
                while (diagRing.size() > MAX_DIAG_EVENTS) {
                    diagRing.remove(0);
                }
            } catch (JSONException ignored) {
                // 构造常量键 JSON 不会失败
            }
        }
    }

    public void reportBackgroundFailure(@Nullable String detail) {
        String msg = detail != null && !detail.trim().isEmpty()
            ? detail.trim()
            : "后台 AI 解析自动备份失败";
        lastError = msg;
        recordDiag("backup.background.failed", msg);
    }

    @NonNull
    public JSONArray getDiagnosticsEvents() {
        synchronized (diagLock) {
            JSONArray arr = new JSONArray();
            for (JSONObject item : diagRing) {
                arr.put(item);
            }
            return arr;
        }
    }

    // -----------------------------------------------------------------------
    // 进程级恢复写保护屏障（主 WebView 与后台 AI WebView 共享）
    // -----------------------------------------------------------------------

    public long beginRestore() {
        synchronized (ioLock) {
            restoreInProgress.set(true);
            long epoch = restoreEpoch.incrementAndGet();
            recordDiag("backup.restore.guard_acquired", "epoch=" + epoch);
            return epoch;
        }
    }

    public void endRestore() {
        synchronized (ioLock) {
            restoreInProgress.set(false);
            recordDiag("backup.restore.guard_released", "epoch=" + restoreEpoch.get());
        }
    }

    public boolean isRestoreInProgress() {
        return restoreInProgress.get();
    }

    public long getRestoreEpoch() {
        return restoreEpoch.get();
    }

    // -----------------------------------------------------------------------
    // 安全加解密与故障钩子检查
    // -----------------------------------------------------------------------

    private void checkKeystoreFault() throws BackupCrypto.KeystoreUnavailableException {
        FaultHooks hooks = faultHooks;
        if (hooks != null && hooks.shouldFailKeystore()) {
            String msg = "Keystore 不可用（故障注入或硬件密钥异常），已保留现有历史备份";
            lastError = msg;
            recordDiag("backup.keystore_unavailable", "fault_injected");
            throw new BackupCrypto.KeystoreUnavailableException(msg);
        }
    }

    private void checkDiskSpace(long extraBytes) throws InsufficientSpaceException {
        ensureDirectories();
        long required = minFreeBytes + Math.max(0L, extraBytes);
        FaultHooks hooks = faultHooks;
        if (hooks != null && hooks.shouldFailDiskSpace()) {
            InsufficientSpaceException ex = new InsufficientSpaceException(0L, required);
            lastError = ex.getMessage();
            recordDiag("backup.disk_space_low", "fault_injected");
            throw ex;
        }
        long usable = rootDir.getUsableSpace();
        if (usable < required) {
            InsufficientSpaceException ex = new InsufficientSpaceException(usable, required);
            lastError = ex.getMessage();
            recordDiag("backup.disk_space_low", "usable=" + usable + " required=" + required);
            throw ex;
        }
    }

    private byte[] encryptChecked(byte[] plaintext) throws IOException {
        checkKeystoreFault();
        try {
            return crypto.encrypt(plaintext);
        } catch (BackupCrypto.KeystoreUnavailableException e) {
            lastError = e.getMessage();
            recordDiag("backup.keystore_unavailable", e.getMessage());
            throw e;
        }
    }

    private byte[] decryptChecked(byte[] encoded) throws IOException {
        checkKeystoreFault();
        try {
            return crypto.decrypt(encoded);
        } catch (BackupCrypto.KeystoreUnavailableException e) {
            lastError = e.getMessage();
            recordDiag("backup.keystore_unavailable", e.getMessage());
            throw e;
        }
    }

    private File resolveCategoryDir(@NonNull String category) throws IOException {
        switch (category) {
            case "books":
                return booksDir;
            case "voices":
                return voicesDir;
            case "progress":
                return progressDir;
            default:
                throw new IOException("非法备份分片目录: " + category);
        }
    }

    private File resolveChunkFile(@NonNull String category, @NonNull String key) throws IOException {
        if (!BackupManifest.isSafeChunkKey(key)) {
            throw new IOException("非法分片键: " + key);
        }
        File base = resolveCategoryDir(category);
        File target = new File(base, key + ".enc");
        String baseCanonical = base.getCanonicalPath();
        String targetCanonical = target.getCanonicalPath();
        if (!targetCanonical.startsWith(baseCanonical + File.separator)) {
            throw new IOException("分片路径越界: " + key);
        }
        return target;
    }

    /**
     * 加密写入、fsync、回读解密验证并原子发布文件。
     * 任何步骤失败均清理 .tmp，绝不覆盖或破坏既有正式文件，且磁盘上绝不落明文。
     */
    private void writeEncryptedVerifiedAtomic(
        @NonNull File target,
        @NonNull byte[] plaintext,
        @NonNull String expectedSha256
    ) throws IOException {
        writeEncryptedVerifiedAtomic(target, plaintext, expectedSha256, null, false);
    }

    private void writeEncryptedVerifiedAtomic(
        @NonNull File target,
        @NonNull byte[] plaintext,
        @NonNull String expectedSha256,
        @Nullable String cipherCacheKey,
        boolean cachePlainText
    ) throws IOException {
        checkDiskSpace(plaintext.length + 1024L);
        byte[] ciphertext = encryptChecked(plaintext);

        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        File tmp = new File(target.getPath() + ".tmp");
        try {
            long writeStart = System.nanoTime();
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(ciphertext);
                fos.flush();
                long syncStart = System.nanoTime();
                fos.getFD().sync();
                metricFsyncNanos.addAndGet(System.nanoTime() - syncStart);
            }
            metricFileWriteNanos.addAndGet(System.nanoTime() - writeStart);
            FaultHooks hooks = faultHooks;
            if (hooks != null && hooks.consumeWriteCrash()) {
                throw new IOException("模拟写入期间进程中断");
            }
            // 回读并解密验证明文 SHA-256，确保落盘密文完整可读
            byte[] readBackCipher = readAllBytesTimed(tmp);
            byte[] readBackPlain = decryptChecked(readBackCipher);
            String actualSha = BackupCrypto.sha256Hex(readBackPlain);
            if (!expectedSha256.equals(actualSha)) {
                throw new IOException("写后回读校验失败：SHA-256 不一致");
            }
            long prevLen = target.exists() && target.isFile() ? target.length() : 0L;
            if (!tmp.renameTo(target)) {
                throw new IOException("原子发布失败（已保留旧文件）: " + target.getName());
            }
            if (cachedStorageBytes >= 0L) {
                cachedStorageBytes = Math.max(0L, cachedStorageBytes - prevLen + readBackCipher.length);
            }
            if (cipherCacheKey != null) {
                String cipherSha = BackupCrypto.sha256Hex(readBackCipher);
                String text = cachePlainText ? new String(readBackPlain, StandardCharsets.UTF_8) : null;
                verifiedCipherCache.put(
                    cipherCacheKey,
                    new VerifiedCipherEntry(cipherSha, expectedSha256, readBackCipher.length, text)
                );
            }
        } catch (IOException | RuntimeException e) {
            if (tmp.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
            if (e instanceof IOException) {
                throw (IOException) e;
            }
            throw new IOException("加密文件写入失败", e);
        }
    }

    private void ensureKeyHealthyForCipherCacheHit() throws BackupCrypto.KeystoreUnavailableException {
        checkKeystoreFault();
        if (!crypto.isKeyAvailable()) {
            String msg = "Android Keystore 密钥不可用，已保留历史备份文件";
            lastError = msg;
            throw new BackupCrypto.KeystoreUnavailableException(msg);
        }
    }

    /**
     * 校验密文分片并核对期望明文 SHA-256：
     * - 始终读取完整磁盘密文并计算软件 SHA-256；
     * - 若与已验证的密码学密文指纹一致且 Keystore 健康，免去重复硬件 KeyMint IPC；
     * - 任意 1 比特变化立即失配并回退完整 AES-GCM 解密验错。
     */
    private boolean verifyChunkFileLocked(
        @NonNull String canonicalId,
        @NonNull File file,
        @Nullable String expectedPlainSha
    ) throws IOException {
        checkKeystoreFault();
        if (!file.exists() || !file.isFile() || file.length() <= BackupCrypto.HEADER_BYTES + 16) {
            verifiedCipherCache.remove(canonicalId);
            return false;
        }
        byte[] raw = readAllBytesTimed(file);
        String actualCipherSha = BackupCrypto.sha256Hex(raw);
        VerifiedCipherEntry cached = verifiedCipherCache.get(canonicalId);
        if (cached != null && cached.cipherLength == raw.length && cached.cipherSha256.equals(actualCipherSha)) {
            ensureKeyHealthyForCipherCacheHit();
            metricCipherCacheHits.incrementAndGet();
            return expectedPlainSha == null || expectedPlainSha.isEmpty() || expectedPlainSha.equals(cached.plainSha256);
        }
        metricCipherCacheMisses.incrementAndGet();
        verifiedCipherCache.remove(canonicalId);
        byte[] plain = decryptChecked(raw);
        String actualPlainSha = BackupCrypto.sha256Hex(plain);
        verifiedCipherCache.put(
            canonicalId,
            new VerifiedCipherEntry(actualCipherSha, actualPlainSha, raw.length, null)
        );
        return expectedPlainSha == null || expectedPlainSha.isEmpty() || expectedPlainSha.equals(actualPlainSha);
    }

    @NonNull
    private String readEncryptedJsonTextCachedLocked(@NonNull String cacheKey, @NonNull File file) throws IOException {
        checkKeystoreFault();
        byte[] raw = readAllBytesTimed(file);
        String actualCipherSha = BackupCrypto.sha256Hex(raw);
        VerifiedCipherEntry cached = verifiedCipherCache.get(cacheKey);
        if (
            cached != null &&
            cached.cachedText != null &&
            cached.cipherLength == raw.length &&
            cached.cipherSha256.equals(actualCipherSha)
        ) {
            ensureKeyHealthyForCipherCacheHit();
            metricCipherCacheHits.incrementAndGet();
            return cached.cachedText;
        }
        metricCipherCacheMisses.incrementAndGet();
        verifiedCipherCache.remove(cacheKey);
        byte[] plain = decryptChecked(raw);
        String text = new String(plain, StandardCharsets.UTF_8);
        verifiedCipherCache.put(
            cacheKey,
            new VerifiedCipherEntry(actualCipherSha, BackupCrypto.sha256Hex(plain), raw.length, text)
        );
        return text;
    }

    // -----------------------------------------------------------------------
    // 分片读写（内容寻址加密去重）
    // -----------------------------------------------------------------------

    @NonNull
    public String putChunk(
        @NonNull String category,
        @NonNull String key,
        @NonNull byte[] plaintext,
        @Nullable String expectedSha256
    ) throws IOException {
        long opStart = System.nanoTime();
        String actualSha = BackupCrypto.sha256Hex(plaintext);
        if (expectedSha256 != null && !expectedSha256.isEmpty() && !expectedSha256.equals(actualSha)) {
            throw new IOException("分片写入前 SHA-256 校验失败: " + category + "/" + key);
        }
        long lockWaitStart = System.nanoTime();
        synchronized (ioLock) {
            long lockAcquired = System.nanoTime();
            try {
                ensureDirectories();
                File target = resolveChunkFile(category, key);
                String canonicalId = category + "/" + key;
                // 内容寻址分片：若磁盘已有完整合法分片且摘要相同直接复用；若合法分片摘要不同则拒绝覆盖（不可变性）；
                // 仅当磁盘分片损坏/不可解密时允许从当前健康数据自愈重写。
                if (target.exists() && target.isFile()) {
                    try {
                        if (verifyChunkFileLocked(canonicalId, target, actualSha)) {
                            return actualSha;
                        }
                        // 文件可读但摘要不同（若密文已坏，verifyChunkFileLocked 会抛 IOException 走自愈分支）
                        VerifiedCipherEntry existing = verifiedCipherCache.get(canonicalId);
                        if (existing != null && !actualSha.equals(existing.plainSha256)) {
                            throw new ImmutableChunkConflictException(
                                "不可变分片已存在不同摘要内容，拒绝覆盖: " + canonicalId
                            );
                        }
                        byte[] existingPlain = decryptChecked(readAllBytesTimed(target));
                        String existingSha = BackupCrypto.sha256Hex(existingPlain);
                        if (actualSha.equals(existingSha)) {
                            return actualSha;
                        }
                        throw new ImmutableChunkConflictException(
                            "不可变分片已存在不同摘要内容，拒绝覆盖: " + canonicalId
                        );
                    } catch (BackupCrypto.KeystoreUnavailableException | ImmutableChunkConflictException e) {
                        throw e;
                    } catch (IOException ignored) {
                        // 既有分片密文已损坏，允许用新验证密文原子替换以自愈
                        verifiedCipherCache.remove(canonicalId);
                        recordDiag("backup.chunk.healing", canonicalId);
                    }
                }
                writeEncryptedVerifiedAtomic(target, plaintext, actualSha, canonicalId, false);
                return actualSha;
            } finally {
                long now = System.nanoTime();
                recordLockWaitAndHold(lockWaitStart, lockAcquired, now);
                long dur = now - opStart;
                metricPutChunkCount.incrementAndGet();
                metricPutChunkBytes.addAndGet(plaintext.length);
                metricPutChunkNanos.addAndGet(dur);
                updateMax(metricMaxPutChunkNanos, dur);
            }
        }
    }

    /**
     * 校验分片是否真正存在且可解密（可选核对期望明文 SHA-256）。
     * 若磁盘文件损坏或摘要不符，不计入 existing，迫使前端重新上传自愈。
     */
    @NonNull
    public List<String> hasChunks(
        @NonNull String category,
        @NonNull List<String> keys,
        @Nullable Map<String, String> expectedHashes
    ) throws IOException {
        long opStart = System.nanoTime();
        long lockWaitStart = System.nanoTime();
        synchronized (ioLock) {
            long lockAcquired = System.nanoTime();
            try {
                ensureDirectories();
                checkKeystoreFault();
                List<String> existing = new ArrayList<>();
                for (String key : keys) {
                    if (!BackupManifest.isSafeChunkKey(key)) {
                        continue;
                    }
                    File f = resolveChunkFile(category, key);
                    if (!f.exists() || !f.isFile() || f.length() <= BackupCrypto.HEADER_BYTES + 16) {
                        continue;
                    }
                    String canonicalId = category + "/" + key;
                    String expectedSha = expectedHashes != null ? expectedHashes.get(key) : null;
                    try {
                        if (verifyChunkFileLocked(canonicalId, f, expectedSha)) {
                            existing.add(key);
                        } else {
                            recordDiag("backup.chunk.sha_mismatch_on_check", canonicalId);
                        }
                    } catch (BackupCrypto.KeystoreUnavailableException e) {
                        throw e;
                    } catch (IOException e) {
                        recordDiag("backup.chunk.corrupt_on_check", canonicalId);
                    }
                }
                return existing;
            } finally {
                long now = System.nanoTime();
                recordLockWaitAndHold(lockWaitStart, lockAcquired, now);
                long dur = now - opStart;
                metricHasChunksCount.incrementAndGet();
                metricHasChunksItems.addAndGet(keys.size());
                metricHasChunksNanos.addAndGet(dur);
                updateMax(metricMaxHasChunksNanos, dur);
            }
        }
    }

    @NonNull
    public List<String> hasChunks(@NonNull String category, @NonNull List<String> keys) throws IOException {
        return hasChunks(category, keys, null);
    }

    @NonNull
    public byte[] readChunk(@NonNull String category, @NonNull String key) throws IOException {
        synchronized (ioLock) {
            File target = resolveChunkFile(category, key);
            if (!target.exists() || !target.isFile()) {
                throw new IOException("备份分片不存在: " + category + "/" + key);
            }
            return decryptChecked(readAllBytes(target));
        }
    }

    // -----------------------------------------------------------------------
    // 不可变世代提交、索引重建、校验与清理
    // -----------------------------------------------------------------------

    private File generationFile(int generation) {
        return new File(manifestsDir, String.format(Locale.US, "gen-%06d.enc", generation));
    }

    @NonNull
    public JSONObject commitGeneration(@NonNull JSONObject manifestInput, int retainCount)
        throws IOException, JSONException {
        return commitGeneration(manifestInput, retainCount, null, null, false);
    }

    @NonNull
    public JSONObject commitGeneration(
        @NonNull JSONObject manifestInput,
        int retainCount,
        @Nullable Integer expectedLatestGeneration
    ) throws IOException, JSONException {
        return commitGeneration(manifestInput, retainCount, expectedLatestGeneration, null, false);
    }

    @NonNull
    public JSONObject commitGeneration(
        @NonNull JSONObject manifestInput,
        int retainCount,
        @Nullable Integer expectedLatestGeneration,
        @Nullable Long expectedRestoreEpoch,
        boolean allowMissingOverride
    ) throws IOException, JSONException {
        long opStart = System.nanoTime();
        int keep = Math.max(MIN_RETAINED_GENERATIONS, retainCount);
        long lockWaitStart = System.nanoTime();
        synchronized (ioLock) {
            long lockAcquired = System.nanoTime();
            try {
                ensureDirectories();
                checkKeystoreFault();

                // P1-4：在统一原生锁内检查恢复屏障（恢复进行中、恢复纪元已推进或存在未解决的挂起恢复均拒绝提交）
                if (restoreInProgress.get()) {
                    long curEpoch = restoreEpoch.get();
                    metricRestoreBarrierRejects.incrementAndGet();
                    recordDiag("backup.commit.rejected_restore_active", "epoch=" + curEpoch);
                    throw new RestoreBarrierException(
                        true,
                        expectedRestoreEpoch != null ? expectedRestoreEpoch.longValue() : -1L,
                        curEpoch
                    );
                }
                if (expectedRestoreEpoch != null && restoreEpoch.get() != expectedRestoreEpoch.longValue()) {
                    long curEpoch = restoreEpoch.get();
                    metricRestoreBarrierRejects.incrementAndGet();
                    recordDiag(
                        "backup.commit.rejected_restore_epoch",
                        "expected=" + expectedRestoreEpoch + " actual=" + curEpoch
                    );
                    throw new RestoreBarrierException(false, expectedRestoreEpoch.longValue(), curEpoch);
                }

                OpLogReadResult opLogRes = readOpLogCheckedLocked();
                if (hasPendingRestoreOperationLocked(opLogRes.opLog)) {
                    long curEpoch = restoreEpoch.get();
                    metricRestoreBarrierRejects.incrementAndGet();
                    recordDiag("backup.commit.rejected_pending_restore", "epoch=" + curEpoch);
                    throw new RestoreBarrierException(
                        true,
                        expectedRestoreEpoch != null ? expectedRestoreEpoch.longValue() : curEpoch,
                        curEpoch
                    );
                }

                // P2-1：以磁盘最高已分配世代号作为并发提交基线，避免坏世代导致持续 STALE_GENERATION 冲突
                int currentAllocated = computeHighestAllocatedGenerationLocked();
                if (expectedLatestGeneration != null && currentAllocated > expectedLatestGeneration.intValue()) {
                    metricStaleConflicts.incrementAndGet();
                    throw new StaleGenerationException(expectedLatestGeneration.intValue(), currentAllocated);
                }

                // 先校验所有引用分片存在且可解密匹配 SHA-256，不通过绝不创建新世代
                JSONObject manifest = new JSONObject(manifestInput.toString());
                int nextGen = currentAllocated + 1;
                manifest.put("schemaVersion", BackupManifest.SCHEMA_VERSION);
                manifest.put("generation", nextGen);
                if (manifest.optLong("createdAt", 0L) <= 0L) {
                    manifest.put("createdAt", System.currentTimeMillis());
                }
                BackupManifest.validate(manifest);

                verifyAllManifestChunksStrictLocked(manifest);

                // 单次扫描历史世代：同时供防覆盖保护与提交后安全轮转复用，消除原先每次提交 3 次全量重扫
                ScanResult preScan = scanManifestsLocked();

                // P1-1：原生层统一拦截历史书籍/克隆音色意外消失（覆盖前台、后台 AnnotationHost 与普通手动备份）
                if (!allowMissingOverride) {
                    enforceNoUnexpectedDataLossLocked(manifest, opLogRes, preScan);
                }

                byte[] manifestBytes = manifest.toString().getBytes(StandardCharsets.UTF_8);
                String manifestSha = BackupCrypto.sha256Hex(manifestBytes);
                File targetFile = generationFile(nextGen);
                writeEncryptedVerifiedAtomic(
                    targetFile,
                    manifestBytes,
                    manifestSha,
                    manifestCacheKey(nextGen),
                    true
                );

                // 新世代原子落盘后，先按「完整可恢复性」同步更新空库意图、再基于同一扫描结果直接安全轮转与更新索引
                JSONObject summary = manifest.getJSONObject("summary");
                boolean hasProtectedData =
                    summary.optInt("bookCount", 0) > 0 || summary.optInt("clonedVoiceCount", 0) > 0;
                boolean explicitEmptyIntent = manifest.optBoolean("emptyLibraryIntent", false);
                if (!opLogRes.corrupt) {
                    try {
                        if (hasProtectedData) {
                            setEmptyLibraryIntentLocked(false);
                        } else if (explicitEmptyIntent) {
                            setEmptyLibraryIntentLocked(true);
                        }
                    } catch (IOException intentErr) {
                        recordDiag("backup.empty_intent_update_failed", intentErr.getMessage());
                    }
                }

                JSONObject newMeta = BackupManifest.toMetaEntry(manifest);
                newMeta.put("recoverable", true);
                ScanResult postScan = new ScanResult();
                postScan.indeterminateError = preScan.indeterminateError;
                postScan.corruptCount = preScan.corruptCount;
                postScan.corruptGenerations.addAll(preScan.corruptGenerations);
                postScan.recoverableGenerations.add(nextGen);
                postScan.recoverableManifests.add(manifest);
                postScan.recoverableMetaEntries.add(newMeta);
                postScan.recoverableGenerations.addAll(preScan.recoverableGenerations);
                postScan.recoverableManifests.addAll(preScan.recoverableManifests);
                postScan.recoverableMetaEntries.addAll(preScan.recoverableMetaEntries);

                List<JSONObject> survivingMetas = pruneOldGenerationsAndGarbageCollectLocked(
                    postScan,
                    keep,
                    opLogRes.corrupt || hasPendingRestoreOperationLocked(opLogRes.opLog)
                );
                int highestAllocated = Math.max(nextGen, computeHighestAllocatedGenerationLocked());
                writeIndexLocked(survivingMetas, highestAllocated);

                lastError = null;
                recordDiag(
                    "backup.generation_committed",
                    "gen=" + nextGen + " books=" + summary.optInt("bookCount")
                );
                return BackupManifest.toMetaEntry(manifest);
            } finally {
                long now = System.nanoTime();
                recordLockWaitAndHold(lockWaitStart, lockAcquired, now);
                long dur = now - opStart;
                metricCommitCount.incrementAndGet();
                metricCommitNanos.addAndGet(dur);
                updateMax(metricMaxCommitNanos, dur);
            }
        }
    }

    private static String manifestCacheKey(int generation) {
        return String.format(Locale.US, "manifests/gen-%06d", generation);
    }

    private void enforceNoUnexpectedDataLossLocked(
        @NonNull JSONObject nextManifest,
        @NonNull OpLogReadResult opLogRes,
        @NonNull ScanResult preScan
    ) throws IOException, JSONException {
        if (preScan.indeterminateError) {
            String msg = "历史备份状态无法确认，已暂停提交与轮转以保护现有备份";
            lastError = msg;
            metricUnexpectedLossRejects.incrementAndGet();
            recordDiag("backup.commit.rejected_indeterminate", msg);
            throw new UnexpectedDataLossException(msg);
        }
        if (preScan.recoverableManifests.isEmpty()) {
            return;
        }
        JSONObject prevManifest = preScan.recoverableManifests.get(0);
        int prevGen = prevManifest.optInt("generation", 0);
        long prevCreatedAt = prevManifest.optLong("createdAt", 0L);
        JSONObject prevSummary = prevManifest.optJSONObject("summary");
        int prevBookCount = prevSummary != null ? prevSummary.optInt("bookCount", 0) : 0;
        int prevVoiceCount = prevSummary != null ? prevSummary.optInt("clonedVoiceCount", 0) : 0;
        if (prevBookCount == 0 && prevVoiceCount == 0) {
            return;
        }
        if (opLogRes.corrupt) {
            String msg = "操作意图日志无法读取，已暂停覆盖与破坏性轮转以保护历史备份";
            lastError = msg;
            recordDiag("backup.commit.rejected_oplog_corrupt", msg);
            throw new UnexpectedDataLossException(msg);
        }

        // 解析基线书目与音色集合；若存在在 prevGen 之后提交的 clear_library 或 restore_generation，按其更新合法基线
        Set<String> baselineBooks = extractManifestBookIds(prevManifest);
        Set<String> baselineVoices = extractManifestVoiceIdsLocked(prevManifest, prevVoiceCount > 0);
        Set<String> authorizedDeletedBooks = new HashSet<>();
        Set<String> authorizedDeletedVoices = new HashSet<>();

        JSONArray ops = opLogRes.opLog.optJSONArray("operations");
        int startIndex = 0;
        if (ops != null) {
            // 先找在 prevGen 之后最近一次已提交的 clear_library 或 restore_generation
            for (int i = ops.length() - 1; i >= 0; i--) {
                JSONObject op = ops.optJSONObject(i);
                if (op == null || !"committed".equals(op.optString("status", ""))) {
                    continue;
                }
                if (!isOpApplicableAfterGeneration(op, prevGen, prevCreatedAt)) {
                    continue;
                }
                String type = op.optString("type", "");
                if ("clear_library".equals(type)) {
                    baselineBooks.clear();
                    baselineVoices.clear();
                    startIndex = i + 1;
                    break;
                } else if ("restore_generation".equals(type)) {
                    Set<String> restoredBooks = readStringSet(op.optJSONArray("targetBookIds"));
                    Set<String> restoredVoices = readStringSet(op.optJSONArray("targetVoiceIds"));
                    if (restoredBooks == null || restoredVoices == null) {
                        int targetGen = op.optInt("targetGeneration", 0);
                        if (targetGen > 0) {
                            try {
                                JSONObject restoredManifest = readGenerationManifest(targetGen);
                                if (restoredBooks == null) {
                                    restoredBooks = extractManifestBookIds(restoredManifest);
                                }
                                if (restoredVoices == null) {
                                    JSONObject rs = restoredManifest.optJSONObject("summary");
                                    boolean hasVoices = rs != null && rs.optInt("clonedVoiceCount", 0) > 0;
                                    restoredVoices = extractManifestVoiceIdsLocked(restoredManifest, hasVoices);
                                }
                            } catch (Exception readErr) {
                                String msg = "无法读取已恢复目标版本 v" + targetGen + " 的元数据，已暂停覆盖历史备份";
                                lastError = msg;
                                recordDiag("backup.commit.rejected_restore_ref_unreadable", msg);
                                throw new UnexpectedDataLossException(msg);
                            }
                        }
                    }
                    if (restoredBooks != null) {
                        baselineBooks = restoredBooks;
                    }
                    if (restoredVoices != null) {
                        baselineVoices = restoredVoices;
                    }
                    startIndex = i + 1;
                    break;
                }
            }

            // 收集基线之后授权的正常删除记录
            for (int i = startIndex; i < ops.length(); i++) {
                JSONObject op = ops.optJSONObject(i);
                if (op == null) continue;
                String status = op.optString("status", "");
                if (!"committed".equals(status) && !"pending".equals(status)) continue;
                if (!isOpApplicableAfterGeneration(op, prevGen, prevCreatedAt)) continue;
                String type = op.optString("type", "");
                String targetId = op.optString("targetId", "");
                if ("delete_book".equals(type) && !targetId.isEmpty()) {
                    authorizedDeletedBooks.add(targetId);
                } else if ("delete_voice".equals(type) && !targetId.isEmpty()) {
                    authorizedDeletedVoices.add(targetId);
                }
            }
        }

        Set<String> nextBooks = extractManifestBookIds(nextManifest);
        Set<String> nextVoices = extractManifestVoiceIdsLocked(nextManifest, false);

        for (String bookId : baselineBooks) {
            if (!nextBooks.contains(bookId) && !authorizedDeletedBooks.contains(bookId)) {
                String msg =
                    "原生防覆盖保护：检测到书籍 " +
                    bookId +
                    " 意外消失（上次有效备份 v" +
                    prevGen +
                    " 中存在且无正常删除或恢复记录），已拒绝覆盖历史备份";
                lastError = msg;
                recordDiag("backup.commit.rejected_unexpected_missing", "book=" + bookId + " prevGen=" + prevGen);
                throw new UnexpectedDataLossException(msg);
            }
        }
        for (String voiceId : baselineVoices) {
            if (!nextVoices.contains(voiceId) && !authorizedDeletedVoices.contains(voiceId)) {
                String msg =
                    "原生防覆盖保护：检测到克隆音色 " +
                    voiceId +
                    " 意外消失（上次有效备份 v" +
                    prevGen +
                    " 中存在且无正常删除或恢复记录），已拒绝覆盖历史备份";
                lastError = msg;
                recordDiag("backup.commit.rejected_unexpected_missing", "voice=" + voiceId + " prevGen=" + prevGen);
                throw new UnexpectedDataLossException(msg);
            }
        }
    }

    private static boolean isOpApplicableAfterGeneration(
        @NonNull JSONObject op,
        int prevGen,
        long prevCreatedAt
    ) {
        if (op.has("baselineGeneration") && !op.isNull("baselineGeneration")) {
            return op.optInt("baselineGeneration", 0) >= prevGen;
        }
        long opTime = op.optLong("updatedAt", 0L);
        if (opTime <= 0L) opTime = op.optLong("createdAt", 0L);
        return opTime >= prevCreatedAt - 5000L;
    }

    @NonNull
    private static Set<String> extractManifestBookIds(@NonNull JSONObject manifest) {
        Set<String> ids = new HashSet<>();
        JSONArray books = manifest.optJSONArray("books");
        if (books != null) {
            for (int i = 0; i < books.length(); i++) {
                JSONObject b = books.optJSONObject(i);
                if (b != null) {
                    String id = b.optString("bookId", "");
                    if (!id.isEmpty()) ids.add(id);
                }
            }
        }
        return ids;
    }

    @NonNull
    private Set<String> extractManifestVoiceIdsLocked(@NonNull JSONObject manifest, boolean strictIfExpected)
        throws IOException {
        Set<String> ids = new HashSet<>();
        JSONObject voicesObj = manifest.optJSONObject("voices");
        JSONObject metaRef = voicesObj != null ? voicesObj.optJSONObject("meta") : null;
        String key = metaRef != null ? metaRef.optString("key", "") : "";
        if (key.isEmpty()) {
            if (strictIfExpected) {
                throw new UnexpectedDataLossException("历史备份缺少克隆音色元数据引用，已暂停覆盖");
            }
            return ids;
        }
        try {
            File chunkFile = resolveChunkFile("voices", key);
            if (!chunkFile.exists() || !chunkFile.isFile()) {
                throw new IOException("音色元数据分片缺失: " + key);
            }
            byte[] plain = decryptChecked(readAllBytes(chunkFile));
            JSONArray arr = new JSONArray(new String(plain, StandardCharsets.UTF_8));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject v = arr.optJSONObject(i);
                if (v != null) {
                    String id = v.optString("id", "");
                    if (!id.isEmpty()) ids.add(id);
                }
            }
            return ids;
        } catch (BackupCrypto.KeystoreUnavailableException e) {
            throw e;
        } catch (Exception e) {
            if (strictIfExpected) {
                String msg = "无法读取历史克隆音色元数据，已暂停覆盖历史备份: " + e.getMessage();
                lastError = msg;
                recordDiag("backup.commit.rejected_voice_meta_unreadable", key);
                throw new UnexpectedDataLossException(msg);
            }
            return ids;
        }
    }

    @Nullable
    private static Set<String> readStringSet(@Nullable JSONArray arr) {
        if (arr == null) return null;
        Set<String> set = new HashSet<>();
        for (int i = 0; i < arr.length(); i++) {
            String s = arr.optString(i, "");
            if (!s.isEmpty()) set.add(s);
        }
        return set;
    }

    private int computeHighestAllocatedGenerationLocked() {
        int maxGen = 0;
        File[] files = manifestsDir.listFiles();
        if (files != null) {
            for (File f : files) {
                Matcher m = GEN_FILE_PATTERN.matcher(f.getName());
                if (m.matches()) {
                    try {
                        int g = Integer.parseInt(m.group(1));
                        if (g > maxGen) maxGen = g;
                    } catch (NumberFormatException ignored) {
                        // ignore
                    }
                }
            }
        }
        return maxGen;
    }

    private void verifyAllManifestChunksStrictLocked(@NonNull JSONObject manifest) throws IOException {
        long t0 = System.nanoTime();
        try {
            List<BackupManifest.ChunkRef> refs = BackupManifest.collectChunkRefs(manifest);
            for (BackupManifest.ChunkRef ref : refs) {
                File chunkFile = resolveChunkFile(ref.category, ref.key);
                if (!chunkFile.exists() || !chunkFile.isFile()) {
                    throw new IOException("缺少清单引用的分片: " + ref.canonicalId());
                }
                if (!verifyChunkFileLocked(ref.canonicalId(), chunkFile, ref.sha256)) {
                    throw new IOException("分片摘要不匹配: " + ref.canonicalId());
                }
            }
        } finally {
            metricVerifyChunksCount.incrementAndGet();
            metricVerifyChunksNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private enum ChunkCheckState {
        RECOVERABLE,
        CORRUPT,
        INDETERMINATE,
    }

    private ChunkCheckState checkManifestRecoverableLocked(@NonNull JSONObject manifest) {
        long t0 = System.nanoTime();
        try {
            List<BackupManifest.ChunkRef> refs = BackupManifest.collectChunkRefs(manifest);
            for (BackupManifest.ChunkRef ref : refs) {
                try {
                    File chunkFile = resolveChunkFile(ref.category, ref.key);
                    if (!chunkFile.exists() || !chunkFile.isFile()) {
                        return ChunkCheckState.CORRUPT;
                    }
                    if (!verifyChunkFileLocked(ref.canonicalId(), chunkFile, ref.sha256)) {
                        return ChunkCheckState.CORRUPT;
                    }
                } catch (BackupCrypto.KeystoreUnavailableException e) {
                    return ChunkCheckState.INDETERMINATE;
                } catch (BackupCrypto.CorruptCiphertextException e) {
                    return ChunkCheckState.CORRUPT;
                } catch (IOException e) {
                    return ChunkCheckState.INDETERMINATE;
                }
            }
            return ChunkCheckState.RECOVERABLE;
        } finally {
            metricVerifyChunksCount.incrementAndGet();
            metricVerifyChunksNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private static final class ScanResult {
        /** 经过清单 + 全部分片校验、确认真正可完整恢复的版本（倒序） */
        final List<JSONObject> recoverableMetaEntries = new ArrayList<>();
        final List<JSONObject> recoverableManifests = new ArrayList<>();
        final List<Integer> recoverableGenerations = new ArrayList<>();
        /** 清单或分片确认损坏的世代（供安全清理判断，但不计入有效双版本配额） */
        final List<Integer> corruptGenerations = new ArrayList<>();
        int corruptCount = 0;
        boolean indeterminateError = false;
    }

    private ScanResult scanManifestsLocked() throws BackupCrypto.KeystoreUnavailableException {
        long t0 = System.nanoTime();
        try {
            ScanResult result = new ScanResult();
            File[] files = manifestsDir.listFiles();
            if (files == null) {
                return result;
            }
            List<File> genFiles = new ArrayList<>();
            for (File f : files) {
                if (f.isFile() && GEN_FILE_PATTERN.matcher(f.getName()).matches()) {
                    genFiles.add(f);
                }
            }
            Collections.sort(genFiles, (a, b) -> b.getName().compareTo(a.getName()));

            for (File f : genFiles) {
                int fileGen = parseGenNumber(f.getName());
                try {
                    String cacheKey = fileGen > 0 ? manifestCacheKey(fileGen) : ("manifests/" + f.getName());
                    String text = readEncryptedJsonTextCachedLocked(cacheKey, f);
                    JSONObject manifest = new JSONObject(text);
                    BackupManifest.validate(manifest);
                    int gen = manifest.optInt("generation", -1);
                    if (gen <= 0) {
                        result.corruptCount += 1;
                        if (fileGen > 0) result.corruptGenerations.add(fileGen);
                        continue;
                    }
                    ChunkCheckState state = checkManifestRecoverableLocked(manifest);
                    if (state == ChunkCheckState.INDETERMINATE) {
                        result.indeterminateError = true;
                        recordDiag("backup.scan.indeterminate", f.getName());
                        continue;
                    }
                    if (state == ChunkCheckState.CORRUPT) {
                        result.corruptCount += 1;
                        result.corruptGenerations.add(gen);
                        recordDiag("backup.generation_chunks_corrupt", "gen=" + gen);
                        continue;
                    }
                    result.recoverableGenerations.add(gen);
                    result.recoverableManifests.add(manifest);
                    JSONObject meta = BackupManifest.toMetaEntry(manifest);
                    meta.put("recoverable", true);
                    result.recoverableMetaEntries.add(meta);
                } catch (BackupCrypto.KeystoreUnavailableException e) {
                    throw e;
                } catch (Exception e) {
                    result.corruptCount += 1;
                    if (fileGen > 0) result.corruptGenerations.add(fileGen);
                    recordDiag("backup.manifest_corrupt", f.getName());
                }
            }
            return result;
        } finally {
            metricScanManifestsCount.incrementAndGet();
            metricScanManifestsNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private static int parseGenNumber(@NonNull String fileName) {
        Matcher m = GEN_FILE_PATTERN.matcher(fileName);
        if (!m.matches()) return -1;
        try {
            return Integer.parseInt(m.group(1));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private void writeIndexLocked(@NonNull List<JSONObject> metaEntries, int latestAllocatedGeneration)
        throws IOException {
        long t0 = System.nanoTime();
        try {
            JSONObject indexObj = new JSONObject();
            indexObj.put("schemaVersion", BackupManifest.SCHEMA_VERSION);
            indexObj.put("updatedAt", System.currentTimeMillis());
            indexObj.put("latestAllocatedGeneration", latestAllocatedGeneration);
            int latestRecoverable = metaEntries.isEmpty() ? 0 : metaEntries.get(0).optInt("generation", 0);
            indexObj.put("latestRecoverableGeneration", latestRecoverable);
            JSONArray arr = new JSONArray();
            for (JSONObject entry : metaEntries) {
                arr.put(entry);
            }
            indexObj.put("generations", arr);
            byte[] bytes = indexObj.toString().getBytes(StandardCharsets.UTF_8);
            writeEncryptedVerifiedAtomic(indexFile, bytes, BackupCrypto.sha256Hex(bytes), "manifests/index", true);
        } catch (JSONException e) {
            throw new IOException("序列化备份索引失败", e);
        } finally {
            metricWriteIndexCount.incrementAndGet();
            metricWriteIndexNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    @NonNull
    private List<JSONObject> pruneOldGenerationsAndGarbageCollectLocked(
        @NonNull ScanResult scan,
        int retainCount,
        boolean pauseDestructiveGc
    ) {
        long t0 = System.nanoTime();
        try {
            // 遇到无法确认状态的读取异常/密钥异常/日志损坏时，暂停一切破坏性轮转与垃圾回收
            if (scan.indeterminateError || pauseDestructiveGc) {
                recordDiag("backup.gc.paused_indeterminate", pauseDestructiveGc ? "oplog_corrupt" : "kept_all");
                return new ArrayList<>(scan.recoverableMetaEntries);
            }
            // 仅当确认存在至少 retainCount (>=2) 个真正可完整恢复版本时，才允许删除更早的可恢复旧版本
            if (scan.recoverableGenerations.size() <= retainCount) {
                return new ArrayList<>(scan.recoverableMetaEntries);
            }
            int deletedFiles = 0;
            for (int i = retainCount; i < scan.recoverableGenerations.size(); i++) {
                int oldGen = scan.recoverableGenerations.get(i);
                File oldFile = generationFile(oldGen);
                verifiedCipherCache.remove(manifestCacheKey(oldGen));
                if (oldFile.exists()) {
                    long len = oldFile.length();
                    if (oldFile.delete()) {
                        deletedFiles += 1;
                        if (cachedStorageBytes >= 0L) {
                            cachedStorageBytes = Math.max(0L, cachedStorageBytes - len);
                        }
                    }
                }
            }

            List<JSONObject> surviving = new ArrayList<>();
            int limit = Math.min(retainCount, scan.recoverableManifests.size());
            // 收集所有保留的可恢复世代 + 独立恢复前快照引用的可达分片集合，只有完全不可达的分片才允许清理
            Set<String> reachable = new HashSet<>();
            for (int i = 0; i < limit; i++) {
                surviving.add(scan.recoverableMetaEntries.get(i));
                for (BackupManifest.ChunkRef ref : BackupManifest.collectChunkRefs(scan.recoverableManifests.get(i))) {
                    reachable.add(ref.canonicalId());
                }
            }
            if (preRestoreFile.exists() && preRestoreFile.isFile()) {
                try {
                    String preText = readEncryptedJsonTextCachedLocked("recovery/pre-restore", preRestoreFile);
                    JSONObject preManifest = new JSONObject(preText);
                    for (BackupManifest.ChunkRef ref : BackupManifest.collectChunkRefs(preManifest)) {
                        reachable.add(ref.canonicalId());
                    }
                } catch (Exception ignored) {
                    // 恢复前快照无法解析时跳过 GC，绝不误删可能被其引用的分片
                    recordDiag("backup.gc.paused_pre_restore_unreadable", "kept_chunks");
                    return surviving;
                }
            }

            deletedFiles += gcCategoryDirLocked("books", booksDir, reachable);
            deletedFiles += gcCategoryDirLocked("voices", voicesDir, reachable);
            deletedFiles += gcCategoryDirLocked("progress", progressDir, reachable);
            metricPruneGcDeleted.addAndGet(deletedFiles);
            return surviving;
        } finally {
            metricPruneGcCount.incrementAndGet();
            metricPruneGcNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private int gcCategoryDirLocked(@NonNull String category, @NonNull File dir, @NonNull Set<String> reachable) {
        return gcWalkLocked(category, dir, "", reachable);
    }

    private int gcWalkLocked(
        @NonNull String category,
        @NonNull File current,
        @NonNull String relPrefix,
        @NonNull Set<String> reachable
    ) {
        File[] children = current.listFiles();
        if (children == null) return 0;
        int deleted = 0;
        for (File child : children) {
            String name = child.getName();
            if (child.isDirectory()) {
                String nextPrefix = relPrefix.isEmpty() ? name : relPrefix + "/" + name;
                deleted += gcWalkLocked(category, child, nextPrefix, reachable);
                File[] remaining = child.listFiles();
                if (remaining != null && remaining.length == 0) {
                    //noinspection ResultOfMethodCallIgnored
                    child.delete();
                }
            } else if (name.endsWith(".enc")) {
                String keyWithoutExt = name.substring(0, name.length() - 4);
                String relKey = relPrefix.isEmpty() ? keyWithoutExt : relPrefix + "/" + keyWithoutExt;
                String canonical = category + "/" + relKey;
                if (!reachable.contains(canonical)) {
                    long len = child.length();
                    verifiedCipherCache.remove(canonical);
                    if (child.delete()) {
                        deleted += 1;
                        if (cachedStorageBytes >= 0L) {
                            cachedStorageBytes = Math.max(0L, cachedStorageBytes - len);
                        }
                    }
                }
            } else if (name.endsWith(".tmp")) {
                // 清理遗留临时文件
                long len = child.length();
                if (child.delete()) {
                    deleted += 1;
                    if (cachedStorageBytes >= 0L) {
                        cachedStorageBytes = Math.max(0L, cachedStorageBytes - len);
                    }
                }
            }
        }
        return deleted;
    }

    /** 列出有效历史世代（若 index.enc 损坏或缺失，自动扫描 gen-*.enc 重建） */
    @NonNull
    public JSONObject listGenerations() throws IOException, JSONException {
        synchronized (ioLock) {
            ensureDirectories();
            checkKeystoreFault();
            boolean rescanned = false;
            List<JSONObject> entries = null;
            int corruptCount = 0;

            if (indexFile.exists() && indexFile.isFile()) {
                try {
                    String indexText = readEncryptedJsonTextCachedLocked("manifests/index", indexFile);
                    JSONObject idx = new JSONObject(indexText);
                    JSONArray gens = idx.optJSONArray("generations");
                    if (gens != null) {
                        List<JSONObject> candidate = new ArrayList<>();
                        boolean consistent = true;
                        for (int i = 0; i < gens.length(); i++) {
                            JSONObject item = gens.optJSONObject(i);
                            if (item == null || item.optInt("generation", 0) <= 0) {
                                consistent = false;
                                break;
                            }
                            File gf = generationFile(item.optInt("generation", 0));
                            if (!gf.exists() || !gf.isFile()) {
                                consistent = false;
                                break;
                            }
                            candidate.add(item);
                        }
                        // 如果磁盘上存在 index 未记录的 gen-*.enc（例如写 index 前崩溃），触发扫描
                        int diskGenCount = countDiskGenerationFilesLocked();
                        if (consistent && diskGenCount == candidate.size()) {
                            entries = candidate;
                        }
                    }
                } catch (BackupCrypto.KeystoreUnavailableException e) {
                    throw e;
                } catch (Exception e) {
                    recordDiag("backup.index_corrupt", e.getMessage());
                }
            }

            int latestAllocated = computeHighestAllocatedGenerationLocked();
            if (entries == null) {
                rescanned = true;
                ScanResult scan = scanManifestsLocked();
                entries = scan.recoverableMetaEntries;
                corruptCount = scan.corruptCount;
                recordDiag(
                    "backup.index_rescanned",
                    "valid=" + entries.size() + " corrupt=" + corruptCount + " allocated=" + latestAllocated
                );
                if (!entries.isEmpty()) {
                    try {
                        writeIndexLocked(entries, latestAllocated);
                    } catch (IOException ignored) {
                        // 重建索引写盘失败不影响返回已扫描到的有效世代
                    }
                }
            }

            int latestRecoverable = entries.isEmpty() ? 0 : entries.get(0).optInt("generation", 0);
            JSONObject ret = new JSONObject();
            JSONArray arr = new JSONArray();
            for (JSONObject entry : entries) {
                arr.put(entry);
            }
            ret.put("generations", arr);
            ret.put("latestAllocatedGeneration", latestAllocated);
            ret.put("latestRecoverableGeneration", latestRecoverable);
            ret.put("corruptManifestCount", corruptCount);
            ret.put("rescanned", rescanned);
            return ret;
        }
    }

    private int countDiskGenerationFilesLocked() {
        File[] files = manifestsDir.listFiles();
        if (files == null) return 0;
        int count = 0;
        for (File f : files) {
            if (f.isFile() && GEN_FILE_PATTERN.matcher(f.getName()).matches()) {
                count += 1;
            }
        }
        return count;
    }

    @NonNull
    public JSONObject readGenerationManifest(int generation) throws IOException, JSONException {
        synchronized (ioLock) {
            File target = generationFile(generation);
            if (!target.exists() || !target.isFile()) {
                throw new IOException("备份世代不存在: " + generation);
            }
            byte[] plain = decryptChecked(readAllBytes(target));
            JSONObject manifest = new JSONObject(new String(plain, StandardCharsets.UTF_8));
            BackupManifest.validate(manifest);
            return manifest;
        }
    }

    /** 完整解密并校验指定世代清单及其引用的每一个加密分片 */
    @NonNull
    public JSONObject verifyGeneration(int generation) throws JSONException {
        synchronized (ioLock) {
            JSONObject ret = new JSONObject();
            ret.put("generation", generation);
            try {
                JSONObject manifest = readGenerationManifest(generation);
                List<BackupManifest.ChunkRef> refs = BackupManifest.collectChunkRefs(manifest);
                int verified = 0;
                JSONArray failed = new JSONArray();
                for (BackupManifest.ChunkRef ref : refs) {
                    try {
                        byte[] plain = readChunk(ref.category, ref.key);
                        String sha = BackupCrypto.sha256Hex(plain);
                        if (ref.sha256.equals(sha)) {
                            verified += 1;
                        } else {
                            failed.put(ref.canonicalId() + ":sha_mismatch");
                        }
                    } catch (BackupCrypto.KeystoreUnavailableException e) {
                        throw e;
                    } catch (Exception e) {
                        failed.put(ref.canonicalId() + ":" + (e.getMessage() != null ? e.getMessage() : "read_failed"));
                    }
                }
                boolean valid = failed.length() == 0;
                ret.put("valid", valid);
                ret.put("verifiedChunks", verified);
                ret.put("totalChunks", refs.size());
                ret.put("failedChunks", failed);
                ret.put("contentDigest", manifest.optString("contentDigest", ""));
                return ret;
            } catch (BackupCrypto.KeystoreUnavailableException e) {
                ret.put("valid", false);
                ret.put("keystoreUnavailable", true);
                ret.put("error", e.getMessage());
                return ret;
            } catch (Exception e) {
                ret.put("valid", false);
                ret.put("error", e.getMessage() != null ? e.getMessage() : "校验失败");
                return ret;
            }
        }
    }

    // -----------------------------------------------------------------------
    // 独立恢复前快照槽位（recovery/pre-restore.enc）
    // -----------------------------------------------------------------------

    public void savePreRestoreSnapshot(@NonNull JSONObject manifestInput) throws IOException, JSONException {
        synchronized (ioLock) {
            ensureDirectories();
            checkKeystoreFault();
            // M0-3：存在已保存快照/写入中/回滚失败的未解决恢复操作且已有合法原库快照时，禁止覆写唯一原库快照
            if (preRestoreFile.exists() && preRestoreFile.isFile()) {
                OpLogReadResult opLogRes = readOpLogCheckedLocked();
                if (hasActivePreRestoreOwnerLocked(opLogRes.opLog)) {
                    boolean existingValid = false;
                    try {
                        byte[] plain = decryptChecked(readAllBytes(preRestoreFile));
                        JSONObject existing = new JSONObject(new String(plain, StandardCharsets.UTF_8));
                        BackupManifest.validate(existing);
                        existingValid = true;
                    } catch (BackupCrypto.KeystoreUnavailableException e) {
                        throw e;
                    } catch (Exception ignored) {
                        existingValid = false;
                    }
                    if (existingValid) {
                        recordDiag("backup.pre_restore.protected_existing", "pending_restore_present");
                        throw new IOException("存在未解决的恢复操作，拒绝覆盖唯一原库恢复前快照");
                    }
                }
            }
            JSONObject manifest = new JSONObject(manifestInput.toString());
            manifest.put("schemaVersion", BackupManifest.SCHEMA_VERSION);
            if (manifest.optLong("createdAt", 0L) <= 0L) {
                manifest.put("createdAt", System.currentTimeMillis());
            }
            BackupManifest.validate(manifest);
            // 保存前必须严格验证恢复前快照引用的全部分片均可完整解密且摘要匹配
            verifyAllManifestChunksStrictLocked(manifest);
            byte[] bytes = manifest.toString().getBytes(StandardCharsets.UTF_8);
            writeEncryptedVerifiedAtomic(preRestoreFile, bytes, BackupCrypto.sha256Hex(bytes), "recovery/pre-restore", true);
            // 落盘后再次完整回读验证清单与分片
            JSONObject readBack = readPreRestoreSnapshot();
            if (readBack == null) {
                throw new IOException("恢复前快照写后回读为空");
            }
            verifyAllManifestChunksStrictLocked(readBack);
            recordDiag("backup.pre_restore.saved", "books=" + manifest.getJSONObject("summary").optInt("bookCount"));
        }
    }

    @Nullable
    public JSONObject readPreRestoreSnapshot() throws IOException, JSONException {
        synchronized (ioLock) {
            if (!preRestoreFile.exists() || !preRestoreFile.isFile()) {
                return null;
            }
            String text = readEncryptedJsonTextCachedLocked("recovery/pre-restore", preRestoreFile);
            JSONObject manifest = new JSONObject(text);
            BackupManifest.validate(manifest);
            return manifest;
        }
    }

    public void clearPreRestoreSnapshot() {
        synchronized (ioLock) {
            verifiedCipherCache.remove("recovery/pre-restore");
            if (preRestoreFile.exists()) {
                long len = preRestoreFile.length();
                if (preRestoreFile.delete() && cachedStorageBytes >= 0L) {
                    cachedStorageBytes = Math.max(0L, cachedStorageBytes - len);
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // 可恢复操作意图日志（operations/op-log.enc）
    // -----------------------------------------------------------------------

    private static final class OpLogReadResult {
        final JSONObject opLog;
        final boolean corrupt;

        OpLogReadResult(@NonNull JSONObject opLog, boolean corrupt) {
            this.opLog = opLog;
            this.corrupt = corrupt;
        }
    }

    private OpLogReadResult readOpLogCheckedLocked() throws IOException {
        if (!opLogFile.exists() || !opLogFile.isFile()) {
            JSONObject fresh = new JSONObject();
            try {
                fresh.put("emptyLibraryIntent", false);
                fresh.put("operations", new JSONArray());
            } catch (JSONException ignored) {
                // ignore
            }
            return new OpLogReadResult(fresh, false);
        }
        try {
            String opText = readEncryptedJsonTextCachedLocked("operations/op-log", opLogFile);
            JSONObject obj = new JSONObject(opText);
            if (!obj.has("operations")) {
                obj.put("operations", new JSONArray());
            }
            return new OpLogReadResult(obj, false);
        } catch (BackupCrypto.KeystoreUnavailableException e) {
            throw e;
        } catch (Exception e) {
            recordDiag("backup.oplog_corrupt", e.getMessage());
            JSONObject fresh = new JSONObject();
            try {
                fresh.put("emptyLibraryIntent", false);
                fresh.put("operations", new JSONArray());
            } catch (JSONException ignored) {
                // ignore
            }
            return new OpLogReadResult(fresh, true);
        }
    }

    private static boolean hasPendingRestoreOperationLocked(@NonNull JSONObject opLog) {
        JSONArray ops = opLog.optJSONArray("operations");
        if (ops == null) return false;
        for (int i = 0; i < ops.length(); i++) {
            JSONObject item = ops.optJSONObject(i);
            if (
                item != null &&
                "restore_generation".equals(item.optString("type", "")) &&
                "pending".equals(item.optString("status", ""))
            ) {
                return true;
            }
        }
        return false;
    }

    /** 仅当挂起恢复已越过 prepared 阶段（拥有有效 pre-restore.enc）时，才禁止新 savePreRestoreSnapshot 覆写 */
    private static boolean hasActivePreRestoreOwnerLocked(@NonNull JSONObject opLog) {
        JSONArray ops = opLog.optJSONArray("operations");
        if (ops == null) return false;
        for (int i = 0; i < ops.length(); i++) {
            JSONObject item = ops.optJSONObject(i);
            if (
                item != null &&
                "restore_generation".equals(item.optString("type", "")) &&
                "pending".equals(item.optString("status", ""))
            ) {
                String phase = item.optString("phase", "");
                if (!"prepared".equals(phase)) {
                    return true;
                }
            }
        }
        return false;
    }

    private JSONObject readOpLogLocked() throws IOException {
        return readOpLogCheckedLocked().opLog;
    }

    private void writeOpLogLocked(@NonNull JSONObject opLog) throws IOException {
        JSONArray ops = opLog.optJSONArray("operations");
        if (ops != null && ops.length() > MAX_OP_LOG_ENTRIES) {
            JSONArray trimmed = new JSONArray();
            for (int i = ops.length() - MAX_OP_LOG_ENTRIES; i < ops.length(); i++) {
                trimmed.put(ops.opt(i));
            }
            try {
                opLog.put("operations", trimmed);
            } catch (JSONException ignored) {
                // ignore
            }
        }
        byte[] bytes = opLog.toString().getBytes(StandardCharsets.UTF_8);
        writeEncryptedVerifiedAtomic(opLogFile, bytes, BackupCrypto.sha256Hex(bytes), "operations/op-log", true);
    }

    public void recordOperation(
        @NonNull String opId,
        @NonNull String type,
        @Nullable String targetId
    ) throws IOException, JSONException {
        recordOperation(opId, type, targetId, null);
    }

    public void recordOperation(
        @NonNull String opId,
        @NonNull String type,
        @Nullable String targetId,
        @Nullable JSONObject extra
    ) throws IOException, JSONException {
        synchronized (ioLock) {
            ensureDirectories();
            JSONObject opLog = readOpLogLocked();
            JSONArray ops = opLog.optJSONArray("operations");
            if (ops == null) {
                ops = new JSONArray();
                opLog.put("operations", ops);
            }
            JSONObject entry = new JSONObject();
            entry.put("opId", opId);
            entry.put("type", type);
            entry.put("targetId", targetId != null ? targetId : "");
            entry.put("status", "pending");
            entry.put("createdAt", System.currentTimeMillis());
            if (extra != null) {
                java.util.Iterator<String> keys = extra.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    if (!entry.has(k)) {
                        entry.put(k, extra.opt(k));
                    }
                }
            }
            if (!entry.has("baselineGeneration")) {
                entry.put("baselineGeneration", computeHighestAllocatedGenerationLocked());
            }
            ops.put(entry);
            writeOpLogLocked(opLog);
            recordDiag("backup.op.pending", type + ":" + opId);
        }
    }

    public void updateOperationStatus(
        @NonNull String opId,
        @NonNull String status,
        @Nullable Boolean emptyLibraryIntent
    ) throws IOException, JSONException {
        updateOperationStatus(opId, status, emptyLibraryIntent, null);
    }

    public void updateOperationStatus(
        @NonNull String opId,
        @NonNull String status,
        @Nullable Boolean emptyLibraryIntent,
        @Nullable String phase
    ) throws IOException, JSONException {
        synchronized (ioLock) {
            ensureDirectories();
            JSONObject opLog = readOpLogLocked();
            JSONArray ops = opLog.optJSONArray("operations");
            if (ops != null) {
                for (int i = ops.length() - 1; i >= 0; i--) {
                    JSONObject item = ops.optJSONObject(i);
                    if (item != null && opId.equals(item.optString("opId", ""))) {
                        item.put("status", status);
                        if (phase != null && !phase.isEmpty()) {
                            item.put("phase", phase);
                        }
                        item.put("updatedAt", System.currentTimeMillis());
                        break;
                    }
                }
            }
            if (emptyLibraryIntent != null) {
                opLog.put("emptyLibraryIntent", emptyLibraryIntent.booleanValue());
            }
            writeOpLogLocked(opLog);
            recordDiag("backup.op." + status, opId + (phase != null ? ":" + phase : ""));
        }
    }

    private void setEmptyLibraryIntentLocked(boolean emptyIntent) throws IOException, JSONException {
        JSONObject opLog = readOpLogLocked();
        if (opLog.optBoolean("emptyLibraryIntent", false) == emptyIntent) {
            return;
        }
        opLog.put("emptyLibraryIntent", emptyIntent);
        writeOpLogLocked(opLog);
    }

    public void setEmptyLibraryIntent(boolean emptyIntent) throws IOException, JSONException {
        synchronized (ioLock) {
            ensureDirectories();
            setEmptyLibraryIntentLocked(emptyIntent);
        }
    }

    @NonNull
    public JSONObject getOperationLog() throws IOException, JSONException {
        synchronized (ioLock) {
            ensureDirectories();
            return readOpLogLocked();
        }
    }

    // -----------------------------------------------------------------------
    // 综合状态查询
    // -----------------------------------------------------------------------

    @NonNull
    public JSONObject getStatus() throws JSONException {
        long opStart = System.nanoTime();
        long lockWaitStart = System.nanoTime();
        synchronized (ioLock) {
            long lockAcquired = System.nanoTime();
            try {
                ensureDirectories();
                long storageBytes = cachedStorageBytes;
                if (storageBytes < 0L) {
                    storageBytes = computeDirectorySize(rootDir);
                    cachedStorageBytes = storageBytes;
                }
                JSONObject ret = new JSONObject();
                ret.put("available", true);
                ret.put("encrypted", true);
                ret.put("storageBytes", storageBytes);
                ret.put("freeSpaceBytes", rootDir.getUsableSpace());
                ret.put("hasPreRestoreSnapshot", preRestoreFile.exists() && preRestoreFile.isFile());
                ret.put("restoreInProgress", restoreInProgress.get());
                ret.put("restoreEpoch", restoreEpoch.get());

                try {
                    checkKeystoreFault();
                    boolean keyHealthy = crypto.isKeyAvailable();
                    ret.put("keystoreHealthy", keyHealthy);
                    if (!keyHealthy) {
                        ret.put("lastError", "Android Keystore 密钥不可用，已保留历史备份文件");
                        ret.put("generations", new JSONArray());
                        ret.put("latestAllocatedGeneration", computeHighestAllocatedGenerationLocked());
                        ret.put("latestRecoverableGeneration", 0);
                        ret.put("corruptManifestCount", 0);
                        ret.put("emptyLibraryIntent", false);
                        ret.put("pendingOperations", new JSONArray());
                        return ret;
                    }
                    JSONObject listed = listGenerations();
                    ret.put("generations", listed.getJSONArray("generations"));
                    ret.put("latestAllocatedGeneration", listed.optInt("latestAllocatedGeneration", 0));
                    ret.put("latestRecoverableGeneration", listed.optInt("latestRecoverableGeneration", 0));
                    ret.put("corruptManifestCount", listed.optInt("corruptManifestCount", 0));
                    ret.put("rescanned", listed.optBoolean("rescanned", false));
                    JSONObject opLog = readOpLogLocked();
                    ret.put("emptyLibraryIntent", opLog.optBoolean("emptyLibraryIntent", false));
                    JSONArray pending = new JSONArray();
                    JSONArray allOps = opLog.optJSONArray("operations");
                    if (allOps != null) {
                        for (int i = 0; i < allOps.length(); i++) {
                            JSONObject item = allOps.optJSONObject(i);
                            if (item != null && "pending".equals(item.optString("status", ""))) {
                                pending.put(item);
                            }
                        }
                    }
                    ret.put("pendingOperations", pending);
                    ret.put("lastError", lastError != null ? lastError : JSONObject.NULL);
                } catch (BackupCrypto.KeystoreUnavailableException e) {
                    ret.put("keystoreHealthy", false);
                    ret.put("lastError", e.getMessage());
                    ret.put("generations", new JSONArray());
                    ret.put("latestAllocatedGeneration", computeHighestAllocatedGenerationLocked());
                    ret.put("latestRecoverableGeneration", 0);
                    ret.put("corruptManifestCount", 0);
                    ret.put("emptyLibraryIntent", false);
                    ret.put("pendingOperations", new JSONArray());
                } catch (Exception e) {
                    ret.put("keystoreHealthy", true);
                    ret.put("lastError", e.getMessage() != null ? e.getMessage() : "读取备份状态失败");
                    ret.put("generations", new JSONArray());
                    ret.put("latestAllocatedGeneration", computeHighestAllocatedGenerationLocked());
                    ret.put("latestRecoverableGeneration", 0);
                    ret.put("corruptManifestCount", 0);
                    ret.put("emptyLibraryIntent", false);
                    ret.put("pendingOperations", new JSONArray());
                }
                return ret;
            } finally {
                long now = System.nanoTime();
                recordLockWaitAndHold(lockWaitStart, lockAcquired, now);
                long dur = now - opStart;
                metricGetStatusCount.incrementAndGet();
                metricGetStatusNanos.addAndGet(dur);
                updateMax(metricMaxGetStatusNanos, dur);
            }
        }
    }

    private static long computeDirectorySize(@NonNull File dir) {
        if (!dir.exists()) return 0L;
        if (dir.isFile()) return dir.length();
        long sum = 0L;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File c : children) {
                sum += computeDirectorySize(c);
            }
        }
        return sum;
    }

    private byte[] readAllBytesTimed(@NonNull File file) throws IOException {
        long t0 = System.nanoTime();
        try {
            return readAllBytes(file);
        } finally {
            metricFileReadNanos.addAndGet(System.nanoTime() - t0);
        }
    }

    private static byte[] readAllBytes(@NonNull File file) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(Math.max(file.length(), 1024L), 4 * 1024 * 1024));
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
        }
        return out.toByteArray();
    }
}
