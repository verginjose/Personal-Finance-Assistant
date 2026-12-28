#!/bin/sh
# Build static Cloudflare Pages output into frontend/dist/.
set -eu
cd "$(dirname "$0")"
rm -rf dist
mkdir -p dist
cp index.html service-worker.js manifest.webmanifest robots.txt _headers dist/
cp -R css js assets dist/
sh ./build-assets.sh ./dist
echo "Built Cloudflare Pages bundle in frontend/dist"
