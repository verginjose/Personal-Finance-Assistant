#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || ! "$1" =~ ^[0-9]+$ || ! -r "$2" ]]; then
  printf 'Usage: %s ANDROID_WORKFLOW_RUN_ID RELEASE_NOTES_FILE\n' "$0" >&2
  exit 2
fi

run_id=$1
release_notes=$2
script_dir="$(cd "$(dirname "$0")" && pwd)"
repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
run="$(gh api "repos/$repo/actions/runs/$run_id")"
head="$(jq -er --arg repo "$repo" '
  select(.path == ".github/workflows/android-preview.yml" and
         .head_repository.full_name == $repo and
         .event == "workflow_dispatch" and .head_branch == "master" and
         .status == "completed" and .conclusion == "success") | .head_sha
' <<< "$run")" || {
  printf 'Expected a successful Android build manually dispatched on master.\n' >&2
  exit 1
}

temporary="$(mktemp -d)"
trap 'rm -rf "$temporary"' EXIT
gh run download "$run_id" --repo "$repo" --dir "$temporary" \
  -n varavu-android-debug -n varavu-android-unsigned

build_tools="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}/build-tools/36.0.0"
unsigned="$temporary/varavu-android-unsigned/app-release-unsigned.apk"
debug="$temporary/varavu-android-debug/app-debug.apk"
release_badging="$("$build_tools/aapt" dump badging "$unsigned")"
debug_badging="$("$build_tools/aapt" dump badging "$debug")"
package_pattern="^package: name='cloud\.verginjose\.varavu' versionCode='([0-9]+)' versionName='([0-9]+\.[0-9]+\.[0-9]+)'"
if [[ ! "$release_badging" =~ $package_pattern ]]; then
  printf 'Expected the Varavu release package and a numeric release version.\n' >&2
  exit 1
fi

version_code=${BASH_REMATCH[1]}
version=${BASH_REMATCH[2]}
if [[ "$debug_badging" != "package: name='cloud.verginjose.varavu.debug' versionCode='$version_code' versionName='$version'"* ]]; then
  printf 'The debug package must have the same version and the preview application ID.\n' >&2
  exit 1
fi

"$build_tools/apksigner" verify "$debug"
release_name="Varavu-$version.apk"
debug_name="Varavu-$version-debug.apk"
bash "$script_dir/sign-android-release.sh" "$unsigned" "$temporary/$release_name"
install -m 0644 "$debug" "$temporary/$debug_name"
(cd "$temporary" && sha256sum "$release_name" "$debug_name" > SHA256SUMS.txt)

gh release create "v$version" --repo "$repo" --target "$head" --title "Varavu $version" \
  --notes-file "$release_notes" "$temporary/$release_name" "$temporary/$debug_name" "$temporary/SHA256SUMS.txt"
