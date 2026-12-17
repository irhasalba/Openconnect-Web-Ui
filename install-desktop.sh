#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if command -v bun &> /dev/null; then
    BUN_BIN="$(command -v bun)"
elif [ -x "$HOME/.bun/bin/bun" ]; then
    export PATH="$HOME/.bun/bin:$PATH"
    BUN_BIN="$HOME/.bun/bin/bun"
else
    echo "❌ Bun not found. Run ./setup.sh first." >&2
    exit 1
fi

echo "=============================================="
echo "   GP Connect - Desktop App Installer"
echo "=============================================="
echo ""

if [ ! -d "$SCRIPT_DIR/node_modules" ]; then
    echo "📦 Installing Bun dependencies..."
    "$BUN_BIN" install
fi
if [ ! -d "$SCRIPT_DIR/.hutch/devkit" ]; then
    echo "🔧 Preparing Electrobun Hutch devkit..."
    "$BUN_BIN" run prepare
fi

echo "🔨 Building GP Connect desktop bundle..."
"$BUN_BIN" run build

BUNDLE_DIR="$SCRIPT_DIR/build/dev-linux-x64/GPConnect-dev"
if [ ! -d "$BUNDLE_DIR" ] || [ ! -x "$BUNDLE_DIR/bin/launcher" ]; then
    echo "❌ Expected Electrobun bundle not found at: $BUNDLE_DIR" >&2
    exit 1
fi

DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gp-connect"
APP_DIR="$DATA_DIR/app"
STAGE_DIR="$DATA_DIR/.app.staging.$$"
ICON_DIR="$HOME/.local/share/icons/hicolor/256x256/apps"
APPS_DIR="$HOME/.local/share/applications"
DESKTOP_FILE="$APPS_DIR/gp-connect.desktop"
LAUNCHER_BIN="$APP_DIR/bin/launcher"

cleanup() {
    rm -rf "$STAGE_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$DATA_DIR" "$ICON_DIR" "$APPS_DIR"
chmod 0700 "$DATA_DIR"

LEGACY_DB="$SCRIPT_DIR/portals.db"
TARGET_DB="$DATA_DIR/portals.db"
if [ -f "$LEGACY_DB" ] && [ ! -e "$TARGET_DB" ]; then
    echo "📦 Migrating legacy portals.db to $TARGET_DB..."
    LEGACY_DB_PATH="$LEGACY_DB" GP_CONNECT_DB_PATH="$TARGET_DB" "$BUN_BIN" -e \
        "import { openDatabase } from './src/bun/db'; openDatabase({ legacyCandidates: [process.env.LEGACY_DB_PATH!] }).close();"
fi

echo "📁 Installing app bundle to $APP_DIR (preserving portals.db)..."
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
cp -a "$BUNDLE_DIR/." "$STAGE_DIR/"
chmod +x "$STAGE_DIR/bin/launcher"
rm -rf "$APP_DIR"
mv "$STAGE_DIR" "$APP_DIR"

echo "🖼️  Installing application icon to $ICON_DIR/gp-connect.png..."
cp -f "$SCRIPT_DIR/assets/icon.png" "$ICON_DIR/gp-connect.png"
if command -v gtk-update-icon-cache &> /dev/null; then
    gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" &> /dev/null || true
fi

if [[ "$LAUNCHER_BIN" == *[[:space:]]* ]]; then
    EXEC_ENTRY="\"$LAUNCHER_BIN\""
else
    EXEC_ENTRY="$LAUNCHER_BIN"
fi

echo "📝 Writing desktop entry at $DESKTOP_FILE..."
cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=GP Connect
Comment=Dual-Mode GlobalProtect & WireGuard VPN Client
Exec=${EXEC_ENTRY}
Icon=gp-connect
Terminal=false
Categories=Network;Utility;
StartupWMClass=GPConnect-dev
EOF
chmod 0644 "$DESKTOP_FILE"

if [ -d "$HOME/Desktop" ]; then
    DESKTOP_SHORTCUT="$HOME/Desktop/gp-connect.desktop"
    echo "🖥️  Installing Desktop shortcut at $DESKTOP_SHORTCUT..."
    cp -f "$DESKTOP_FILE" "$DESKTOP_SHORTCUT"
    chmod +x "$DESKTOP_SHORTCUT"
    if command -v gio &> /dev/null; then
        gio set "$DESKTOP_SHORTCUT" metadata::trusted true &> /dev/null || true
    fi
fi

if command -v update-desktop-database &> /dev/null; then
    update-desktop-database "$APPS_DIR" &> /dev/null || true
fi

echo ""
echo "✅ GP Connect installed successfully!"
echo "   Launcher: $LAUNCHER_BIN"
echo "   Desktop entry: $DESKTOP_FILE"
if [ -d "$HOME/Desktop" ]; then
    echo "   Desktop shortcut: $HOME/Desktop/gp-connect.desktop"
fi
echo ""
