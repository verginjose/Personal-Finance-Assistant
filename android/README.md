# Varavu for Android (initial preview)

This Android application launches the existing HTTPS web app at
https://verginjose.cloud/ using Android Browser Helper / Trusted Web Activity.
It intentionally does not embed a privileged WebView or change API origins,
CORS, refresh-cookie handling, or token storage. A compatible browser is
required. Until website ownership verification succeeds, the launch uses a
browser Custom Tab with visible browser controls.

## Build and install

Install Android Studio (SDK platform 36), JDK 17, and Gradle 8.13. Open the
`android/` directory as an Android Studio project, or run:

```sh
cd android
gradle :app:assembleDebug :app:lintDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The first Gradle build needs network access to download dependencies.
The launcher uses application ID `cloud.verginjose.varavu`; confirm ownership
and availability before publishing. The initial vector launcher icon is
provisional. Debug APKs are for device testing, not production distribution.

## Enable verified fullscreen mode

1. Build a locally signed test APK, or configure release signing in Android
   Studio. Keep signing keys and passwords outside Git.
2. Find the certificate SHA-256 fingerprint for the APK actually installed
   on the device (for example, `gradle :app:signingReport` for debug builds).
   For Google Play distribution, use the Play app signing certificate, not
   the upload key.
3. From the repository root run
   `python3 android/generate-assetlinks.py 'SHA256_FINGERPRINT'`.
   Review the output and publish it at
   `https://verginjose.cloud/.well-known/assetlinks.json` with HTTP 200,
   JSON content type, no redirects, and no authentication. Merge with any
   existing valid statements rather than overwriting them.
   The frontend image can serve this file when placed in
   `frontend/.well-known/assetlinks.json` (see Dockerfile).
4. Verify the endpoint and relaunch the app. Do not bypass verification.
   Never publish a shared CI debug certificate for a production domain.

## Device smoke test

- Launch, sign in, reopen, refresh a session, sign out.
- Check dashboard, transactions, groups and navigation/back behavior.
- On the bill scanner, choose a file or tap Take a photo, verify OCR and
  confirm a test receipt. Check gallery/PDF upload remains available.
- Test on a slow or disconnected network. This release requires connectivity;
  there is no offline storage of financial records.
- Confirm browser controls remain visible for unverified origins and
  that the signing-certificate association is correct.

This preview reuses the live web UI, not a native rewrite. Native biometrics,
FCM notifications, offline sync and Play Store release signing are out of scope.
No APK or Play release has been verified on a device yet.
