package cn.qinggu.tts;

import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "BookAnnotation")
public class AnnotationPlugin extends Plugin {
    private static final String NAME = "qinggu_book_annotation";
    private ExecutorService wmExecutor;

    @Override
    public void load() {
        wmExecutor = Executors.newSingleThreadExecutor();
    }

    @Override
    protected void handleOnDestroy() {
        if (wmExecutor != null) {
            wmExecutor.shutdownNow();
            wmExecutor = null;
        }
        super.handleOnDestroy();
    }

    private void runAsync(PluginCall call, Runnable task) {
        ExecutorService exec = wmExecutor;
        if (exec == null || exec.isShutdown()) {
            call.reject("后台解析插件未就绪");
            return;
        }
        exec.execute(task);
    }

    @PluginMethod
    public void start(PluginCall call) {
        String book = call.getString("bookId");
        String digest = call.getString("digest");
        if (book == null || book.isEmpty() || digest == null || !digest.matches("[a-f0-9]{64}")) {
            call.reject("无效的解析任务");
            return;
        }
        Data data = new Data.Builder().putString("bookId", book)
            .putString("digest", digest)
            .putString("chapterId", call.getString("chapterId"))
            .putBoolean("detailed", call.getBoolean("detailed", false)).build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(AnnotationWorker.class)
            .setInputData(data).addTag("book:" + book)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build();
        runAsync(call, () -> {
            try {
                WorkManager.getInstance(getContext()).enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, request)
                    .getResult().get(8, TimeUnit.SECONDS);
                resolveStatus(call);
            } catch (Exception error) {
                call.reject("无法启动后台解析", error);
            }
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        runAsync(call, () -> resolveStatus(call));
    }

    private void resolveStatus(PluginCall call) {
        try {
            WorkManager manager = WorkManager.getInstance(getContext());
            JSObject result = new JSObject();
            for (WorkInfo work : manager.getWorkInfosForUniqueWork(NAME).get(5, TimeUnit.SECONDS)) {
                if (work.getState().isFinished()) continue;
                for (String tag : work.getTags()) {
                    if (tag.startsWith("book:")) result.put("bookId", tag.substring(5));
                }
                result.put("id", work.getId().toString());
                result.put("progress", work.getProgress().getString("progress"));
                result.put("waiting", work.getState() != WorkInfo.State.RUNNING);
                break;
            }
            call.resolve(result);
        } catch (Exception error) {
            call.reject("读取解析进度失败", error);
        }
    }

    @PluginMethod
    public void pause(PluginCall call) {
        final String id = call.getString("id");
        runAsync(call, () -> {
            try {
                WorkManager.getInstance(getContext()).cancelWorkById(java.util.UUID.fromString(id))
                    .getResult().get(8, TimeUnit.SECONDS);
                call.resolve();
            } catch (Exception error) {
                call.reject("暂停解析失败", error);
            }
        });
    }

    @PluginMethod
    public void result(PluginCall call) {
        final String id = call.getString("id");
        runAsync(call, () -> {
            try {
                WorkInfo work = WorkManager.getInstance(getContext())
                    .getWorkInfoById(java.util.UUID.fromString(id)).get(5, TimeUnit.SECONDS);
                JSObject result = new JSObject();
                if (work != null) {
                    result.put("message", work.getOutputData().getString("message"));
                    result.put("completed", work.getOutputData().getBoolean("completed", false));
                }
                call.resolve(result);
            } catch (Exception error) {
                call.reject("读取任务结果失败", error);
            }
        });
    }

    @PluginMethod
    public void getStats(PluginCall call) {
        try {
            call.resolve(JSObject.fromJSONObject(AnnotationTransport.getStatsJson()));
        } catch (Exception error) {
            call.reject("读取后台解析统计失败", error);
        }
    }
}
