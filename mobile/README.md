# Varavu Capacitor Android preview

The Android package contains the shared frontend (HTML, JavaScript, CSS and
images) rather than a privileged WebView pointed at a remote site. It uses
Capacitor 8 and a native Camera plugin. Backend services remain shared with the
web application.

## Local build (Android 8+)

Install Node 22+, Android Studio with API 36 and JDK 21. Run:

```sh
cd mobile
npm install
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
The first dependency install generates a lockfile; review and commit it
before production release. A CI workflow builds a debug APK for testing.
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

## Acceptance checks

- Deploy updated frontend; check allowed and disallowed CORS origins.
- Install debug APK; verify register/login, session refresh, process restart,
  logout and protected receipt access. Verify cookies remain HttpOnly and
  the web version still works. Test OCR SSE and file upload.
- Tap Take a photo; confirm Android Camera plugin opens, cancel safely,
  capture receipt, review OCR result and save. Also test PDF/gallery upload
  and profile picture upload. Test camera process recreation separately.
- Test navigation, back button, keyboard, small screen and no-network state.
- Run frontend tests and Android build/lint; review dependency lockfile,
  signing, app icons, privacy and security before release.

This is a functional integration proposal, not a device-validated release.
Biometrics, FCM, SMS import, offline financial data, Android lifecycle
restoration for a killed camera activity and production signing are deferred.
Never enable wildcard CORS or weaken SameSite to work around a failed test.
