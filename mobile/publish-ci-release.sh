#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${VARAVU_KEYSTORE_BASE64:?Configure the existing Android release keystore as an environment secret}"
: "${VARAVU_KEYSTORE_PASSWORD:?Configure the release keystore password as an environment secret}"
: "${VARAVU_SIGNING_CERT_SHA256:?Configure the existing production signing certificate fingerprint}"
: "${VARAVU_VERSION:?}"
: "${VARAVU_VERSION_CODE:?}"
: "${GITHUB_REPOSITORY:?}"
: "${GITHUB_SHA:?}"
: "${RUNNER_TEMP:?}"
[[ "${GITHUB_REF:-}" == refs/heads/master ]] || { echo 'Publishing requires master' >&2; exit 1; }
[[ "$VARAVU_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$VARAVU_VERSION_CODE" =~ ^[0-9]+$ ]] || exit 1

expected="$(printf '%s' "$VARAVU_SIGNING_CERT_SHA256" | tr -d ':' | tr '[:upper:]' '[:lower:]')"
[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo 'Invalid signing certificate fingerprint' >&2; exit 1; }
if [[ -n "${VARAVU_PREVIOUS_CERT:-}" && "${VARAVU_PREVIOUS_CERT,,}" != "$expected" ]]; then
  echo 'Configured signing fingerprint differs from the previous production APK' >&2
  exit 1
fi

build_tools="${ANDROID_HOME:?}/build-tools/36.0.0"
tmp="$(mktemp -d "$RUNNER_TEMP/varavu-signing.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
unsigned="$RUNNER_TEMP/varavu-apks/release/app-release-unsigned.apk"
debug="$RUNNER_TEMP/varavu-apks/debug/app-debug.apk"
[[ -f "$unsigned" && -f "$debug" ]] || { echo 'Missing expected build artifacts' >&2; exit 1; }

release_badging="$("$build_tools/aapt" dump badging "$unsigned")"
debug_badging="$("$build_tools/aapt" dump badging "$debug")"
[[ "$release_badging" == "package: name='cloud.verginjose.varavu' versionCode='$VARAVU_VERSION_CODE' versionName='$VARAVU_VERSION'"* ]] || { echo 'Unexpected release package or version' >&2; exit 1; }
[[ "$debug_badging" == "package: name='cloud.verginjose.varavu.debug' versionCode='$VARAVU_VERSION_CODE' versionName='$VARAVU_VERSION'"* ]] || { echo 'Unexpected debug package or version' >&2; exit 1; }

# Never create a second release with the same version; never overwrite an existing APK.
if gh release view "v$VARAVU_VERSION" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
  echo 'Version already exists; refusing to overwrite a release' >&2
  exit 1
fi

export VARAVU_KEYSTORE="$tmp/varavu.p12"
export VARAVU_KEYSTORE_PASSWORD_FILE="$tmp/keystore.password"
printf '%s' "$VARAVU_KEYSTORE_BASE64" | base64 --decode > "$VARAVU_KEYSTORE"
printf '%s\n' "$VARAVU_KEYSTORE_PASSWORD" > "$VARAVU_KEYSTORE_PASSWORD_FILE"
unset VARAVU_KEYSTORE_BASE64 VARAVU_KEYSTORE_PASSWORD

release_name="Varavu-$VARAVU_VERSION.apk"
debug_name="Varavu-$VARAVU_VERSION-debug.apk"
bash mobile/sign-android-release.sh "$unsigned" "$tmp/$release_name"
actual="$("$build_tools/apksigner" verify --print-certs "$tmp/$release_name" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')"
[[ "${actual,,}" == "$expected" ]] || { echo 'Signed APK certificate mismatch; refusing publication' >&2; exit 1; }
"$build_tools/apksigner" verify "$debug"
install -m 0644 "$debug" "$tmp/$debug_name"
(cd "$tmp" && sha256sum "$release_name" "$debug_name" > SHA256SUMS.txt)
rm -f "$VARAVU_KEYSTORE" "$VARAVU_KEYSTORE_PASSWORD_FILE"
gh release create "v$VARAVU_VERSION" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" \
  --title "Varavu $VARAVU_VERSION" --generate-notes \
  --notes "Android versionCode: $VARAVU_VERSION_CODE. Source commit: $GITHUB_SHA." \
  "$tmp/$release_name" "$tmp/$debug_name" "$tmp/SHA256SUMS.txt"
