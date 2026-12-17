package cn.qinggu.tts.idlecache;

import android.content.Context;
import android.util.AtomicFile;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Android 私有目录音频文件缓存（受 allowBackup=false 保护）。
 *
 * 设计要点：
 * - 文件路径：files/audio_cache/<16位十六进制cacheKey>.<mp3|wav>，严格校验 key 防路径穿越。
 * - 与 TypeScript 层 `buildCacheKey()` 共用同一份 16 位十六进制 FNV-1a 缓存键。
 * - 所有写入走 `.tmp` + fsync + 原子重命名，避免进程被系统强杀留下半截损坏音频。
 */
public final class NativeAudioCacheStore {

    private static final String DIR_NAME = "audio_cache";
    private static final String INDEX_FILE_NAME = "index.json";
    private static final Pattern SAFE_KEY_PATTERN = Pattern.compile("^[0-9a-f]{16}$");

    private static volatile NativeAudioCacheStore instance;
    private static volatile boolean failNextDeleteForMockTest = false;

    /** 仅用于 mockTest R06 故障注入或单测：让下一次 delete() 显式抛出 IOException */
    public static void setFailNextDeleteForMockTest(boolean fail) {
        failNextDeleteForMockTest = fail;
    }

    /** 测试用：重置单例。 */
    static void resetSingletonForTest() {
        synchronized (NativeAudioCacheStore.class) {
            instance = null;
            failNextDeleteForMockTest = false;
        }
    }

    private final File cacheDir;
    private final File indexFile;
    private final Object lock = new Object();
    private JSONObject indexCache;

    public static final class AudioRecord {
        public final String key;
        public final String bookId;
        public final String mimeType;
        public final byte[] bytes;
        public final long createdAt;

        public AudioRecord(String key, String bookId, String mimeType, byte[] bytes, long createdAt) {
            this.key = key;
            this.bookId = bookId;
            this.mimeType = mimeType;
            this.bytes = bytes;
            this.createdAt = createdAt;
        }
    }

    public static final class CacheStats {
        public final int count;
        public final long sizeBytes;

        public CacheStats(int count, long sizeBytes) {
            this.count = count;
            this.sizeBytes = sizeBytes;
        }
    }

    public static NativeAudioCacheStore getInstance(@NonNull Context context) {
        if (instance == null) {
            synchronized (NativeAudioCacheStore.class) {
                if (instance == null) {
                    instance = new NativeAudioCacheStore(context.getApplicationContext());
                }
            }
        }
        return instance;
    }

    private NativeAudioCacheStore(@NonNull Context appContext) {
        this.cacheDir = new File(appContext.getFilesDir(), DIR_NAME);
        this.indexFile = new File(this.cacheDir, INDEX_FILE_NAME);
        ensureDir();
    }

    private void ensureDir() {
        if (!cacheDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            cacheDir.mkdirs();
        }
    }

    public static boolean isValidKey(@Nullable String key) {
        return key != null && SAFE_KEY_PATTERN.matcher(key).matches();
    }

    /** 按魔数识别 MiMo 返回的 MP3 / WAV，与 src/core/audioMime.ts 保持一致 */
    @Nullable
    public static String detectSupportedAudioMime(@Nullable byte[] bytes) {
        if (bytes == null || bytes.length < 2) {
            return null;
        }
        if (
            bytes.length >= 12 &&
            bytes[0] == 'R' &&
            bytes[1] == 'I' &&
            bytes[2] == 'F' &&
            bytes[3] == 'F' &&
            bytes[8] == 'W' &&
            bytes[9] == 'A' &&
            bytes[10] == 'V' &&
            bytes[11] == 'E'
        ) {
            return "audio/wav";
        }
        if (bytes.length >= 3 && bytes[0] == 'I' && bytes[1] == 'D' && bytes[2] == '3') {
            return "audio/mpeg";
        }
        if ((bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xE0) == 0xE0) {
            return "audio/mpeg";
        }
        return null;
    }

    private static String extForMime(@Nullable String mimeType) {
        return "audio/wav".equals(mimeType) ? "wav" : "mp3";
    }

    private JSONObject loadIndexLocked() {
        if (indexCache != null) {
            return indexCache;
        }
        File indexBackup = new File(indexFile.getPath() + ".bak");
        if ((indexFile.exists() && indexFile.isFile()) || indexBackup.exists()) {
            try {
                byte[] raw = atomicRead(indexFile);
                indexCache = new JSONObject(new String(raw, StandardCharsets.UTF_8));
                return indexCache;
            } catch (Exception ignored) {
                // 索引损坏时回退为空表，读取时仍可按磁盘实际文件兜底命中
            }
        }
        indexCache = new JSONObject();
        return indexCache;
    }

