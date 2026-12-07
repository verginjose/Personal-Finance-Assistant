package cloud.verginjose.varavu;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        setTheme(R.style.AppTheme_NoActionBar);
        EdgeToEdge.enable(this);
        registerPlugin(VaravuLedgerPlugin.class);
        registerPlugin(VaravuNotificationsPlugin.class);
        registerPlugin(VaravuAppearancePlugin.class);
        registerPlugin(VaravuDocumentsPlugin.class);
        super.onCreate(savedInstanceState);
        // The page scrolls edge to edge, but the WebView indicator would draw over the status bar.
        getBridge().getWebView().setVerticalScrollBarEnabled(false);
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
}
