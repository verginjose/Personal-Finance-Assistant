#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

variant="${1:-debug}"
if [[ $# -gt 1 || ( "$variant" != debug && "$variant" != release ) ]]; then
  printf 'Usage: %s [debug|release]\n' "$0" >&2
  exit 2
fi

export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
build_tools="$ANDROID_HOME/build-tools/36.0.0"
if [[ ! -x "$build_tools/apksigner" || ! -x "$build_tools/aapt" ]]; then
  printf 'Set ANDROID_HOME to an Android SDK with Build Tools 36.0.0.\n' >&2
  exit 1
fi

downloads="${VARAVU_DOWNLOADS_DIR:-}"
if [[ -z "$downloads" ]] && command -v xdg-user-dir >/dev/null; then
  downloads="$(xdg-user-dir DOWNLOAD)"
fi
downloads="${downloads:-$HOME/Downloads}"
mkdir -p "$downloads"

if [[ "$variant" == release ]]; then
  signing_dir="${XDG_DATA_HOME:-$HOME/.local/share}/varavu/android-signing"
  export VARAVU_KEYSTORE="${VARAVU_KEYSTORE:-$signing_dir/varavu.p12}"
  export VARAVU_KEYSTORE_PASSWORD_FILE="${VARAVU_KEYSTORE_PASSWORD_FILE:-$signing_dir/keystore.password}"
  apk=artifacts/varavu-release.apk
else
  apk=android/app/build/outputs/apk/debug/app-debug.apk
fi

bash build-android.sh "$variant"
"$build_tools/apksigner" verify "$apk"
package_line="$("$build_tools/aapt" dump badging "$apk" | sed -n '/^package: /p')"

if [[ "$variant" == release ]]; then
  version="$(sed -n "s/.* versionName='\\([A-Za-z0-9._-][A-Za-z0-9._-]*\\)'.*/\\1/p" <<< "$package_line")"
  if [[ "$package_line" != "package: name='cloud.verginjose.varavu' "* || -z "$version" ]]; then
    printf 'Expected a Varavu release APK with a valid version name.\n' >&2
    exit 1
  fi
  destination="$downloads/Varavu-$version.apk"
else
  if [[ "$package_line" != "package: name='cloud.verginjose.varavu.debug' "* ]]; then
    printf 'Expected a Varavu preview APK.\n' >&2
    exit 1
  fi
  destination="$downloads/Varavu-UI-Preview.apk"
fi

if [[ -d "$destination" || -L "$destination" ]]; then
  printf 'The APK destination is a directory or symlink: %s\n' "$destination" >&2
  exit 1
fi

staged="$(mktemp "$downloads/.varavu-apk.XXXXXX")"
trap 'if [[ -e "$staged" ]]; then unlink "$staged"; fi' EXIT
install -m 0644 "$apk" "$staged"
if [[ "$variant" == release ]]; then
  # A release version identifies a particular APK. Keep an existing copy.
  if ! ln -T "$staged" "$destination" 2>/dev/null && ! cmp -s "$staged" "$destination"; then
    printf 'Could not publish %s. If it already exists, bump the release version in mobile/native/release.gradle.\n' "$destination" >&2
    exit 1
  fi
else
  mv -fT "$staged" "$destination"
fi
printf 'Published %s\n' "$destination"
