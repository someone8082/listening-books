package cn.qinggu.tts;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONException;
import org.json.JSONObject;

/** 后台页面的 HttpTransport 适配器。请求内容和认证头只在内存中传递，仅记录脱敏请求计数。 */
final class AnnotationTransport {
    private static final AtomicInteger TOTAL_REQUESTS = new AtomicInteger(0);
    private static final AtomicInteger TOTAL_SUCCESS = new AtomicInteger(0);
    private static final AtomicInteger TOTAL_FAILED = new AtomicInteger(0);
    private static final AtomicInteger TOTAL_RETRIES = new AtomicInteger(0);
    private static volatile int lastStatus = 0;
    private static volatile String lastHost = "";

    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private volatile HttpsURLConnection active;

    static JSONObject getStatsJson() {
        JSONObject obj = new JSONObject();
        try {
            obj.put("requests", TOTAL_REQUESTS.get());
            obj.put("success", TOTAL_SUCCESS.get());
            obj.put("failed", TOTAL_FAILED.get());
            obj.put("retries", TOTAL_RETRIES.get());
            obj.put("lastStatus", lastStatus);
            obj.put("lastHost", lastHost);
        } catch (JSONException ignored) {
            // 常量键不会失败
        }
        return obj;
    }

    void post(String url, String authorization, String body, Consumer<String> deliver) {
        if (network.isShutdown()) return;
        network.execute(() -> {
            HttpsURLConnection connection = null;
            TOTAL_REQUESTS.incrementAndGet();
            try {
                URL parsedUrl = new URL(url);
                lastHost = parsedUrl.getHost() != null ? parsedUrl.getHost() : "";
                connection = (HttpsURLConnection) parsedUrl.openConnection();
                active = connection;
                if (network.isShutdown()) return;
                connection.setInstanceFollowRedirects(false);
                connection.setRequestMethod("POST");
                connection.setConnectTimeout(20000);
                connection.setReadTimeout(120000);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setRequestProperty("Authorization", authorization);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
                int status = connection.getResponseCode();
                lastStatus = status;
                if (status >= 200 && status < 300) {
                    TOTAL_SUCCESS.incrementAndGet();
                } else {
                    TOTAL_FAILED.incrementAndGet();

                }
                InputStream stream = status == 200 ? connection.getInputStream() : connection.getErrorStream();
                StringBuilder text = new StringBuilder();
                if (stream != null) {
                    try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = reader.readLine()) != null) text.append(line).append('\n');
                    }
                }
                JSONObject headers = new JSONObject().put("retry-after", connection.getHeaderField("Retry-After"));
                deliver.accept(new JSONObject().put("status", status).put("headers", headers)
                    .put("text", text.toString()).toString());
            } catch (Exception error) {
                if (!network.isShutdown()) {
                    TOTAL_FAILED.incrementAndGet();
                    deliver.accept("null");
                }
            } finally {
                active = null;
                if (connection != null) connection.disconnect();
            }
        });
    }

    void noteRetry() {
        TOTAL_RETRIES.incrementAndGet();
    }

    void close() {
        network.shutdownNow();
        HttpsURLConnection connection = active;
        if (connection != null) connection.disconnect();
    }
}
