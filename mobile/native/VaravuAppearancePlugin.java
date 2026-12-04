package cloud.verginjose.varavu;

import android.graphics.drawable.ColorDrawable;
import android.view.Window;
import androidx.core.content.ContextCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "VaravuAppearance")
public class VaravuAppearancePlugin extends Plugin {
    @PluginMethod
    public void setBackground(PluginCall call) {
        String theme = call.getString("theme", "");
        if (!"light".equals(theme) && !"dark".equals(theme)) {
            call.reject("Theme must be light or dark");
            return;
        }
        getActivity().runOnUiThread(() -> {
            int color = ContextCompat.getColor(getContext(), "dark".equals(theme)
                ? R.color.varavu_chrome_dark : R.color.varavu_chrome_light);
            Window window = getActivity().getWindow();
            window.setBackgroundDrawable(new ColorDrawable(color));
            window.getDecorView().setBackgroundColor(color);
            call.resolve();
        });
    }
}
