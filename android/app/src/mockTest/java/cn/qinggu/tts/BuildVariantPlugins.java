package cn.qinggu.tts;

import cn.qinggu.tts.mocktest.MockTestFaultPlugin;
import com.getcapacitor.BridgeActivity;

/** 仅 mockTest 变体注册受控故障注入与内存诊断直读插件。 */
final class BuildVariantPlugins {
    private BuildVariantPlugins() {}

    static void register(BridgeActivity activity) {
        activity.registerPlugin(MockTestFaultPlugin.class);
    }
}
