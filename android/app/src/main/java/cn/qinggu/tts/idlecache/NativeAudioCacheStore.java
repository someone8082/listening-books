package cn.qinggu.tts.idlecache;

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
        if (indexFile.exists() && indexFile.isFile()) {
            try {
                byte[] raw = readAllBytes(indexFile);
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
        atomicWrite(indexFile, index.toString().getBytes(StandardCharsets.UTF_8));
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

    static void atomicWrite(File target, byte[] data) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        File tmp = new File(parent, target.getName() + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(data);
            fos.flush();
            try {
                fos.getFD().sync();
            } catch (IOException ignored) {
                // 部分文件系统不支持 fsync，忽略
            }
        }
        if (tmp.renameTo(target)) {
            return;
        }
        if (target.exists() && target.delete() && tmp.renameTo(target)) {
            return;
        }
        // 极端文件系统 rename 失败时兜底直接覆写并清临时文件
        try (FileOutputStream fos = new FileOutputStream(target)) {
            fos.write(data);
            fos.flush();
        } finally {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        }
    }
}
