#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s UNSIGNED_APK SIGNED_APK\n' "$0" >&2
  exit 2
fi

build_tools="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}/build-tools/36.0.0"
signing_dir="${XDG_DATA_HOME:-$HOME/.local/share}/varavu/android-signing"
keystore="${VARAVU_KEYSTORE:-$signing_dir/varavu.p12}"
password_file="${VARAVU_KEYSTORE_PASSWORD_FILE:-$signing_dir/keystore.password}"
[[ "$keystore" == /* && "$password_file" == /* && -r "$keystore" && -r "$password_file" ]] || {
  printf 'Expected readable absolute paths for the release keystore and password file.\n' >&2
  exit 1
}

script_dir="$(cd "$(dirname "$0")" && pwd)"
unsigned_apk=$1
destination=$2
temporary="$(mktemp -d)"
trap 'rm -rf "$temporary"' EXIT

node "$script_dir/verify-android-apk.mjs" "$unsigned_apk" "$build_tools"
"$build_tools/zipalign" -P 16 -f 4 "$unsigned_apk" "$temporary/aligned.apk"
"$build_tools/apksigner" sign --ks "$keystore" \
  --ks-key-alias "${VARAVU_KEY_ALIAS:-varavu}" \
  --ks-pass "file:$password_file" --out "$temporary/signed.apk" "$temporary/aligned.apk"
"$build_tools/apksigner" verify --verbose --print-certs "$temporary/signed.apk"
"$build_tools/zipalign" -c -P 16 4 "$temporary/signed.apk"
node "$script_dir/verify-android-apk.mjs" "$temporary/signed.apk" "$build_tools"
install -m 0644 "$temporary/signed.apk" "$destination"
