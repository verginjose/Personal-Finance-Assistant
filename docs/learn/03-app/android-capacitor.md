[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Web startup](web-startup.md) / [Next · Rust, Axum & Tokio](rust-axum-tokio.md)

# How does the Android app wrap the web frontend?

Varavu's Android app packages the exact same `frontend/` HTML, CSS, and JavaScript inside a local Capacitor WebView (`https://mobile.verginjose.cloud`), bundles third-party scripts locally after verifying their integrity hashes, disables cleartext traffic and backups, and exposes three focused Java plugins for encrypted SQLCipher storage, privacy-safe notifications, and native window theming.

This architecture lets Android share almost 100% of UI views, validation, and sync logic with the web app while gaining durable encrypted SQLite storage and OS-level notifications. Unlike a web tab, Android talks cross-origin to `https://verginjose.cloud/api/...` and keeps the offline ledger enabled automatically after first sign-in.

```mermaid
flowchart TB
  subgraph Build["Build pipeline (Node + Gradle)"]
    FE["frontend/ source"] --> BW["mobile/build-web.mjs (SRI vendor bundle + CSP)"]
    BW --> WWW["mobile/www/"]
    Java["mobile/native/*.java"] --> Prep["mobile/prepare-android.mjs (manifest + theme + Gradle)"]
  end
  subgraph APK["Android app (cloud.verginjose.varavu)"]
    MA["MainActivity (BridgeActivity + EdgeToEdge)"] --> WV["Capacitor WebView (https://mobile.verginjose.cloud)"]
    WV -->|"Capacitor.Plugins.VaravuLedger"| VL["VaravuLedgerPlugin (SQLCipher + AndroidKeyStore)"]
    WV -->|"Capacitor.Plugins.VaravuNotifications"| VN["VaravuNotificationsPlugin (visibility-private alerts)"]
    WV -->|"Capacitor.Plugins.VaravuAppearance"| VA["VaravuAppearancePlugin (window background)"]
  end
  WV -->|"CORS + HttpOnly cookie (credentials: include)"| API["https://verginjose.cloud/api/*"]
```

The diagram shows both build-time asset preparation and runtime execution inside the Android APK. All executable JavaScript is bundled into `mobile/www/`, while native plugins handle only capabilities the WebView cannot safely provide on its own.

## 1. Packaging shared web assets safely

Running a WebView with a native JavaScript bridge raises the stakes for third-party scripts: any remote script loaded from a CDN would gain access to Capacitor plugins. [mobile/build-web.mjs](../../../mobile/build-web.mjs) closes that gap during every build:

1. Runs `frontend/generate-theme.mjs --check` to ensure theme tokens and generated files are in sync.
2. Copies `index.html`, `js/`, `css/`, and `assets/` from `frontend/` into `mobile/www/` and strips `<link rel="manifest">`.
3. Finds every `<script src="https://..." integrity="sha384-...">` tag in `index.html`, downloads the script with `redirect: 'error'`, verifies its SHA-384 Subresource Integrity (SRI) digest, saves it to `mobile/www/vendor/<sha256>.js`, and rewrites the `<script>` tag to `/vendor/...`. If any remote `<script>` remains, the build fails.
4. Injects a strict `<meta http-equiv="Content-Security-Policy">` allowing `script-src 'self'` and `connect-src 'self' https://verginjose.cloud`.

## 2. Native Android hardening and configuration

[mobile/capacitor.config.json](../../../mobile/capacitor.config.json) and [mobile/prepare-android.mjs](../../../mobile/prepare-android.mjs) configure the WebView and native project:

