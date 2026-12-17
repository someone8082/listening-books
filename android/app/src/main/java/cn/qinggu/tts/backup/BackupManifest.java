package cn.qinggu.tts.backup;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 不可变备份世代清单（Manifest）结构校验与引用分片提取。
 */
public final class BackupManifest {

    public static final int SCHEMA_VERSION = 1;
    /** 仅允许单级或两级安全路径段，杜绝路径穿越与非法字符 */
    private static final Pattern SAFE_KEY_PATTERN = Pattern.compile("^[a-zA-Z0-9._-]{1,96}(/[a-zA-Z0-9._-]{1,96})?$");
    private static final Pattern SAFE_SHA256_PATTERN = Pattern.compile("^[0-9a-f]{64}$");

    private BackupManifest() {}

    public static boolean isSafeChunkKey(@Nullable String key) {
        if (key == null || key.isEmpty()) {
            return false;
        }
        if (key.contains("..") || key.startsWith("/") || key.endsWith("/")) {
            return false;
        }
        return SAFE_KEY_PATTERN.matcher(key).matches();
    }

    public static boolean isValidSha256(@Nullable String hex) {
        return hex != null && SAFE_SHA256_PATTERN.matcher(hex).matches();
    }

    /** 代表清单中引用的一个加密分片（类别 + 安全键 + 期望明文 SHA-256） */
    public static final class ChunkRef {
        public final String category;
        public final String key;
        public final String sha256;

        public ChunkRef(@NonNull String category, @NonNull String key, @NonNull String sha256) {
            this.category = category;
            this.key = key;
            this.sha256 = sha256;
        }

        @NonNull
        public String canonicalId() {
            return category + "/" + key;
        }
    }

    /** 校验清单必需字段、类型、边界及安全约束（绝不含 API Key） */
    public static void validate(@NonNull JSONObject manifest) throws IOException {
        int schemaVersion = manifest.optInt("schemaVersion", -1);
        if (schemaVersion != SCHEMA_VERSION) {
            throw new IOException("不支持的备份 schemaVersion: " + schemaVersion);
        }
        long createdAt = manifest.optLong("createdAt", 0L);
        if (createdAt <= 0L) {
            throw new IOException("清单缺少合法 createdAt");
        }
        String contentDigest = manifest.optString("contentDigest", "");
        if (!isValidSha256(contentDigest)) {
            throw new IOException("清单缺少合法 contentDigest");
        }
        if (manifest.has("apiKey") || manifest.has("settings") || manifest.has("authorization")) {
            throw new IOException("自动备份清单禁止包含 settings/apiKey/authorization");
        }
        JSONObject summary = manifest.optJSONObject("summary");
        if (summary == null) {
            throw new IOException("清单缺少 summary");
        }
        for (String countField : new String[] {
            "bookCount",
            "chapterCount",
            "characterCount",
            "clonedVoiceCount",
            "aiHistoryCount",
        }) {
            if (!summary.has(countField) || summary.optInt(countField, -1) < 0) {
                throw new IOException("summary 字段非法: " + countField);
            }
        }
        JSONArray books = manifest.optJSONArray("books");
        if (books == null) {
            throw new IOException("清单缺少 books 数组");
        }
        if (books.length() != summary.optInt("bookCount", -1)) {
            throw new IOException("books 数组长度与 summary.bookCount 不一致");
        }
        int totalChapters = 0;
        for (int i = 0; i < books.length(); i++) {
            JSONObject bookRef = books.optJSONObject(i);
            if (bookRef == null) {
                throw new IOException("books[" + i + "] 非对象");
            }
            validateChunkEntry(bookRef.optJSONObject("meta"), "books");
            validateChunkEntry(bookRef.optJSONObject("characters"), "books");
            if (bookRef.has("aiHistory") && !bookRef.isNull("aiHistory")) {
                validateChunkEntry(bookRef.optJSONObject("aiHistory"), "books");
            }
            JSONArray chapters = bookRef.optJSONArray("chapters");
            if (chapters == null) {
                throw new IOException("books[" + i + "] 缺少 chapters");
            }
            totalChapters += chapters.length();
            for (int j = 0; j < chapters.length(); j++) {
                validateChunkEntry(chapters.optJSONObject(j), "books");
            }
        }
        if (totalChapters != summary.optInt("chapterCount", -1)) {
            throw new IOException("章节分片总数与 summary.chapterCount 不一致");
        }

        JSONObject voices = manifest.optJSONObject("voices");
        if (voices == null) {
            throw new IOException("清单缺少 voices 对象");
        }
        validateChunkEntry(voices.optJSONObject("meta"), "voices");
        JSONArray audioBlobs = voices.optJSONArray("audioBlobs");
        if (audioBlobs == null) {
            throw new IOException("voices 缺少 audioBlobs 数组");
        }
        for (int i = 0; i < audioBlobs.length(); i++) {
            validateChunkEntry(audioBlobs.optJSONObject(i), "voices");
        }

        if (manifest.has("progress") && !manifest.isNull("progress")) {
            validateChunkEntry(manifest.optJSONObject("progress"), "progress");
        }
    }

