#!/bin/bash
# Stages the pinned private OpenCode runtime and offline @opencode/plugin cache
# for bundling into dist/MobileSci.app/Contents/Resources/runtime/opencode.
#
# Usage: scripts/stage-macos-opencode.sh [--version 2.4.3] [--arch arm64|x64] [--out-dir macos-opencode-staging] [--skip-plugin-cache]
set -euo pipefail

VERSION="2.4.3"
REGISTRY="https://registry.npmjs.org"
UNAME_ARCH="$(uname -m)"
if [[ "$UNAME_ARCH" == "arm64" ]]; then
  ARCH="arm64"
else
  ARCH="x64"
fi
OUT_DIR="macos-opencode-staging"
SKIP_PLUGIN_CACHE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --registry) REGISTRY="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --skip-plugin-cache) SKIP_PLUGIN_CACHE=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "$OUT_DIR" == /* ]]; then
  STAGE_ROOT="$OUT_DIR"
else
  STAGE_ROOT="$ROOT/$OUT_DIR"
fi

rm -rf "$STAGE_ROOT"
mkdir -p "$STAGE_ROOT/bin"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

NORM_REG="${REGISTRY%/}"
PKG_URL="$NORM_REG/@opencode%2fcli-darwin-$ARCH/$VERSION"
echo "==> Fetching OpenCode metadata from $PKG_URL"
META_JSON="$TMP/meta.json"
curl -fsSL --max-time 30 "$PKG_URL" -o "$META_JSON"

TARBALL_URL="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(m.dist?.tarball||"")' "$META_JSON")"
INTEGRITY="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(m.dist?.integrity||"")' "$META_JSON")"
if [[ -z "$TARBALL_URL" ]]; then
  echo "stage-macos-opencode.sh: missing tarball URL for @opencode/cli-darwin-$ARCH@$VERSION" >&2
  exit 1
fi

TARBALL="$TMP/opencode.tgz"
echo "==> Downloading $TARBALL_URL"
curl -fsSL --max-time 120 "$TARBALL_URL" -o "$TARBALL"

if [[ "$INTEGRITY" == sha512-* ]]; then
  EXPECTED_B64="${INTEGRITY#sha512-}"
  ACTUAL_B64="$(openssl dgst -sha512 -binary "$TARBALL" | openssl base64 -A)"
  if [[ "$ACTUAL_B64" != "$EXPECTED_B64" ]]; then
    echo "stage-macos-opencode.sh: SHA-512 checksum mismatch" >&2
    exit 1
  fi
fi

mkdir -p "$TMP/extract"
tar -xzf "$TARBALL" -C "$TMP/extract"
SRC_BIN="$TMP/extract/package/bin/opencode"
if [[ ! -f "$SRC_BIN" ]]; then
  echo "stage-macos-opencode.sh: expected binary missing at $SRC_BIN" >&2
  exit 1
fi
chmod +x "$SRC_BIN"
VER_OUT="$("$SRC_BIN" --version)"
echo "==> Verified OpenCode binary version: $VER_OUT"
cp -p "$SRC_BIN" "$STAGE_ROOT/bin/opencode"

cat > "$STAGE_ROOT/package.json" <<EOF
{
  "name": "mobilesci-bundled-opencode",
  "private": true,
  "dependencies": {
    "@opencode/cli": "$VERSION",
    "@opencode-ai/plugin": "$VERSION"
  }
}
EOF

if [[ "$SKIP_PLUGIN_CACHE" != "1" ]] && command -v npm >/dev/null 2>&1; then
  PLUGIN_WORK="$TMP/plugin-work"
  mkdir -p "$PLUGIN_WORK" "$STAGE_ROOT/npm-cache"
  echo "==> Pre-warming @opencode/plugin@$VERSION npm cache"
  npm install --prefix "$PLUGIN_WORK" --cache "$STAGE_ROOT/npm-cache" \
    --registry="$NORM_REG" --ignore-scripts --no-audit --no-fund \
    "@opencode/plugin@$VERSION" >/dev/null
fi

echo "==> Staged bundled OpenCode $VERSION under $STAGE_ROOT"