    private void saveIndexLocked(JSONObject index) throws IOException {
        ensureDir();
        try {
            atomicWrite(indexFile, index.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException | RuntimeException e) {
            // 写盘失败：丢弃内存中的新索引，下次强制从磁盘（上一份有效索引）重载，避免内存与磁盘不一致
            indexCache = null;
            if (e instanceof IOException) {
                throw (IOException) e;
            }
            throw new IOException("索引持久化失败", e);
        }
    }

    private File fileFor(String key, String ext) {
        return new File(cacheDir, key + "." + ext);
    }

    @Nullable
    private File findExistingAudioFileLocked(String key, @Nullable JSONObject meta) {
        if (meta != null) {
            String ext = meta.optString("ext", "");
            if ("mp3".equals(ext) || "wav".equals(ext)) {
                File f = fileFor(key, ext);
                if (f.exists() && f.isFile() && f.length() > 0) {
                    return f;
                }
            }
        }
        File mp3 = fileFor(key, "mp3");
        if (mp3.exists() && mp3.isFile() && mp3.length() > 0) {
            return mp3;
        }
        File wav = fileFor(key, "wav");
        if (wav.exists() && wav.isFile() && wav.length() > 0) {
            return wav;
        }
        return null;
    }

    public boolean has(@Nullable String key) {
        if (!isValidKey(key)) {
            return false;
        }
        synchronized (lock) {
            JSONObject index = loadIndexLocked();
            JSONObject meta = index.optJSONObject(key);
            return findExistingAudioFileLocked(key, meta) != null;
        }
    }

    @Nullable
    public AudioRecord read(@Nullable String key) throws IOException {
        if (!isValidKey(key)) {
            return null;
        }
        synchronized (lock) {
            JSONObject index = loadIndexLocked();
            JSONObject meta = index.optJSONObject(key);
            File file = findExistingAudioFileLocked(key, meta);
            if (file == null) {
                return null;
            }
            byte[] bytes = readAllBytes(file);
            if (bytes.length == 0) {
                return null;
            }
            String detected = detectSupportedAudioMime(bytes);
            String fallbackMime = file.getName().endsWith(".wav") ? "audio/wav" : "audio/mpeg";
            String mime = detected != null ? detected : (meta != null ? meta.optString("mimeType", fallbackMime) : fallbackMime);
            String bookId = meta != null ? meta.optString("bookId", "unknown") : "unknown";
            long createdAt = meta != null ? meta.optLong("createdAt", file.lastModified()) : file.lastModified();
            return new AudioRecord(key, bookId, mime, bytes, createdAt);
        }
    }

    public void put(
        @NonNull String key,
        @NonNull String bookId,
        @NonNull String mimeType,
        @NonNull byte[] bytes
    ) throws IOException {
        if (!isValidKey(key)) {
            throw new IllegalArgumentException("非法缓存键");
        }
        if (bytes.length == 0) {
            throw new IllegalArgumentException("音频数据为空");
        }
        String detected = detectSupportedAudioMime(bytes);
        if (detected == null) {
            throw new IllegalArgumentException("不支持的音频格式");
        }
        mimeType = detected;
        synchronized (lock) {
            ensureDir();
            String ext = extForMime(mimeType);
            String otherExt = "wav".equals(ext) ? "mp3" : "wav";
            File target = fileFor(key, ext);
            atomicWrite(target, bytes);
            File stale = fileFor(key, otherExt);
            if (stale.exists()) {
                //noinspection ResultOfMethodCallIgnored
                stale.delete();
            }

            JSONObject index = loadIndexLocked();
            try {
                JSONObject meta = new JSONObject();
                meta.put("bookId", bookId);
                meta.put("mimeType", "wav".equals(ext) ? "audio/wav" : "audio/mpeg");
                meta.put("ext", ext);
                meta.put("sizeBytes", bytes.length);
                meta.put("createdAt", System.currentTimeMillis());
                index.put(key, meta);
            } catch (JSONException ignored) {
                // 构造 JSON 不会因常量键失败
            }
            saveIndexLocked(index);
        }
    }

    public void delete(@Nullable String key) throws IOException {
        if (!isValidKey(key)) {
            return;
        }
        if (failNextDeleteForMockTest) {
            failNextDeleteForMockTest = false;
            throw new IOException("模拟原生音频缓存删除失败");
        }
        synchronized (lock) {
            //noinspection ResultOfMethodCallIgnored
            fileFor(key, "mp3").delete();
            //noinspection ResultOfMethodCallIgnored
            fileFor(key, "wav").delete();
            JSONObject index = loadIndexLocked();
            if (index.has(key)) {
                index.remove(key);
                saveIndexLocked(index);
            }
        }
    }

    public void clearBook(@Nullable String bookId) throws IOException {
        if (bookId == null || bookId.trim().isEmpty()) {
            return;
        }
        synchronized (lock) {
            JSONObject index = loadIndexLocked();
            List<String> toRemove = new ArrayList<>();
            Iterator<String> it = index.keys();
            while (it.hasNext()) {
                String k = it.next();
                JSONObject meta = index.optJSONObject(k);
                if (meta != null && bookId.equals(meta.optString("bookId", ""))) {
                    toRemove.add(k);
                }
            }
            for (String k : toRemove) {
                //noinspection ResultOfMethodCallIgnored
                fileFor(k, "mp3").delete();
                //noinspection ResultOfMethodCallIgnored
                fileFor(k, "wav").delete();
                index.remove(k);
            }
            if (!toRemove.isEmpty()) {
                saveIndexLocked(index);
            }
        }
    }

    public void clearAll() throws IOException {
        synchronized (lock) {
            File[] files = cacheDir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (f.isFile()) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
            }
            indexCache = new JSONObject();
            saveIndexLocked(indexCache);
        }
    }

