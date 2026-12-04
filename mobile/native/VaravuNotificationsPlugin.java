package cloud.verginjose.varavu;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(name = "VaravuNotifications", permissions = {
    @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
})
public class VaravuNotificationsPlugin extends Plugin {
    private static final String CHANNEL_ID = "varavu-activity";

    @PluginMethod
    public void request(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33
            && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "permissionResult");
        } else {
            permissionResult(call);
        }
    }

    @PermissionCallback
    private void permissionResult(PluginCall call) {
        call.resolve(new JSObject().put("granted", notificationsEnabled()));
    }

    @PluginMethod
    public void show(PluginCall call) {
        if (!notificationsEnabled()) {
            call.resolve();
            return;
        }
        Context context = getContext();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(
                CHANNEL_ID, "Varavu activity", NotificationManager.IMPORTANCE_DEFAULT));
        }

        Intent open = new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent target = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE);
        String id = call.getString("id", "activity");
        Notification notification = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle("Varavu")
            .setContentText("You have a new update.")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(target)
            .setAutoCancel(true)
            .build();
        try {
            manager.notify(id, 1, notification);
        } catch (SecurityException ignored) {
            // Permission can be revoked between the check and delivery.
        }
        call.resolve();
    }

    private boolean notificationsEnabled() {
        NotificationManager manager = getContext().getSystemService(NotificationManager.class);
        return manager.areNotificationsEnabled()
            && (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED);
    }
}
