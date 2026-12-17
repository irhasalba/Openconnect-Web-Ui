#!/bin/bash
# GP Connect - Setup Script (Desktop Edition)

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "=============================================="
echo "   GP Connect - Setup Script (Desktop)"
echo "=============================================="
echo ""

# Check Bun
if ! command -v bun &> /dev/null && [ ! -f "$HOME/.bun/bin/bun" ]; then
    echo "📦 Installing Bun..."
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
    echo "✅ Bun installed: $(bun --version)"
else
    if command -v bun &> /dev/null; then
        echo "✅ Bun found: $(bun --version)"
    else
        echo "✅ Bun found: $($HOME/.bun/bin/bun --version)"
    fi
fi

if command -v bun &> /dev/null; then
    BUN_BIN="$(command -v bun)"
else
    export PATH="$HOME/.bun/bin:$PATH"
    BUN_BIN="$HOME/.bun/bin/bun"
fi

# Install system packages (VPN tools + Electrobun Linux desktop runtime libraries)
echo ""
echo "📦 Installing system & desktop runtime dependencies..."
echo "   This requires sudo privileges."

if command -v apt &> /dev/null; then
    sudo apt update
    GTK3_PKG="libgtk-3-0"
    if apt-cache policy libgtk-3-0t64 2>/dev/null | grep -qE 'Candidate:[[:space:]]*[^[:space:](]'; then
        GTK3_PKG="libgtk-3-0t64"
    fi
    sudo apt install -y \
        openconnect \
        wireguard-tools \
        libwebkit2gtk-4.1-0 \
        "$GTK3_PKG" \
        libayatana-appindicator3-1 \
        librsvg2-2
elif command -v dnf &> /dev/null; then
    sudo dnf install -y openconnect wireguard-tools
    echo "ℹ️  For Electrobun desktop runtime on Fedora/RHEL, also ensure these packages are installed:"
    echo "   sudo dnf install -y webkit2gtk4.1 gtk3 libappindicator-gtk3 librsvg2"
elif command -v pacman &> /dev/null; then
    sudo pacman -S --noconfirm openconnect wireguard-tools
    echo "ℹ️  For Electrobun desktop runtime on Arch/Manjaro, also ensure these packages are installed:"
    echo "   sudo pacman -S --noconfirm webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg"
else
    echo "⚠️  Package manager not recognized. Please install manually:"
    echo "   - openconnect"
    echo "   - wireguard-tools"
    echo "   - WebKitGTK 4.1 (libwebkit2gtk-4.1-0), GTK3 (libgtk-3-0 / libgtk-3-0t64), AppIndicator (libayatana-appindicator3-1), librsvg2"
fi

# Install Bun dependencies & prepare Electrobun Hutch devkit
echo ""
echo "📦 Installing Bun dependencies..."
"$BUN_BIN" install
if [ ! -d "$SCRIPT_DIR/.hutch/devkit" ]; then
    echo "🔧 Preparing Electrobun Hutch devkit..."
    "$BUN_BIN" run prepare
fi

# Check OpenConnect, gpclient & WireGuard tools
if command -v openconnect &> /dev/null; then
    echo "✅ OpenConnect installed: $(command -v openconnect)"
else
    echo "⚠️  OpenConnect not found. GlobalProtect tunneling will not work."
fi

if command -v gpclient &> /dev/null; then
    echo "✅ gpclient installed: $(command -v gpclient)"
else
    echo "⚠️  gpclient not found. GlobalProtect mode requires GlobalProtect-openconnect (gpclient)."
fi

if command -v wg &> /dev/null && command -v wg-quick &> /dev/null; then
    echo "✅ WireGuard tools installed: $(command -v wg), $(command -v wg-quick)"
else
    echo "⚠️  WireGuard tools (wg / wg-quick) not found. WireGuard mode will not work."
fi

# Setup passwordless sudo for GlobalProtect and WireGuard tools
echo ""
echo "🔐 Setting up passwordless sudo for GlobalProtect & WireGuard tools..."
SUDOERS_FILE="/etc/sudoers.d/globalprotect-openconnect"

OPENCONNECT_BIN="$(command -v openconnect || echo /usr/sbin/openconnect)"
GPCLIENT_BIN="$(command -v gpclient || echo /usr/bin/gpclient)"
GPAUTH_BIN="$(command -v gpauth || echo /usr/bin/gpauth)"
WG_QUICK_BIN="$(command -v wg-quick || echo /usr/bin/wg-quick)"
WG_BIN="$(command -v wg || echo /usr/bin/wg)"

echo "%sudo ALL=(ALL) NOPASSWD: ${OPENCONNECT_BIN}, ${GPCLIENT_BIN}, ${GPAUTH_BIN}, ${WG_QUICK_BIN}, ${WG_BIN}" | sudo tee "$SUDOERS_FILE" > /dev/null
sudo chmod 0440 "$SUDOERS_FILE"
echo "✅ Sudoers rule configured at $SUDOERS_FILE."

# Allow Ubuntu AppArmor wg-quick profile (25.04+/26.04+) to read GP Connect temp configs
if [ -f /etc/apparmor.d/wg-quick ]; then
    echo ""
    echo "🛡️  Configuring AppArmor local override for wg-quick..."
    AA_LOCAL="/etc/apparmor.d/local/wg-quick"
    sudo mkdir -p /etc/apparmor.d/local
    sudo touch "$AA_LOCAL"
    for RULE in \
        'file r @{run}/user/@{uid}/gp-connect/*.conf,' \
        'file r /tmp/gp-connect-@{uid}/*.conf,'
    do
        if ! sudo grep -qxF "$RULE" "$AA_LOCAL"; then
            echo "$RULE" | sudo tee -a "$AA_LOCAL" > /dev/null
        fi
    done
    if command -v apparmor_parser &> /dev/null && [ -d /sys/kernel/security/apparmor ]; then
        sudo apparmor_parser -r /etc/apparmor.d/wg-quick
        echo "✅ AppArmor profile reloaded for wg-quick."
    else
        echo "✅ AppArmor local override configured at $AA_LOCAL."
    fi
fi

echo ""
echo "=============================================="
echo "✅ Setup Complete!"
echo "=============================================="
echo ""
echo "To build and install the desktop app launcher:"
echo "  ./install-desktop.sh"
echo ""
echo "Or run in development mode:"
echo "  bun run dev"
echo ""
