# Varavu for Android

**Web App:** [https://verginjose.cloud](https://verginjose.cloud) · **Downloads:** [GitHub Releases](https://github.com/verginjose/Personal-Finance-Assistant/releases)

Varavu packages the shared frontend in a Capacitor WebView. It uses the native
Camera plugin and an encrypted SQLCipher ledger. The database key is generated
on the device, wrapped with an Android Keystore key, and saved before the
database is created. Android backup, WebView debugging and cleartext traffic
are disabled in the release APK.

## Build and install

Install Node 22+, JDK 21, Android SDK Platform 36 and Build Tools 36.0.0.
Set `JAVA_HOME` and `ANDROID_HOME`, then run from the repository root.

```sh
bash mobile/build-android.sh debug
bash mobile/build-android.sh unsigned
```

The build regenerates the untracked Capacitor project as needed from the
checked-in Java and Gradle sources. CI builds and lints both variants and
verifies the unsigned release's manifest and bundled SQLite version. The
preview has a separate application ID for testing.

To build, verify and copy an installable APK to your Downloads folder, run:

```sh
bash mobile/publish-android.sh          # Varavu-UI-Preview.apk
bash mobile/publish-android.sh release  # Varavu-<version>.apk
```

The preview replaces the previous preview file. Signed releases keep an
existing file for the same version. Bump `versionCode` and `versionName` in
`mobile/native/release.gradle` for a new release. The publisher uses the
existing release key in the signing directory below unless you set
`VARAVU_KEYSTORE` and `VARAVU_KEYSTORE_PASSWORD_FILE`. Set
`VARAVU_DOWNLOADS_DIR` to copy the APK to a different folder.

### Automatic signed GitHub releases

The **Publish signed Android release** workflow runs after relevant frontend or
mobile changes reach master, or when manually dispatched on master. It runs
the frontend tests, Android builds and lint, verifies the APKs, then publishes
the production APK, debug preview and SHA256SUMS.txt. Backend-only and ordinary
test/documentation-only changes do not trigger a release.

Set up the signing credentials once, using the **existing** production signing
identity. Never generate a replacement key for an installed production app.
In GitHub Settings > Environments, create an environment named
`android-release` and restrict its deployment branches to master. Only
the publishing job accesses this environment. Add the following environment
secrets and variable (requires GitHub CLI authentication and environment
administration permissions):

```sh
signing_dir="%{XDG_DATA_HOME:-$HOME/.local/share}/varavu/android-signing"
base64 -w0 "$signing_dir/varavu.p12" | gh secret set VARAVU_KEYSTORE_BASE64 --env android-release
gh secret set VARAVU_KEYSTORE_PASSWORD --env android-release < "$signing_dir/keystore.password"

# Use a previously published production APK, not a debug APK.
# Set the SHA-256 digest printed by this command as the environment variable.
"%{ANDROID_HOME:-$HOME/Android/Sdk}/build-tools/36.0.0/apksigner" verify --print-certs Varavu-PREVIOUS.apk
gh variable set VARAVU_SIGNING_CERT_SHA256 --env android-release --body 'PASTE_EXISTING_CERT_SHA256'
```

The workflow refuses to publish if the key does not match the previous
production signing certificate or the configured fingerprint. Keep the local
key backup; GitHub stores the base64 keystore as an encrypted secret, not as
a repository file. No signing secrets are available to pull request jobs.
Restrict workflow changes and merging to trusted maintainers.

Versioning uses the checked-in version in mobile/native/release.gradle as a
minimum and compares it with the highest published production release tag and
that release's APK versionCode. It increments the patch version and versionCode
as needed, preserves an intentional major/minor bump, and records the actual
version in the APK and GitHub release. It does not create version-bump commits
or trigger recursive builds. A commit already covered by a published release
is skipped. Concurrent releases are serialized; rapid pushes may be coalesced
into a later master build.

To retry after configuring secrets, run:

```sh
gh workflow run android-release.yml --ref master
```

Do not run the manual publisher concurrently with automatic publication.
A failed upload may leave a draft release; inspect it before deleting an
incomplete draft and retrying. Never overwrite a published version.

### Publish both APKs to GitHub manually (fallback)

After the release version merges to `master`, dispatch the existing Android workflow.

```sh
gh workflow run android-preview.yml --ref master
gh run list --workflow android-preview.yml --branch master --event workflow_dispatch
gh run watch RUN_ID --exit-status
bash mobile/publish-github-release.sh RUN_ID release-notes.md
```

Run the publisher from the repository with GitHub CLI access, `jq`, Node, and
Android Build Tools 36.0.0. It downloads the matching CI artifacts, signs the
production APK with the local release key, and publishes the signed APK, the
separate debug preview APK, and their SHA-256 checksums on the same GitHub Release.
The key and password stay on the signing machine.

### Signing key

For a new release signing identity, create a keystore in a private directory
outside Git. Keep a private backup of the keystore and password. Reuse this
keystore for every update to the sideloaded app.

```sh
umask 077
signing_dir="${XDG_DATA_HOME:-$HOME/.local/share}/varavu/android-signing"
mkdir -p "$signing_dir"
openssl rand -hex 32 > "$signing_dir/keystore.password"
keytool -genkeypair -storetype PKCS12 -keystore "$signing_dir/varavu.p12" \
  -alias varavu -storepass:file "$signing_dir/keystore.password" \
  -dname 'CN=Varavu Android Release' -keyalg RSA -keysize 3072 -validity 10000
```

Run the following for each signed release.

```sh
signing_dir="${XDG_DATA_HOME:-$HOME/.local/share}/varavu/android-signing"
export VARAVU_KEYSTORE="$signing_dir/varavu.p12"
export VARAVU_KEYSTORE_PASSWORD_FILE="$signing_dir/keystore.password"
bash mobile/build-android.sh release
adb install -r mobile/artifacts/varavu-release.apk
```

You can also open `varavu-release.apk` from Files on an Android phone. The
original debug APK shares the production application ID but uses a different
signing key. Android requires removing that old preview before installing the
signed release. Wait for any preview transactions to sync first. Local-only
drafts and the old sign-in are removed when you uninstall.

## Offline transactions

Sign in online once and let the ledger download. Android keeps personal
transaction creates, edits, and deletes locally until the server acknowledges
them. Sync retries while Varavu is open and when it returns to the foreground.
Queued writes are sent in order when connectivity returns. The backend response
is authoritative and replaces the local copy after each accepted write. A
server rejection, such as an entry that no longer exists, remains queued for
review. Keep the app installed until local changes sync.

Shared group expenses use the same encrypted queue. An offline create, edit or
delete of a group expense is applied to the cached group feed (marked "Pending
sync") and replayed with an idempotency key when the connection returns. An
expense created offline can still be edited or cancelled before it syncs.
Group balances and settlement suggestions reflect the server copy until the
queue drains; settlements, member changes and group creation still need the
backend.

Android downloads summaries for the built-in dashboard periods, default
analytics, subscriptions, goals, budgets, the inbox, and shared group data in
the background after sign-in. Friends lists accepted members of your shared
groups. Browsing online also saves the results for custom reports and other
pages. Offline screens show the last saved data.

Settlements, member and group administration, first-time sign-in, receipt files
and OCR, statement imports, and generating new advisory reports need the
backend. The WebView origin is `https://mobile.verginjose.cloud`. The [API client](../frontend/js/utils/api.js) sends requests to `https://verginjose.cloud/api/` through the [Worker](../frontend/worker.js). Keep credentialed CORS for that WebView origin in the [edge routes](../edge-router/routes.yaml).

## Release checks

- Verify the APK signature against the expected release signing certificate.
- Verify Android is running the release package with debugging and backups
  disabled and SQLite 3.54.1 or a reviewed newer version.
- Test signing in, immediately force-stopping the app, reopening online, then
  force-stopping and reopening offline. Android login and refresh use a fixed
  native HTTPS exchange; every rotated HttpOnly cookie is flushed to the
  WebView cookie store before success reaches JS. The access token stays in
  memory. Also verify explicit sign-out while offline cannot restore that
  session, and a server-revoked cookie requires sign-in.
- Simulate an outage. Save and edit a transaction, force-close and reopen the
  app, then restore connectivity. Verify the queued change reaches the server
  once. Repeat for deletion and a second-device edit conflict.
- Repeat the outage test for a shared group expense: create, edit and delete
  while offline, confirm the feed shows "Pending sync", then reconnect and
  verify the group feed and balances match the server.
- Verify the local database file has no plaintext SQLite header or readable
  transaction content and still opens after process restart.
- Scroll through each Android tab and the group detail page in portrait. Check
  that the app header and notification button stay below the Android status
  bar. Check the same views in a narrow browser and at desktop width.

Enable Android notifications from the bell menu. Varavu sends a privacy-safe Android
category-specific alert for supported events received over its live connection.
The lock-screen public version omits the event category; previews never include
names, amounts, receipt contents or arbitrary message text. Notifications without
a stable server ID remain in the in-app flow. Tapping opens the app, not a
specific inbox item yet. The inbox also saves
events on the server. Remote delivery after Android closes the app requires a
configured push provider.


The Android outbox supports amount-only edits through the ledger PATCH API.
An edit records the cached entry version and retries the same operation key.
Replay waits for the server snapshot probe to advertise `amountPatchProtocol:
1`. The server checks the version and financial invariants before committing.
Older edit forms still use their existing full update path.

Individual notifications can be marked as read offline after opening the inbox
online. The local badge updates immediately and the device retries the same
notification ID on reconnect. Marking all as read and clearing the inbox
continue to require a connection.

Goal creation, goal contributions, and budget creation work offline on Android.
Pending changes appear in Goals, and a contribution creates its linked ledger
entry after the server confirms it. A contribution to a local goal waits for
the goal to sync first.
