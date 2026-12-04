package cloud.verginjose.varavu;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        setTheme(R.style.AppTheme_NoActionBar);
        EdgeToEdge.enable(this);
        registerPlugin(VaravuLedgerPlugin.class);
        registerPlugin(VaravuNotificationsPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
