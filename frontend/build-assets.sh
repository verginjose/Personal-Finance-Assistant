#!/bin/sh
set -eu
cd "${1:-/usr/share/nginx/html}"
# One content-derived directory versions the complete ES-module graph, including
# relative imports. Hashing the entry point alone would leave stale dependencies.
version=$( (find js css assets -type f -exec sha256sum {} \; ; sha256sum index.html service-worker.js manifest.webmanifest) | LC_ALL=C sort | sha256sum | cut -c1-20)
base="/static/$version"
mkdir -p "static/$version"
cp -R js css assets "static/$version/"
# App-owned images use absolute paths in HTML and JS templates. Uploaded images
# live under /api and are deliberately outside this static cache.
find "static/$version" -type f \( -name '*.js' -o -name '*.css' \) -exec sed -i "s|/assets/|$base/assets/|g" {} +
sed -i -e "s|<head>|<head><meta name=\"varavu-build\" content=\"$version\">|" \
       -e "s|src=\"js/|src=\"$base/js/|g" \
       -e "s|href=\"css/|href=\"$base/css/|g" \
       -e "s|/assets/|$base/assets/|g" index.html
sed -i "s|/assets/|$base/assets/|g" manifest.webmanifest

# Derive the precache from the same versioned files referenced by index.html.
# Keep the worker itself at the root for application-wide scope.
mv service-worker.js service-worker-source.js
{
  printf "const SHELL_VERSION = '%s';\n" "$version"
  printf "const SHELL_FILES = ['/manifest.webmanifest',"
  find "static/$version" -type f | LC_ALL=C sort | while IFS= read -r asset; do
    printf "'/%s'," "$asset"
  done
  printf '];\n'
  cat service-worker-source.js
} > service-worker.js
unlink service-worker-source.js
