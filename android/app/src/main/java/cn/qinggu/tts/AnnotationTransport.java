package cn.qinggu.tts;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** 后台页面的 HttpTransport 适配器。请求内容和认证头只在内存中传递。 */
final class AnnotationTransport {
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private volatile HttpsURLConnection active;

    void post(String url, String authorization, String body, Consumer<String> deliver) {
        if (network.isShutdown()) return;
        network.execute(() -> {
            HttpsURLConnection connection = null;
            try {
                connection = (HttpsURLConnection) new URL(url).openConnection();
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
                InputStream stream = status == 200 ? connection.getInputStream() : connection.getErrorStream();
                StringBuilder text = new StringBuilder();
                if (stream != null) {
                    try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = reader.readLine()) != null) text.append(line).append('\n');
                    }
                }
                deliver.accept(new JSONObject().put("status", status).put("text", text.toString()).toString());
            } catch (Exception error) {
                deliver.accept("null");
            } finally {
                active = null;
                if (connection != null) connection.disconnect();
            }
        });
    }

    void close() {
        network.shutdownNow();
        HttpsURLConnection connection = active;
        if (connection != null) connection.disconnect();
    }
}
