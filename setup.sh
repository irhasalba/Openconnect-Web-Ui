#!/bin/bash
# GP Connect - Setup Script (Bun version)

set -e

echo "=============================================="
echo "   GP Connect - Setup Script (Bun)"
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

# Install system packages
echo ""
echo "📦 Installing system dependencies..."
echo "   This requires sudo privileges."

if command -v apt &> /dev/null; then
    sudo apt update
    sudo apt install -y openconnect wireguard-tools
elif command -v dnf &> /dev/null; then
    sudo dnf install -y openconnect wireguard-tools
elif command -v pacman &> /dev/null; then
    sudo pacman -S --noconfirm openconnect wireguard-tools
else
    echo "⚠️  Package manager not recognized. Please install manually:"
    echo "   - openconnect"
    echo "   - wireguard-tools"
fi

# Install npm dependencies
echo ""
echo "📦 Installing Bun dependencies..."
if command -v bun &> /dev/null; then
    bun install
else
    "$HOME/.bun/bin/bun" install
fi

# Check OpenConnect & WireGuard tools
if command -v openconnect &> /dev/null; then
    echo "✅ OpenConnect installed: $(command -v openconnect)"
else
    echo "⚠️  OpenConnect not found. GlobalProtect tunneling will not work."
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
echo "To start GP Connect:"
echo "  ./run.sh"
echo ""
echo "Or manually:"
echo "  bun run server.ts"
echo ""
