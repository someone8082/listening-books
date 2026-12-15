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
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "BookAnnotation")
public class AnnotationPlugin extends Plugin {
    private static final String NAME = "qinggu_book_annotation";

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
        try {
            WorkManager.getInstance(getContext()).enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, request)
                .getResult().get(8, TimeUnit.SECONDS);
            status(call);
        } catch (Exception error) {
            call.reject("无法启动后台解析", error);
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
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
        try {
            WorkManager.getInstance(getContext()).cancelWorkById(java.util.UUID.fromString(call.getString("id")))
                .getResult().get(8, TimeUnit.SECONDS);
            call.resolve();
        } catch (Exception error) {
            call.reject("暂停解析失败", error);
        }
    }

    @PluginMethod
    public void result(PluginCall call) {
        try {
            WorkInfo work = WorkManager.getInstance(getContext())
                .getWorkInfoById(java.util.UUID.fromString(call.getString("id"))).get(5, TimeUnit.SECONDS);
            JSObject result = new JSObject();
            if (work != null) {
                result.put("message", work.getOutputData().getString("message"));
                result.put("completed", work.getOutputData().getBoolean("completed", false));
            }
            call.resolve(result);
        } catch (Exception error) {
            call.reject("读取任务结果失败", error);
        }
    }
}
