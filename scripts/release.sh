#!/bin/sh
# Builds release/Decky-LS.zip, the file to install with Decky ("Install plugin from ZIP").
# The folder inside stays "LS-Deck" (the plugin's technical name since before the rename to Decky LS in
# 1.7.0): Decky keeps the plugin's settings by this folder, so an update keeps everything.
# Needs everything scripts/build-engine.sh needs, plus Node.js and pnpm.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"

./scripts/build-engine.sh
pnpm install --frozen-lockfile
pnpm run build

out="$here/release"
stage="$(mktemp -d)"
mkdir -p "$stage/LS-Deck/dist" "$out"
cp dist/index.js "$stage/LS-Deck/dist/"
cp -r bin main.py plugin.json package.json LICENSE licenses README.md THIRD_PARTY.md "$stage/LS-Deck/"
rm -f "$out/Decky-LS.zip"
(cd "$stage" && zip -qr "$out/Decky-LS.zip" LS-Deck)
rm -rf "$stage"
echo "release: $out/Decky-LS.zip"