- **Synthetic HTTPS origin**: `server.hostname` is `mobile.verginjose.cloud` with `androidScheme: "https"` and `cleartext: false`. `allowMixedContent` and `webContentsDebuggingEnabled` are both `false`, and `CapacitorHttp` / `CapacitorCookies` are disabled so standard WebView `fetch` and `HttpOnly` cookie storage handle API sessions.
- **Manifest hardening**: `prepare-android.mjs` forces `android:allowBackup="false"` and `android:usesCleartextTraffic="false"` in `AndroidManifest.xml`, adds `POST_NOTIFICATIONS`, copies the four Java sources from `mobile/native/`, generates light/dark `varavu_appearance.xml` colors from `frontend/theme-tokens.json`, applies `mobile/native/release.gradle`, and pins the Gradle wrapper `distributionSha256Sum`.
- **Cross-origin API boundary**: Because the WebView origin is `https://mobile.verginjose.cloud` while the API lives at `https://verginjose.cloud`, [api.js](../../../frontend/js/utils/api.js) detects Android via `window.Capacitor?.isNativePlatform?.() === true && window.Capacitor?.getPlatform?.() === 'android'`, sets `apiOrigin()` to `https://verginjose.cloud`, and uses `credentials: 'include'`. On the server side, [frontend/nginx.conf](../../../frontend/nginx.conf) explicitly allows CORS with credentials **only** for `https://mobile.verginjose.cloud`, including custom headers `X-Idempotency-Key`, `X-Entry-Version`, and `X-Expense-Revision`.

## 3. Native Java activity and plugins

[MainActivity.java](../../../mobile/native/MainActivity.java) extends Capacitor's `BridgeActivity`, enables `EdgeToEdge`, registers the three custom plugins before `super.onCreate`, forwards notification intents (`onCreate` and `onNewIntent`) to `VaravuNotificationsPlugin`, and routes Android's back gesture through a cancelable `varavu-back` window event so open modals and bottom sheets close before exiting the app.

| Plugin | File | Responsibility and security guardrails |
|---|---|---|
| `VaravuLedger` | [VaravuLedgerPlugin.java](../../../mobile/native/VaravuLedgerPlugin.java) | Opens encrypted SQLCipher database `varavu-ledger.db`. Generates a random 32-byte passphrase on first boot, wraps it with a 256-bit AES-GCM key in `AndroidKeyStore` (`varavu-ledger-v1`), stores the sealed key atomically in `getNoBackupFilesDir()`, verifies `PRAGMA cipher_status = 1`, and zeroes the passphrase byte array in `finally`. `query()` allows only single `SELECT` statements without `;`; `write()` runs inside an explicit SQLite transaction and allows only `CREATE TABLE/INDEX IF NOT EXISTS`, `INSERT`, `UPDATE`, and `DELETE` without `;`. |
| `VaravuNotifications` | [VaravuNotificationsPlugin.java](../../../mobile/native/VaravuNotificationsPlugin.java) | Requests Android 13+ `POST_NOTIFICATIONS` permission, posts notifications to channel `varavu-activity`, sets `VISIBILITY_PRIVATE` with a generic lock-screen `publicVersion` ("Open the app to review activity."), validates numeric IDs and route patterns, sanitizes body text (max 240 code points, strips control characters), and delivers tap payloads back to `app.js` via `notificationTap` / `getPendingTap()`. |
| `VaravuAppearance` | [VaravuAppearancePlugin.java](../../../mobile/native/VaravuAppearancePlugin.java) | Updates the Android `Window` and `DecorView` background color on the UI thread when the user toggles light or dark theme, preventing white or dark flashes behind system bars. |

## 4. Startup difference from the browser

In [app.js](../../../frontend/js/app.js), `DOMContentLoaded` handles Android slightly differently from a desktop browser:

- On Android, `renderShell()` runs immediately and `ensureSession()` runs concurrently, because Android's encrypted SQLCipher ledger (`offlineLedger` in [api.js](../../../frontend/js/utils/api.js)) is already unlocked by Android Keystore—the user can view their local ledger and queue edits immediately even if the phone starts in airplane mode.
- On the web, `DOMContentLoaded` awaits both `ensureSession()` and `refreshWebVaultStatus()` first so an offline tab with an encrypted browser vault can show its passphrase unlock form cleanly.

For build commands, keystore setup, and APK verification checks, see [mobile/README.md](../../../mobile/README.md).
