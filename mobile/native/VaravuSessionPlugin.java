package cloud.verginjose.varavu;

import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.net.URL;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.HttpsURLConnection;

/** Native-only session exchange: no refresh credential crosses the JS bridge. */
@CapacitorPlugin(name = "VaravuSession")
public class VaravuSessionPlugin extends Plugin {
    private static final String BASE = "https://verginjose.cloud/api/auth/";
    private static final String COOKIE_URL = BASE + "refresh";
    private static final String CLEAR = "pfa_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/auth; Max-Age=0";

    private static String refreshCookie() {
        String cookies = CookieManager.getInstance().getCookie(COOKIE_URL);
        if (cookies != null) {
            for (String value : cookies.split(";")) {
                String cookie = value.trim();
                if (cookie.startsWith("pfa_refresh=") && cookie.length() > "pfa_refresh=".length()) return cookie;
            }
        }
        return null;
    }

    // The callback confirms the cookie was accepted. Flush blocks until it
    // reaches persistent storage, BEFORE acknowledging login or rotation.
    private static void persistCookie(String value) throws Exception {
        CookieManager manager = CookieManager.getInstance();
        CountDownLatch done = new CountDownLatch(1);
        boolean[] accepted = {false};
        new Handler(Looper.getMainLooper()).post(() -> manager.setCookie(COOKIE_URL, value, ok -> {
            accepted[0] = Boolean.TRUE.equals(ok);
            done.countDown();
        }));
        if (!done.await(5, TimeUnit.SECONDS) || !accepted[0]) throw new Exception("Cookie update failed");
        manager.flush();
    }

    @PluginMethod
    public synchronized void clear(PluginCall call) {
        try {
            persistCookie(CLEAR);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not clear saved session");
        }
    }

    @PluginMethod
    public synchronized void exchange(PluginCall call) {
        String action = call.getString("action", "");
        if (!"login".equals(action) && !"refresh".equals(action) && !"logout".equals(action)) {
            call.reject("Unsupported session operation");
            return;
        }
        HttpsURLConnection connection = null;
        try {
            String cookie = refreshCookie();
            if ("refresh".equals(action) && cookie == null) {
                call.resolve(new JSObject().put("status", 401).put("contentType", "application/json")
                    .put("body", "{\"error\":\"Session expired\"}"));
                return;
            }
            connection = (HttpsURLConnection) new URL(BASE + action).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(10000);
            connection.setUseCaches(false);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            if (cookie != null && !"login".equals(action)) connection.setRequestProperty("Cookie", cookie);
            String token = call.getString("token", "");
            if ("logout".equals(action) && !token.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + token);
            JSObject body = new JSObject();
            if ("login".equals(action)) {
                body.put("email", call.getString("email", ""));
                body.put("password", call.getString("password", ""));
            }
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(payload.length);
            try (java.io.OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            int status = connection.getResponseCode();
            String contentType = connection.getContentType();
            if (status >= 200 && status < 300 && !"logout".equals(action)) {
                String next = null;
                for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                    if ("Set-Cookie".equalsIgnoreCase(header.getKey())) {
                        for (String value : header.getValue()) {
                            if (value.startsWith("pfa_refresh=")) next = value;
                        }
                    }
                }
                if (next == null) throw new Exception("Session cookie missing");
                persistCookie(next);
                if (refreshCookie() == null) throw new Exception("Session cookie not stored");
            }
            String response = "";
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (stream != null) {
                try (InputStream input = stream; ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[4096];
                    int n;
                    while ((n = input.read(buffer)) != -1) {
                        if (bytes.size() + n > 131072) throw new Exception("Session response too large");
                        bytes.write(buffer, 0, n);
                    }
                    response = bytes.toString("UTF-8");
                }
            }
            if ("logout".equals(action)) persistCookie(CLEAR);
            call.resolve(new JSObject().put("status", status).put("contentType", contentType == null ? "" : contentType).put("body", response));
        } catch (Exception e) {
            // Never log or return exception strings that might contain credentials.
            if ("logout".equals(action)) {
                try { persistCookie(CLEAR); } catch (Exception ignored) { }
            }
            call.reject("Could not complete session request. Please try again.");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}
