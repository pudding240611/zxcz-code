#!/usr/bin/env bash
set -euo pipefail

# Builds the standalone native macOS app bundle (`dist/zxczCode.app`) on Apple Silicon macOS.
# Requires: Rust toolchain (`cargo`), Xcode / Command Line Tools (`swift`). Zero Apple Developer account needed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
APPLE_DIR="$MACOS_ROOT/apple"
DIST_DIR="$MACOS_ROOT/dist"
APP_BUNDLE="$DIST_DIR/zxczCode.app"
APP_VERSION="${APP_VERSION:-0.1.0-alpha.5}"
APP_BUILD="${APP_BUILD:-5}"

build_only=false
if [[ "$#" -eq 1 && "$1" == "--build-only" ]]; then
  build_only=true
elif [[ "$#" -ne 0 ]]; then
  echo "Usage: $0 [--build-only]" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: build-macos-app.sh must be run on macOS (Darwin)." >&2
  exit 1
fi

# Match Package.swift: otherwise bundled C and assembly default to the build machine's SDK version.
case "${MACOSX_DEPLOYMENT_TARGET:-15.0}" in
  15|15.0|15.0.0) ;;
  *) echo "Warning: overriding MACOSX_DEPLOYMENT_TARGET to 15.0 to match the native app's minimum." >&2 ;;
esac
export MACOSX_DEPLOYMENT_TARGET=15.0
# Avoid newer macOS ld64 stripping Rust metadata from proc-macro .dylibs under release profile.
export CARGO_PROFILE_RELEASE_STRIP="${CARGO_PROFILE_RELEASE_STRIP:-none}"

echo "==> 1. Building Rust staticlib + cdylib (release)"
cd "$MACOS_ROOT"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$MACOS_ROOT/target}"
cargo build --locked --release -p zxcz-client-core --lib

echo "==> 2. Generating Swift UniFFI bindings"
GEN_TMP="$(mktemp -d)"
trap 'rm -rf "$GEN_TMP"' EXIT
cargo run --locked -p zxcz-client-core --bin uniffi-bindgen -- generate --metadata-no-deps --no-format \
  --library "$CARGO_TARGET_DIR/release/libzxcz_client_core.dylib" \
  --language swift \
  --out-dir "$GEN_TMP"

mkdir -p "$APPLE_DIR/Generated/FFI" "$APPLE_DIR/Generated/Lib" "$APPLE_DIR/Sources/ZxczMac/Generated"
cp "$GEN_TMP/zxcz_client_coreFFI.h" "$APPLE_DIR/Generated/FFI/"
cp "$GEN_TMP/zxcz_client_coreFFI.modulemap" "$APPLE_DIR/Generated/FFI/module.modulemap"
cp "$GEN_TMP/zxcz_client_core.swift" "$APPLE_DIR/Sources/ZxczMac/Generated/"
# Copy ONLY the staticlib so ld64 embeds Rust statically into the standalone .app binary.
cp "$CARGO_TARGET_DIR/release/libzxcz_client_core.a" "$APPLE_DIR/Generated/Lib/"
# Keep C target non-empty for SwiftPM
touch "$APPLE_DIR/Generated/FFI/shim.c"

echo "==> 3. Building SwiftUI + AppKit native binary (release)"
cd "$APPLE_DIR"
swift build -c release
BIN_PATH="$(swift build -c release --show-bin-path)/ZxczMac"

if [[ "$build_only" == true ]]; then
  printf 'Built %s\n' "$BIN_PATH"
  exit 0
fi

echo "==> 4. Packaging $APP_BUNDLE"
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$APP_BUNDLE/Contents/MacOS/ZxczMac"
if [[ -f "$APPLE_DIR/Resources/AppIcon.icns" ]]; then
  cp "$APPLE_DIR/Resources/AppIcon.icns" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
fi
if [[ -f "$APPLE_DIR/Resources/PrivacyInfo.xcprivacy" ]]; then
  cp "$APPLE_DIR/Resources/PrivacyInfo.xcprivacy" "$APP_BUNDLE/Contents/Resources/PrivacyInfo.xcprivacy"
fi
# Bundle all SwiftPM resource bundles (e.g. SwiftMath_SwiftMath.bundle for LaTeX math fonts).
BIN_DIR="$(dirname "$BIN_PATH")"
shopt -s nullglob
for res_bundle in "$BIN_DIR"/*.bundle; do
  ditto "$res_bundle" "$APP_BUNDLE/Contents/Resources/$(basename "$res_bundle")"
done
shopt -u nullglob
if [[ ! -d "$APP_BUNDLE/Contents/Resources/SwiftMath_SwiftMath.bundle" ]]; then
  echo "ERROR: Missing SwiftMath_SwiftMath.bundle in $APP_BUNDLE/Contents/Resources" >&2
  exit 1
fi
# Do NOT copy legacy `.appiconset`-compiled `Assets.car` or set `CFBundleIconName`:
# on macOS 26 (Tahoe), `ISBundleIdentifierIcon` (used by NotificationCenter) resolves
# `ISMultisizedAppAssetCatalogResource` to a blank placeholder when built outside Xcode's
# Icon Composer pipeline, whereas `CFBundleIconFile=AppIcon` + full 10-size `AppIcon.icns`
# resolves via `ISIconStackCompositeResource` and renders correctly in Dock, Finder, and banners.

cat >"$APP_BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>zxcz Code</string>
  <key>CFBundleExecutable</key>
  <string>ZxczMac</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.zxcz.code.macos</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>zxcz Code</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_BUILD}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${MACOSX_DEPLOYMENT_TARGET}</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

echo "==> 5. Ad-hoc signing $APP_BUNDLE (Login Keychain compatible, no Apple Developer account required)"
codesign --force --deep --sign - "$APP_BUNDLE"
touch "$APP_BUNDLE"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "==> Done! App bundle size:"
du -sh "$APP_BUNDLE"
echo "Launch with: open \"$APP_BUNDLE\""
