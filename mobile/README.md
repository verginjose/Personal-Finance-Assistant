# Varavu Capacitor Android preview

The Android package contains the shared frontend (HTML, JavaScript, CSS and
images) rather than a privileged WebView pointed at a remote site. It uses
Capacitor 8 and a native Camera plugin. Backend services remain shared with the
web application.

## Local build (Android 8+)

Install Node 22+, Android Studio with API 36 and JDK 21. Run:

```sh
cd mobile
npm ci
npm run android:init
node prepare-android.mjs
npx cap sync android
cd android
./gradlew :app:assembleDebug :app:lintDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The Android project is generated from the pinned Capacitor packages and is
ignored in Git for this preview. For subsequent updates run
`npm run android:sync` and `node prepare-android.mjs` from mobile/.
The lockfile pins the Android build dependencies. A CI workflow builds a debug APK for testing.
No production signing keys should be committed.

## Network and authentication

The bundled app's virtual HTTPS origin is `https://mobile.verginjose.cloud`.
This is a local WebView origin, not a new public website; reserve that
subdomain under your control and do not host untrusted content on it.
The API origin is fixed to `https://verginjose.cloud`. Deploy the updated
frontend/nginx.conf before testing the APK. The API explicitly allows only the
mobile origin for credentialed CORS. Web clients continue to use same-origin
requests. The host-only HttpOnly refresh cookie and SameSite=Strict are
unchanged; the two HTTPS origins share a registrable domain. Android WebView
cookie handling must be tested, including refresh after process restart.
No refresh token is copied into localStorage or returned by a new endpoint.
Native HTTP/cookie patches are disabled. The bundled executable CDN scripts
are checked against the existing SRI digests at build time; CSP restricts
script execution to packaged files and connections to the API. External
styles/fonts may still require network access.

## Offline personal transactions

Sign in online once and let the transaction ledger download. Android stores the
downloaded ledger and pending personal transaction creates, edits, and deletes
in its private SQLite database. The UI acknowledges changes after they are
saved on the device. SQLite retains the queue if Android closes the app. Sync
runs while the app is open and retries after reconnecting or returning to the
foreground. Every queued operation has a durable server idempotency key.
Changes made on another device are surfaced for review when they conflict with
a queued edit or delete.

First-time sign-in, receipt upload and OCR, statement imports, group changes,
and server-generated reports require the backend. The desktop browser uses the
existing online API. Deploy the updated frontend proxy and command service
before distributing an offline-enabled APK.

## Acceptance checks

- Deploy updated frontend; check allowed and disallowed CORS origins.
- Install debug APK; verify register/login, session refresh, process restart,
  logout and protected receipt access. Verify cookies remain HttpOnly and
  the web version still works. Test OCR SSE and file upload.
- Tap Take a photo; confirm Android Camera plugin opens, cancel safely,
  capture receipt, review OCR result and save. Also test PDF/gallery upload
  and profile picture upload. Test camera process recreation separately.
- Test navigation, back button, keyboard, and a small screen.
- Download the ledger, simulate a backend outage, add and edit a personal
  transaction, then force-close and reopen the app. Restore the backend and
  verify the transaction appears once on the server. Repeat with a delete and
  with an edit from a second device to verify conflict review.
- Run frontend tests and Android build/lint; review dependency lockfile,
  signing, app icons, privacy and security before release.

This is a functional integration proposal, not a device-validated release.
Biometrics, FCM, SMS import, Android lifecycle
restoration for a killed camera activity and production signing are deferred.
Never enable wildcard CORS or weaken SameSite to work around a failed test.
