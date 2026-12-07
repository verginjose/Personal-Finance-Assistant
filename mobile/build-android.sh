#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

build_type="${1:-debug}"
case "$build_type" in
  debug) tasks=(:app:assembleDebug :app:lintDebug) ;;
  unsigned) tasks=(:app:assembleRelease :app:lintRelease) ;;
  release)
    tasks=(:app:assembleRelease :app:lintRelease)
    : "${VARAVU_KEYSTORE:?Set VARAVU_KEYSTORE to the release keystore path}"
    : "${VARAVU_KEYSTORE_PASSWORD_FILE:?Set VARAVU_KEYSTORE_PASSWORD_FILE to the protected password file}"
    [[ "$VARAVU_KEYSTORE" == /* && "$VARAVU_KEYSTORE_PASSWORD_FILE" == /* ]]
    [[ -r "$VARAVU_KEYSTORE" && -r "$VARAVU_KEYSTORE_PASSWORD_FILE" ]]
    ;;
  *) printf 'Usage: %s {debug|unsigned|release}\n' "$0" >&2; exit 2 ;;
esac

sdkman_jdk="${SDKMAN_CANDIDATES_DIR:-$HOME/.sdkman/candidates}/java/21-tem"
if [[ -z "${JAVA_HOME:-}" && -x "$sdkman_jdk/bin/javac" ]]; then
  export JAVA_HOME="$sdkman_jdk"
fi
if [[ -n "${JAVA_HOME:-}" ]]; then
  export PATH="$JAVA_HOME/bin:$PATH"
fi

android_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
: "${android_sdk:?Set ANDROID_HOME to the Android SDK directory}"
build_tools="$android_sdk/build-tools/36.0.0"
test -x "$build_tools/aapt" || { echo 'Install Android SDK Build Tools 36.0.0.' >&2; exit 1; }

npm ci --no-audit --no-fund
if [[ ! -d android ]]; then
  npm run android:init
else
  npm run android:sync
fi
(cd android && bash gradlew --no-daemon "${tasks[@]}")

if [[ "$build_type" == debug ]]; then
  "$build_tools/apksigner" verify android/app/build/outputs/apk/debug/app-debug.apk
  exit
fi

unsigned_apk=android/app/build/outputs/apk/release/app-release-unsigned.apk
if [[ "$build_type" == unsigned ]]; then
  node verify-android-apk.mjs "$unsigned_apk" "$build_tools"
  exit
fi

mkdir -p artifacts
bash sign-android-release.sh "$unsigned_apk" artifacts/varavu-release.apk
