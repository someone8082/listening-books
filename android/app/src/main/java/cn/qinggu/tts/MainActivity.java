package cn.qinggu.tts;

import android.os.Bundle;
import cn.qinggu.tts.idlecache.IdleCacheNativePlugin;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(IdleCacheNativePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
