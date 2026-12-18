package cn.qinggu.tts.idlecache;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.File;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 原生诊断事件环状文件（脱敏，最多保留最近 40 条）。
 *
 * 严禁写入任何 API Key、Authorization、书稿正文或音频；detail 只允许传入事件分类/原因短语。
 * 独立于 state.json，重启后仍可导出。
 */
public final class IdleCacheDiagnostics {

    private static final int MAX_EVENTS = 40;
    private static final String FILE_NAME = "diagnostics.json";
    private static final String HTTP_STATS_FILE = "http_stats.json";
    private static final Object LOCK = new Object();

    private IdleCacheDiagnostics() {}

    public static void record(@NonNull Context context, @NonNull String event, @Nullable String detail) {
        synchronized (LOCK) {
            try {
                JSONArray arr = readArray(context);
                JSONObject entry = new JSONObject();
                entry.put("at", System.currentTimeMillis());
                entry.put("event", shortText(maskCredentials(event), 64));
                if (detail != null && !detail.isEmpty()) {
                    entry.put("detail", shortText(maskCredentials(detail), 160));
                }
                arr.put(entry);
                // 只保留最近 MAX_EVENTS 条
                JSONArray trimmed = new JSONArray();
                int start = Math.max(0, arr.length() - MAX_EVENTS);
                for (int i = start; i < arr.length(); i++) {
                    trimmed.put(arr.optJSONObject(i));
                }
                writeArray(context, trimmed);
            } catch (Exception ignored) {
                // 诊断写入绝不崩溃主流程
            }
        }
    }

    public static void recordHttpCounter(@NonNull Context context, @NonNull String field) {
        synchronized (LOCK) {
            try {
                JSONObject stats = readHttpStats(context);
                stats.put(field, stats.optInt(field, 0) + 1);
                File f = new File(new File(context.getFilesDir(), "idle_cache"), HTTP_STATS_FILE);
                File parent = f.getParentFile();
                if (parent != null && !parent.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    parent.mkdirs();
                }
                NativeAudioCacheStore.atomicWrite(f, stats.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception ignored) {
                // 诊断统计绝不崩溃主流程
            }
        }
    }

    @NonNull
    public static JSONObject httpStatsSnapshot(@NonNull Context context) {
        synchronized (LOCK) {
            return readHttpStats(context);
        }
    }

    private static JSONObject readHttpStats(Context context) {
        JSONObject def = new JSONObject();
        try {
            def.put("requests", 0);
            def.put("success", 0);
            def.put("failed", 0);
            def.put("retries", 0);
            File f = new File(new File(context.getFilesDir(), "idle_cache"), HTTP_STATS_FILE);
            if (!f.exists() || !f.isFile()) {
                return def;
            }
            byte[] raw = NativeAudioCacheStore.readAllBytes(f);
            JSONObject loaded = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            def.put("requests", loaded.optInt("requests", 0));
            def.put("success", loaded.optInt("success", 0));
            def.put("failed", loaded.optInt("failed", 0));
            def.put("retries", loaded.optInt("retries", 0));
        } catch (Exception ignored) {
            // 返回默认值
        }
        return def;
    }

    @NonNull
    public static JSONArray snapshot(@NonNull Context context) {
        synchronized (LOCK) {
            return readArray(context);
        }
    }

    /** 最基本的凭据模式掩码：即便调用方误传，也绝不把凭据写进诊断文件。 */
    private static String maskCredentials(String text) {
        if (text == null) {
            return "";
        }
        String s = text.replaceAll("(?i)(api[-_]?key|authorization|auth|token|secret|password)\\s*[:=]\\s*\\S+", "$1=***");
        s = s.replaceAll("(?i)Bearer\\s+[A-Za-z0-9._~+/=-]{8,}", "Bearer ***");
        return s;
    }

    private static String shortText(String value, int max) {
        String v = value == null ? "" : value.replace('\n', ' ').replace('\r', ' ').trim();
        return v.length() > max ? v.substring(0, max) : v;
    }

    private static File fileFor(Context context) {
        return new File(new File(context.getFilesDir(), "idle_cache"), FILE_NAME);
    }

    private static JSONArray readArray(Context context) {
        try {
            File f = fileFor(context);
            if (!f.exists() || !f.isFile()) {
                return new JSONArray();
            }
            byte[] raw = NativeAudioCacheStore.readAllBytes(f);
            return new JSONArray(new String(raw, StandardCharsets.UTF_8));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private static void writeArray(Context context, JSONArray arr) throws Exception {
        File f = fileFor(context);
        File parent = f.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        NativeAudioCacheStore.atomicWrite(f, arr.toString().getBytes(StandardCharsets.UTF_8));
    }
}
