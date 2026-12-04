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
        String id = call.getString("id", "");
        if (id == null || !id.matches("[1-9][0-9]{0,18}")) {
            call.reject("Invalid notification ID");
            return;
        }
        String category = call.getString("category", "activity");
        String title = "Varavu activity";
        String body = "Open Varavu to review your inbox.";
        switch (category == null ? "activity" : category) {
            case "expense":
                title = "Group expense updated";
                body = "Review recent expense activity in Varavu.";
                break;
            case "settlement":
                title = "Settlement recorded";
                body = "Review group payment activity in Varavu.";
                break;
            case "invitation":
                title = "Invitation update";
                body = "Open Varavu to review invitations.";
                break;
            case "receipt-ready":
                title = "Receipt ready";
                body = "Review your scanned receipt in Varavu.";
                break;
            case "receipt-error":
                title = "Receipt processing failed";
                body = "Open Varavu to review or retry.";
                break;
            case "receipt":
                title = "Receipt update";
                body = "Open Varavu to review receipt processing.";
                break;
            case "sync":
                title = "Sync needs attention";
                body = "Review pending changes in Varavu.";
                break;
            default:
                break;
        }
        Notification publicVersion = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle("Varavu")
            .setContentText("Open the app to review activity.")
            .build();
        Notification notification = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setOnlyAlertOnce(true)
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

    @PluginMethod
    public void clear(PluginCall call) {
        NotificationManager manager = getContext().getSystemService(NotificationManager.class);
        manager.cancelAll();
        call.resolve();
    }

    private boolean notificationsEnabled() {
        NotificationManager manager = getContext().getSystemService(NotificationManager.class);
        return manager.areNotificationsEnabled()
            && (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED);
    }
}
