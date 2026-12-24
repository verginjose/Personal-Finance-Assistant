[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Secrets and rotation](secrets-and-rotation.md) / [Next · Start, stop and recovery](start-stop-and-recovery.md)

# How are Varavu's Android APKs versioned, verified, signed, and published to GitHub Releases?

Varavu packages the shared web frontend inside a Capacitor Android WebView with a native Camera plugin and an encrypted SQLCipher offline ledger ([mobile/README.md](../../../mobile/README.md)). Whenever frontend or mobile changes land on `master`, [.github/workflows/android-release.yml](../../../.github/workflows/android-release.yml) automatically calculates the next monotonic version, validates and builds both the unsigned production Android Package (APK) and debug preview APK, then signs and publishes them to GitHub Releases inside the protected `android-release` environment.

Pull requests run [.github/workflows/android-preview.yml](../../../.github/workflows/android-preview.yml) instead, which has zero access to signing secrets and only uploads debug and unsigned release build artifacts for review.

```mermaid
flowchart LR
  Push["Push to master\n(frontend/** or mobile/**)"] --> Resolve["resolve-ci-release.sh\nInspect highest GitHub Release APK\n+ release-version.mjs"]
  Resolve -->|"Commit already covered"| Skip["publish=false (exit 0)"]
  Resolve -->|"New commits"| Build["build-android.sh unsigned\n+ assembleDebug + lintDebug\n+ verify-android-apk.mjs"]
  Build --> Art["Upload varavu-release-apks\n(7-day retention)"]
  Art --> Env["publish job\n(environment: android-release\nrestricted to master)"]
  Env --> Sign["publish-ci-release.sh\nVerify cert SHA-256 matches\nVARAVU_SIGNING_CERT_SHA256 &\nprevious release APK"]
  Sign --> Rel["gh release create vX.Y.Z\nVaravu-X.Y.Z.apk +\nVaravu-X.Y.Z-debug.apk +\nSHA256SUMS.txt"]
```

The diagram traces [android-release.yml](../../../.github/workflows/android-release.yml), [resolve-ci-release.sh](../../../mobile/resolve-ci-release.sh), [release-version.mjs](../../../mobile/release-version.mjs), [build-android.sh](../../../mobile/build-android.sh), and [publish-ci-release.sh](../../../mobile/publish-ci-release.sh). Whether the `android-release` GitHub Environment secrets and certificate fingerprint are currently populated can only be verified in GitHub Settings.

## Automatic monotonic versioning (`resolve-ci-release.sh` + `release-version.mjs`)

To avoid version-bump commits and recursive CI loops, release versioning derives from both Git and the highest existing production GitHub Release:

1. [resolve-ci-release.sh](../../../mobile/resolve-ci-release.sh) paginates `repos/<repo>/releases`, filters out drafts and prereleases, and selects the highest semantic tag `vX.Y.Z` that actually contains `Varavu-X.Y.Z.apk`.
2. It verifies Git ancestry:
   - If `GITHUB_SHA` is already an ancestor of the latest release tag (`git merge-base --is-ancestor`), it sets `publish=false` and skips duplicate publication.
   - If the previous release tag is **not** an ancestor of `GITHUB_SHA`, it fails loudly instead of publishing out-of-order history.
