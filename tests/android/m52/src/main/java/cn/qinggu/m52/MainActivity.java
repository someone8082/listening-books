package cn.qinggu.m52;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.*;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

public final class MainActivity extends Activity {
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();
    private TextView result;
    private Button start;
    private volatile Thread running;

    private Spinner choices(LinearLayout panel, String... labels) {
        Spinner s = new Spinner(this);
        s.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, labels));
        panel.addView(s);
        return s;
    }

    private void show(String text) {
        runOnUiThread(() -> result.setText(text));
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        ScrollView scroll = new ScrollView(this);
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        int pad = (int)(20 * getResources().getDisplayMetrics().density);
        panel.setPadding(pad, 3*pad, pad, 3*pad);
        scroll.addView(panel);
        setContentView(scroll);
        TextView title = new TextView(this);
        title.setText("本地朗读实验 · CPU / NNAPI");
        title.setTextSize(22);
        panel.addView(title);
        Spinner engine = choices(panel, "Kokoro v1.1 INT8", "MeloTTS 中英 · 单音色");
        Spinner threads = choices(panel, "2 线程", "4 线程");
        Spinner backend = choices(panel, "CPU（基线）", "NNAPI（不回退）");
        Spinner scope = choices(panel, "快速检查 · 8 条", "完整语料 · 240 条");
        start = new Button(this);
        start.setText("开始离线合成");
        panel.addView(start);
        result = new TextView(this);
        result.setTextSize(16);
        panel.addView(result);
        show("仅使用固定语料。输出保存在实验包内，同配置重跑覆盖旧结果。");
        start.setOnClickListener(v -> {
            if (running != null) {
                running.interrupt();
                start.setEnabled(false);
                return;
            }
            String model = engine.getSelectedItemPosition() == 0 ? "kokoro" : "melo";
            int n = threads.getSelectedItemPosition() == 0 ? 2 : 4;
            boolean full = scope.getSelectedItemPosition() == 1;
            String provider = backend.getSelectedItemPosition() == 0 ? "cpu" : "nnapi";
            for (View control : new View[]{engine, threads, backend, scope}) control.setEnabled(false);
            start.setEnabled(false);
            show("正在校验模型和词典…");
            worker.execute(() -> {
                running = Thread.currentThread();
                runOnUiThread(() -> {
                    start.setText("当前段结束后停止");
                    start.setEnabled(true);
                });
                try {
                    if (!isDestroyed()) Benchmark.run(getApplicationContext(), model, n, full, provider, this::show);
                } catch (InterruptedException stopped) {
                    show("已停止，未完成整轮实验");
                } catch (Exception | LinkageError failure) {
                    show("未完成 · " + failure.getClass().getSimpleName() + " " + failure.getMessage());
                } finally {
                    runOnUiThread(() -> {
                        running = null;
                        start.setText("开始离线合成");
                        for (View control : new View[]{engine, threads, backend, scope, start}) control.setEnabled(true);
                    });
                }
            });
        });
    }

    @Override protected void onDestroy() {
        Thread t = running;
        if (t != null) t.interrupt();
        super.onDestroy();
    }
}
