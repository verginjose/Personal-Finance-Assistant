package cloud.verginjose.varavu;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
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
    private static final String EXTRA_ID = "varavuNotificationId";
    private static final String EXTRA_CATEGORY = "varavuNotificationCategory";
    private static final String EXTRA_GROUP_ID = "varavuGroupId";
    private static final String EXTRA_EXPENSE_ID = "varavuExpenseId";
    private static final String EXTRA_ROUTE = "varavuTargetRoute";

    private JSObject pendingTap;

    @PluginMethod
    public void request(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33
            && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "permissionResult");
        } else {
            permissionResult(call);
        }
    }

    @PluginMethod
    public void getPermissionStatus(PluginCall call) {
        NotificationManager manager = getContext().getSystemService(NotificationManager.class);
        call.resolve(new JSObject()
            .put("granted", notificationsEnabled())
            .put("systemEnabled", manager.areNotificationsEnabled()));
    }

    @PermissionCallback
    private void permissionResult(PluginCall call) {
        call.resolve(new JSObject().put("granted", notificationsEnabled()));
    }

    @PluginMethod
    public void getPendingTap(PluginCall call) {
        JSObject tap = pendingTap;
        pendingTap = null;
        call.resolve(tap != null ? tap : new JSObject());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        handleIntent(intent);
    }

    public void handleIntent(Intent intent) {
        if (intent == null) return;
        String id = intent.getStringExtra(EXTRA_ID);
        if (id == null || !id.matches("[1-9][0-9]{0,18}")) return;

        JSObject tap = new JSObject().put("id", id);
        putIfSafe(tap, "category", intent.getStringExtra(EXTRA_CATEGORY), "[a-z-]{1,32}");
        putIfSafe(tap, "groupId", intent.getStringExtra(EXTRA_GROUP_ID), "[1-9][0-9]{0,18}");
        putIfSafe(tap, "expenseId", intent.getStringExtra(EXTRA_EXPENSE_ID), "[1-9][0-9]{0,18}");
        putIfSafe(tap, "targetRoute", intent.getStringExtra(EXTRA_ROUTE), "[a-z-]{1,32}");

        intent.removeExtra(EXTRA_ID);
        intent.removeExtra(EXTRA_CATEGORY);
        intent.removeExtra(EXTRA_GROUP_ID);
        intent.removeExtra(EXTRA_EXPENSE_ID);
        intent.removeExtra(EXTRA_ROUTE);

        pendingTap = tap;
        notifyListeners("notificationTap", tap, true);
    }

    private static void putIfSafe(JSObject target, String key, String value, String pattern) {
        if (value != null && value.matches(pattern)) {
            target.put(key, value);
        }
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

        String id = call.getString("id", "");
        if (id == null || !id.matches("[1-9][0-9]{0,18}")) {
            call.reject("Invalid notification ID");
            return;
        }
        String category = call.getString("category", "activity");
        String groupId = call.getString("groupId", "");
        String expenseId = call.getString("expenseId", "");
        String targetRoute = call.getString("targetRoute", "activity");

        Intent open = new Intent(context, MainActivity.class)
            .setData(Uri.parse("varavu://notification/" + id))
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(EXTRA_ID, id)
            .putExtra(EXTRA_CATEGORY, category != null ? category : "activity");
        if (groupId != null && groupId.matches("[1-9][0-9]{0,18}")) {
            open.putExtra(EXTRA_GROUP_ID, groupId);
        }
        if (expenseId != null && expenseId.matches("[1-9][0-9]{0,18}")) {
            open.putExtra(EXTRA_EXPENSE_ID, expenseId);
        }
        if (targetRoute != null && targetRoute.matches("[a-z-]{1,32}")) {
            open.putExtra(EXTRA_ROUTE, targetRoute);
        }

        int requestCode = (int) (Long.parseLong(id) % Integer.MAX_VALUE);
        PendingIntent target = PendingIntent.getActivity(
            context,
            requestCode,
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String title = "Varavu activity";
        String body = "Open Varavu to review your inbox.";
        switch (category == null ? "activity" : category) {
            case "expense-added":
                title = "Expense added";
                body = "A new shared expense was added in Varavu.";
                break;
            case "expense-updated":
            case "expense":
                title = "Expense updated";
                body = "Review recent expense changes in Varavu.";
                break;
            case "expense-deleted":
                title = "Expense deleted";
                body = "A shared expense was deleted in Varavu.";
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
        String customBody = sanitizeBody(call.getString("body", ""));
        if (!customBody.isEmpty()) {
            body = customBody;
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
            .setStyle(new NotificationCompat.BigTextStyle()
                .setBigContentTitle(title)
                .bigText(body))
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
        pendingTap = null;
        call.resolve();
    }

    private static String sanitizeBody(String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), 240));
        boolean prevSpace = true;
        int codePoints = 0;
        for (int i = 0; i < raw.length(); ) {
            int cp = raw.codePointAt(i);
            i += Character.charCount(cp);
            if (cp < 0x20 || cp == 0x7f || Character.isWhitespace(cp)) {
                if (!prevSpace) {
                    if (codePoints >= 239) {
                        break;
                    }
                    sb.append(' ');
                    codePoints++;
                    prevSpace = true;
                }
                continue;
            }
            if (codePoints >= 239) {
                while (sb.length() > 0 && sb.charAt(sb.length() - 1) == ' ') {
                    sb.setLength(sb.length() - 1);
                }
                sb.append('\u2026');
                return sb.toString();
            }
            sb.appendCodePoint(cp);
            codePoints++;
            prevSpace = false;
        }
        while (sb.length() > 0 && sb.charAt(sb.length() - 1) == ' ') {
            sb.setLength(sb.length() - 1);
        }
        return sb.toString();
    }

    private boolean notificationsEnabled() {
        NotificationManager manager = getContext().getSystemService(NotificationManager.class);
        return manager.areNotificationsEnabled()
            && (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED);
    }
}