    public CacheStats getStats(@Nullable String bookId) {
        synchronized (lock) {
            JSONObject index = loadIndexLocked();
            int count = 0;
            long sizeBytes = 0L;
            Iterator<String> it = index.keys();
            while (it.hasNext()) {
                String k = it.next();
                JSONObject meta = index.optJSONObject(k);
                if (meta == null) {
                    continue;
                }
                if (bookId != null && !bookId.isEmpty() && !bookId.equals(meta.optString("bookId", ""))) {
                    continue;
                }
                File f = findExistingAudioFileLocked(k, meta);
                if (f != null) {
                    count += 1;
                    sizeBytes += f.length();
                }
            }
            return new CacheStats(count, sizeBytes);
        }
    }

    static byte[] readAllBytes(File file) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(file.length(), 1024 * 1024));
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
        }
        return out.toByteArray();
    }

    /**
     * 强原子写（P2 修复）：显式 fsync + 单步 rename。
     * - 先写临时文件并 getFD().sync()（失败即抛，不触碰正式文件）；
     * - Linux/Android 上对同目录已存在目标 rename 是原子替换，单步完成即可，
     *   避免「.new→target 与删 .bak 之间被杀 → 旧 .bak 覆盖新文件」的丢新窗口；
     * - rename 失败直接抛 IOException（旧正式文件保持原样，不丢失）。
     * 读侧 atomicRead 仍兼容历史遗留的 `.bak`（AtomicFile.openRead 会恢复）。
     */
    static void atomicWrite(File target, byte[] data) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        File tmp = new File(target.getPath() + ".new");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(data);
            fos.flush();
            fos.getFD().sync();
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw e;
        }
        if (!tmp.renameTo(target)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("原子替换失败（已保留旧文件）: " + target);
        }
        // 清理历史遗留的 .bak，避免下次冷启动 atomicRead(AtomicFile.openRead) 反向用旧备份覆盖新文件
        File legacyBackup = new File(target.getPath() + ".bak");
        if (legacyBackup.exists()) {
            //noinspection ResultOfMethodCallIgnored
            legacyBackup.delete();
        }
    }

    /**
     * 原子读（P2 修复配套）：用 {@link AtomicFile#openRead()} 读取。
     * 若上次写盘在「旧文件改名 → 新文件落盘」的间隙被系统杀进程，正式文件可能缺失/半截，
     * 但 AtomicFile 会把 .bak 恢复为正式文件后返回，保证读到上一份完整有效状态，而非损坏的半截产物。
     */
    static byte[] atomicRead(File file) throws IOException {
        AtomicFile atomicFile = new AtomicFile(file);
        try (FileInputStream in = atomicFile.openRead()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream(
                (int) Math.min(Math.max(file.length(), 1024L), 1024 * 1024)
            );
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }
}
