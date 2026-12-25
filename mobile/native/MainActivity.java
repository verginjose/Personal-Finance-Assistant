package cloud.verginjose.varavu;

import android.content.Intent;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        setTheme(R.style.AppTheme_NoActionBar);
        EdgeToEdge.enable(this);
        registerPlugin(VaravuLedgerPlugin.class);
        registerPlugin(VaravuSessionPlugin.class);
        registerPlugin(VaravuNotificationsPlugin.class);
        registerPlugin(VaravuAppearancePlugin.class);
        super.onCreate(savedInstanceState);
        getBridge().getWebView().setVerticalScrollBarEnabled(false);
        getBridge().getWebView().setHorizontalScrollBarEnabled(false);
        android.webkit.CookieManager.getInstance().setAcceptCookie(true);
        forwardNotificationIntent(getIntent());
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            private boolean checkingWebView;

            @Override
            public void handleOnBackPressed() {
                if (checkingWebView) return;
                checkingWebView = true;
                getBridge().getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('varavu-back', { cancelable: true }))", handled -> {
                        checkingWebView = false;
                        if ("false".equals(handled)) return;
                        setEnabled(false);
                        try {
                            getOnBackPressedDispatcher().onBackPressed();
                        } finally {
                            setEnabled(true);
                        }
                    });
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        forwardNotificationIntent(intent);
    }

    private void forwardNotificationIntent(Intent intent) {
        if (intent == null || getBridge() == null) return;
        PluginHandle handle = getBridge().getPlugin("VaravuNotifications");
        if (handle != null && handle.getInstance() instanceof VaravuNotificationsPlugin) {
            ((VaravuNotificationsPlugin) handle.getInstance()).handleIntent(intent);
        }
    }
}
