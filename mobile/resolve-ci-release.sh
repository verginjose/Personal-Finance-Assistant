#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_REPOSITORY:?}"
: "${GITHUB_SHA:?}"
: "${GITHUB_OUTPUT:?}"

build_tools="${ANDROID_HOME:?}/build-tools/36.0.0"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Find the highest published production release, not a draft or debug preview.
# Read its actual APK versionCode so we never rely on stale source version fields.
gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" > "$tmp/releases.json"
previous="$(jq -rs '
  add // [] | map(select(
    (.draft | not) and (.prerelease | not) and
    (.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))
  ) | select(. as $r | any(.assets[]?; .name == ("Varavu-" + ($r.tag_name | ltrimstr("v")) + ".apk"))))
  | sort_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber))
  | last | .tag_name // empty
' "$tmp/releases.json")"

previous_name=''
previous_code=''
previous_cert=''
if [[ -n "$previous" ]]; then
  previous_sha="$(git rev-parse "refs/tags/$previous^{commit}")"
  if git merge-base --is-ancestor "$GITHUB_SHA" "$previous_sha"; then
    echo "This commit is already covered by $previous; no duplicate release."
    echo 'publish=false' >> "$GITHUB_OUTPUT"
    exit 0
  fi
  git merge-base --is-ancestor "$previous_sha" "$GITHUB_SHA" || {
    echo 'The published release tag is not an ancestor of this master commit.' >&2
    exit 1
  }

  previous_name="${previous#v}"
  gh release download "$previous" --repo "$GITHUB_REPOSITORY" \
    --pattern "Varavu-$previous_name.apk" --dir "$tmp"
  apk="$tmp/Varavu-$previous_name.apk"
  badging="$("$build_tools/aapt" dump badging "$apk")"
  package_pattern="^package: name='cloud\\.verginjose\\.varavu' versionCode='([0-9]+)' versionName='([0-9]+\\.[0-9]+\\.[0-9]+)'"
  [[ "$badging" =~ $package_pattern ]] || { echo 'Invalid previous production APK' >&2; exit 1; }
  previous_code="${BASH_REMATCH[1]}"
  [[ "${BASH_REMATCH[2]}" == "$previous_name" ]] || { echo 'Previous tag and APK version differ' >&2; exit 1; }
  previous_cert="$("$build_tools/apksigner" verify --print-certs "$apk" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')"
  [[ "$previous_cert" =~ ^[0-9a-fA-F]{64}$ ]] || { echo 'Cannot verify previous signing certificate' >&2; exit 1; }
fi

result="$(node mobile/release-version.mjs mobile/native/release.gradle "$previous_name" "$previous_code")"
version="$(jq -er .version <<< "$result")"
version_code="$(jq -er .versionCode <<< "$result")"
{
  echo 'publish=true'
  echo "version=$version"
  echo "version_code=$version_code"
  echo "previous_cert=$previous_cert"
} >> "$GITHUB_OUTPUT"
echo "Building Varavu $version (versionCode $version_code) from $GITHUB_SHA"