3. It downloads the previous `Varavu-X.Y.Z.apk` and inspects it with Android Build Tools `36.0.0`:
   - `aapt dump badging` confirms package `cloud.verginjose.varavu`, extracts the real `previous_code` (`versionCode`), and confirms `versionName` matches the tag.
   - `apksigner verify --print-certs` extracts `previous_cert` (the 64-hex SHA-256 fingerprint of Signer #1).
4. [release-version.mjs](../../../mobile/release-version.mjs) compares `mobile/native/release.gradle` against `(previousName, previousCode)`:
   - If the checked-in `versionName` is intentionally ahead (e.g., a minor or major bump), it keeps that `versionName`; otherwise it increments the patch number (`previous[2] + 1`).
   - `versionCode` becomes `max(baseCode, previousCode + 1)`, bounded to `1..2100000000`.
   - It patches `mobile/native/release.gradle` in the ephemeral CI workspace only—never committing back to Git.

## Build verification and signing guardrails

- **Build inputs:** Requires Node 22+, JDK 21, Android SDK Platform 36 (`android-36`), and Build Tools `36.0.0`. [build-android.sh](../../../mobile/build-android.sh) regenerates the untracked Capacitor `mobile/android/` directory from the checked-in native sources, runs `:app:assembleRelease :app:lintRelease`, and runs `node verify-android-apk.mjs` to check the release manifest (backup disabled, WebView debugging disabled, cleartext traffic disabled) and bundled SQLite version.
- **Two distinct package IDs:** Production uses `cloud.verginjose.varavu`; the debug preview uses `cloud.verginjose.varavu.debug` so both can be installed side by side on a phone.
- **Three-way certificate check in [publish-ci-release.sh](../../../mobile/publish-ci-release.sh):**
  1. Normalizes `vars.VARAVU_SIGNING_CERT_SHA256` and refuses to proceed if it differs from `VARAVU_PREVIOUS_CERT` read off the last published APK.
  2. Refuses to overwrite if `gh release view "v$VARAVU_VERSION"` already exists.
  3. Decodes `secrets.VARAVU_KEYSTORE_BASE64` into a `umask 077` temp directory, signs the unsigned APK with `sign-android-release.sh`, verifies the signed APK's actual Signer #1 SHA-256 matches `expected`, removes the temporary keystore/password files before calling `gh release create`, and publishes `Varavu-<version>.apk`, `Varavu-<version>-debug.apk`, and `SHA256SUMS.txt`.

## Automated CI vs. local / manual fallback builds

| Mode | Command / Workflow | Where the signing key lives |
|---|---|---|
| Automatic CI release | [.github/workflows/android-release.yml](../../../.github/workflows/android-release.yml) on `master` (serialized by `concurrency.group: varavu-signed-release`) | GitHub Environment `android-release` (`VARAVU_KEYSTORE_BASE64`, `VARAVU_KEYSTORE_PASSWORD`, `VARAVU_SIGNING_CERT_SHA256`), restricted to `master` |
| Local build & sideload | `bash mobile/build-android.sh {debug\|unsigned\|release}` or `bash mobile/publish-android.sh [release]` | Local private directory `${XDG_DATA_HOME:-$HOME/.local/share}/varavu/android-signing/` (`varavu.p12` + `keystore.password`, `umask 077`, outside Git) |
| Manual GitHub Release fallback | Dispatch `android-preview.yml` on `master`, then run `bash mobile/publish-github-release.sh RUN_ID release-notes.md` | Stays on the local signing machine; never uploaded to GitHub |

Never generate a replacement keystore for an already-installed production app—Android rejects updates signed with a different certificate unless the user uninstalls the app (which wipes unsynced offline drafts and the device-wrapped SQLCipher key).

## Worked example: releasing a frontend bug fix on `master`

Suppose the highest published release is `v1.4.2` (`versionCode: 10402`), `mobile/native/release.gradle` still lists `1.4.0` (`versionCode: 10400`), and you merge a fix under `frontend/js/` to `master`:

1. `android-release.yml` starts (skipping if only `frontend/tests/**` or `README.md` changed).
2. `resolve-ci-release.sh` downloads `Varavu-1.4.2.apk`, reads `versionCode=10402` and Signer #1's SHA-256, and invokes `release-version.mjs`, which computes `version=1.4.3` and `versionCode=10403`.
3. `build` runs `scripts/check-offline-capabilities.py`, `node --test mobile/release-version.test.mjs`, `frontend` `npm test`, builds and lints both APKs, and uploads `varavu-release-apks`.
4. `publish` verifies package IDs, signs `Varavu-1.4.3.apk`, confirms the signing fingerprint matches both `VARAVU_SIGNING_CERT_SHA256` and `v1.4.2`, and creates GitHub Release `v1.4.3` with checksums.

## Realistic failure case: mismatched signing key or leftover draft release

- **Wrong keystore uploaded to `android-release`:** `publish-ci-release.sh` compares the newly signed APK's `apksigner verify --print-certs` digest against both `VARAVU_SIGNING_CERT_SHA256` and the previous published APK's certificate. On mismatch, it exits non-zero before `gh release create`, preventing an uninstall-breaking release from shipping.
- **Interrupted upload leaves a draft release:** If network or GitHub API errors interrupt `gh release create`, inspect existing drafts in GitHub Releases before retrying `gh workflow run android-release.yml --ref master`, and never run the manual `publish-github-release.sh` concurrently with automatic publication.

## Safe read-only verification

Run the offline-capability check and version-calculator unit tests locally (no Android SDK required):

```bash
python3 scripts/check-offline-capabilities.py
node --test mobile/release-version.test.mjs
bash -n mobile/build-android.sh mobile/resolve-ci-release.sh mobile/publish-ci-release.sh
```

To inspect the latest published release on GitHub without modifying anything:

```bash
gh release list --limit 5
```