    private static void validateChunkEntry(@Nullable JSONObject entry, @NonNull String category) throws IOException {
        if (entry == null) {
            throw new IOException("缺少分片引用: " + category);
        }
        String key = entry.optString("key", "");
        String sha = entry.optString("sha256", "");
        if (!isSafeChunkKey(key)) {
            throw new IOException("非法分片键 (" + category + "): " + key);
        }
        if (!isValidSha256(sha)) {
            throw new IOException("非法分片摘要 (" + category + "/" + key + ")");
        }
    }

    /** 收集清单引用的全部分片（去重后按稳定列表返回，用于完整性校验与 GC） */
    @NonNull
    public static List<ChunkRef> collectChunkRefs(@NonNull JSONObject manifest) {
        List<ChunkRef> list = new ArrayList<>();
        Set<String> seen = new HashSet<>();

        JSONArray books = manifest.optJSONArray("books");
        if (books != null) {
            for (int i = 0; i < books.length(); i++) {
                JSONObject b = books.optJSONObject(i);
                if (b == null) continue;
                addRef(list, seen, "books", b.optJSONObject("meta"));
                addRef(list, seen, "books", b.optJSONObject("characters"));
                if (b.has("aiHistory") && !b.isNull("aiHistory")) {
                    addRef(list, seen, "books", b.optJSONObject("aiHistory"));
                }
                JSONArray chapters = b.optJSONArray("chapters");
                if (chapters != null) {
                    for (int j = 0; j < chapters.length(); j++) {
                        addRef(list, seen, "books", chapters.optJSONObject(j));
                    }
                }
            }
        }

        JSONObject voices = manifest.optJSONObject("voices");
        if (voices != null) {
            addRef(list, seen, "voices", voices.optJSONObject("meta"));
            JSONArray audioBlobs = voices.optJSONArray("audioBlobs");
            if (audioBlobs != null) {
                for (int i = 0; i < audioBlobs.length(); i++) {
                    addRef(list, seen, "voices", audioBlobs.optJSONObject(i));
                }
            }
        }

        if (manifest.has("progress") && !manifest.isNull("progress")) {
            addRef(list, seen, "progress", manifest.optJSONObject("progress"));
        }
        return Collections.unmodifiableList(list);
    }

    private static void addRef(
        @NonNull List<ChunkRef> list,
        @NonNull Set<String> seen,
        @NonNull String category,
        @Nullable JSONObject entry
    ) {
        if (entry == null) return;
        String key = entry.optString("key", "");
        String sha = entry.optString("sha256", "");
        if (!isSafeChunkKey(key) || !isValidSha256(sha)) return;
        String canonical = category + "/" + key;
        if (seen.add(canonical)) {
            list.add(new ChunkRef(category, key, sha));
        }
    }

    /** 构造用于列表展示与索引存储的轻量世代元信息 */
    @NonNull
    public static JSONObject toMetaEntry(@NonNull JSONObject manifest) throws JSONException {
        JSONObject meta = new JSONObject();
        meta.put("schemaVersion", manifest.optInt("schemaVersion", SCHEMA_VERSION));
        meta.put("generation", manifest.optInt("generation", 0));
        meta.put("createdAt", manifest.optLong("createdAt", 0L));
        meta.put("reason", manifest.optString("reason", "auto"));
        meta.put("contentDigest", manifest.optString("contentDigest", ""));
        meta.put("emptyLibraryIntent", manifest.optBoolean("emptyLibraryIntent", false));
        JSONObject summary = manifest.optJSONObject("summary");
        if (summary != null) {
            meta.put("summary", new JSONObject(summary.toString()));
        }
        return meta;
    }
}
