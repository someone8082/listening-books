package cn.qinggu.tts;

import android.content.Intent;
import android.os.Bundle;
import cn.qinggu.tts.backup.NativeBackupPlugin;
import cn.qinggu.tts.idlecache.IdleCacheNativePlugin;
import cn.qinggu.tts.idlecache.IdleCacheNotifier;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    // 冷启动时 WebView 可能尚未就绪：先缓存通知深链动作，待前端消费
    private static volatile boolean pendingOpenIdleCache = false;
    private static volatile String pendingBookId = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(IdleCacheNativePlugin.class);
        registerPlugin(AnnotationPlugin.class);
        registerPlugin(NativeBackupPlugin.class);
        BuildVariantPlugins.register(this);
        super.onCreate(savedInstanceState);
        captureOpenAction(getIntent());
    }

    @Override
    public void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // 热切回：插件实例已就绪，直接派发实时事件（不用 pending，避免与 consume 重复）
        String action = intent != null ? intent.getStringExtra(IdleCacheNotifier.EXTRA_OPEN_ACTION) : null;
        if (IdleCacheNotifier.ACTION_OPEN_IDLE_CACHE.equals(action)) {
            String bookId = intent.getStringExtra(IdleCacheNotifier.EXTRA_BOOK_ID);
            pendingOpenIdleCache = false;
            pendingBookId = null;
            // 前端监听尚未挂上/插件实例不在 → 返回 false → 回退写 pending，等 App 启动 consume
            if (!IdleCacheNativePlugin.emitOpenIdleCacheAction(bookId)) {
                pendingOpenIdleCache = true;
                pendingBookId = bookId;
            }
        }
    }

    private static void captureOpenAction(Intent intent) {
        if (intent == null) {
            return;
        }
        String action = intent.getStringExtra(IdleCacheNotifier.EXTRA_OPEN_ACTION);
        if (IdleCacheNotifier.ACTION_OPEN_IDLE_CACHE.equals(action)) {
            pendingOpenIdleCache = true;
            pendingBookId = intent.getStringExtra(IdleCacheNotifier.EXTRA_BOOK_ID);
        }
    }

    /** 前端消费一次待打开缓存面板的动作；返回后清空。 */
    public static boolean consumePendingOpenIdleCache() {
        boolean value = pendingOpenIdleCache;
        pendingOpenIdleCache = false;
        return value;
    }

    /** 前端消费一次待打开的书本 id。 */
    public static String consumePendingIdleCacheBookId() {
        String value = pendingBookId;
        pendingBookId = null;
        return value;
    }
}
