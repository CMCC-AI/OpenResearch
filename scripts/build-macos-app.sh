#!/bin/bash
# Assemble the downloadable macOS app bundle: MobileSci.app.
#
# Builds a release `orx`, generates AppIcon.icns from the brand mark, and lays
# out dist/MobileSci.app. The bundle's executable IS `orx`; launched from the
# bundle it enters GUI app mode (see src/commands/app.rs). macOS only.
#
# The result is UNSIGNED — Gatekeeper will warn on first open (right-click →
# Open, or `xattr -dr com.apple.quarantine`). Signing + notarization is separate.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/dist/MobileSci.app"
CONTENTS="$APP/Contents"

if [[ "$(uname)" != "Darwin" ]]; then
  echo "build-macos-app.sh: macOS only (uname=$(uname))" >&2
  exit 1
fi

VERSION="$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$ROOT/Cargo.toml" | head -1)"

# ORX_APP_UNIVERSAL=1 builds a universal (arm64 + x86_64) binary for
# distribution; the default single-arch build is faster for local iteration.
if [[ "${ORX_APP_UNIVERSAL:-0}" == "1" ]]; then
  echo "==> Building universal release orx (v$VERSION: arm64 + x86_64)"
  cargo build --release --bin orx --target aarch64-apple-darwin --manifest-path "$ROOT/Cargo.toml"
  cargo build --release --bin orx --target x86_64-apple-darwin --manifest-path "$ROOT/Cargo.toml"
  BIN="$ROOT/target/universal-apple-darwin/release/orx"
  mkdir -p "$(dirname "$BIN")"
  lipo -create -output "$BIN" \
    "$ROOT/target/aarch64-apple-darwin/release/orx" \
    "$ROOT/target/x86_64-apple-darwin/release/orx"
else
  echo "==> Building release orx (v$VERSION, native arch — set ORX_APP_UNIVERSAL=1 for universal)"
  cargo build --release --bin orx --manifest-path "$ROOT/Cargo.toml"
  BIN="$ROOT/target/release/orx"
fi

echo "==> Generating AppIcon.icns"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ICONSET="$TMP/AppIcon.iconset"
mkdir -p "$ICONSET"
gen() { node "$ROOT/scripts/generate-icon.mjs" "$ICONSET/$1" "$2" >/dev/null; }
gen icon_16x16.png 16
gen icon_16x16@2x.png 32
gen icon_32x32.png 32
gen icon_32x32@2x.png 64
gen icon_128x128.png 128
gen icon_128x128@2x.png 256
gen icon_256x256.png 256
gen icon_256x256@2x.png 512
gen icon_512x512.png 512
gen icon_512x512@2x.png 1024

echo "==> Assembling $APP"
rm -rf "$APP"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"
cp "$BIN" "$CONTENTS/MacOS/MobileSci"
chmod +x "$CONTENTS/MacOS/MobileSci"
# Agents shell out to `orx` and chat::prepare_env prepends this dir. A symlink,
# not a copy: `launched_as_app_bundle` tells CLI from GUI by comparing argv[0]
# against the *resolved* executable name, and a copy would defeat that.
ln -sf MobileSci "$CONTENTS/MacOS/orx"
# Independent terminal CLI name so installing MobileSci onto PATH does not
# collide with OpenResearch's `~/.local/bin/orx`.
ln -sf MobileSci "$CONTENTS/MacOS/msci"
iconutil -c icns "$ICONSET" -o "$CONTENTS/Resources/AppIcon.icns"
sed "s/__VERSION__/$VERSION/g" "$ROOT/macos/Info.plist" > "$CONTENTS/Info.plist"
printf 'APPL????' > "$CONTENTS/PkgInfo"

# ORX_MACOS_BUNDLE_ALL=1 auto-stages bundled OpenCode, metabolomics engine, and
# relocatable macOS Python when explicit ORX_*_DIR overrides are not provided.
if [[ "${ORX_MACOS_BUNDLE_ALL:-0}" == "1" ]]; then
  if [[ -z "${ORX_OPENCODE_DIR:-}" ]]; then
    echo "==> Auto-staging bundled macOS OpenCode runtime"
    bash "$ROOT/scripts/stage-macos-opencode.sh"
    ORX_OPENCODE_DIR="$ROOT/macos-opencode-staging"
  fi
  if [[ -z "${ORX_METABOLOMICS_DIR:-}" || -z "${ORX_PYTHON_DIR:-}" ]]; then
    echo "==> Auto-staging bundled macOS metabolomics engine + relocatable Python"
    bash "$ROOT/scripts/stage-macos-metabolomics.sh"
    ORX_METABOLOMICS_DIR="${ORX_METABOLOMICS_DIR:-$ROOT/macos-metabolomics-staging/metabolomics}"
    ORX_PYTHON_DIR="${ORX_PYTHON_DIR:-$ROOT/macos-metabolomics-staging/python}"
  fi
fi

# Refresh Launch Services so Finder/Dock pick up the new icon immediately.
if [[ -n "${ORX_OPENCODE_DIR:-}" ]]; then
  echo "==> Bundling OpenCode runtime from $ORX_OPENCODE_DIR"
  mkdir -p "$CONTENTS/Resources/runtime/opencode"
  cp -a "$ORX_OPENCODE_DIR/." "$CONTENTS/Resources/runtime/opencode/"
  chmod +x "$CONTENTS/Resources/runtime/opencode/bin/opencode"
fi
if [[ -n "${ORX_METABOLOMICS_DIR:-}" ]]; then
  echo "==> Bundling metabolomics engine from $ORX_METABOLOMICS_DIR"
  mkdir -p "$CONTENTS/Resources/metabolomics"
  cp -a "$ORX_METABOLOMICS_DIR/." "$CONTENTS/Resources/metabolomics/"
fi
if [[ -n "${ORX_PYTHON_DIR:-}" ]]; then
  echo "==> Bundling relocatable Python runtime from $ORX_PYTHON_DIR"
  mkdir -p "$CONTENTS/Resources/python"
  cp -a "$ORX_PYTHON_DIR/." "$CONTENTS/Resources/python/"
fi
if [[ -n "${ORX_DEFAULT_ACCOUNT_URL:-}" ]]; then
  echo "==> Writing bundled account-url.txt ($ORX_DEFAULT_ACCOUNT_URL)"
  printf '%s\n' "${ORX_DEFAULT_ACCOUNT_URL%/}" > "$CONTENTS/Resources/account-url.txt"
fi

/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
  -f "$APP" 2>/dev/null || true

echo "==> Done: $APP"
