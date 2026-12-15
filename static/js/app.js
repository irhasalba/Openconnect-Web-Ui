/**
 * GP Connect - Frontend
 * Dual-mode VPN Web UI: GlobalProtect & WireGuard
 */

let currentMode = localStorage.getItem('gp_ui_mode') === 'wireguard' ? 'wireguard' : 'globalprotect';
let hasSyncedInitialMode = false;
let toolStatus = null;
let lastStatus = null;

let savedPortals = [];
let editingPortalId = null;

let savedWgProfiles = [];
let selectedWgFilename = '';
let wgConnecting = false;
let gpConnecting = false;

document.addEventListener('DOMContentLoaded', () => {
    initNavigation();
    setMode(currentMode, false);
    initToolCheck();
    loadSavedPortal();
    loadPortals();
    loadWgProfiles();
    fetchStatusOnce();
    initPolling();
});

// ---------- Navigation ----------
function initNavigation() {
    const navItems = document.querySelectorAll('.nav-item');
    navItems.forEach(item => {
        item.addEventListener('click', () => {
            const targetView = item.dataset.view;

            navItems.forEach(nav => nav.classList.remove('active'));
            item.classList.add('active');

            document.querySelectorAll('.view').forEach(view => view.classList.remove('active'));
            document.getElementById(`view-${targetView}`).classList.add('active');
        });
    });
}

// ---------- Mode Switcher ----------
function setMode(mode, persist = true) {
    currentMode = mode === 'wireguard' ? 'wireguard' : 'globalprotect';
    if (persist) {
        localStorage.setItem('gp_ui_mode', currentMode);
    }

    document.querySelectorAll('#modeSwitcher .mode-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === currentMode);
    });

    const title = document.getElementById('connectViewTitle');
    const subtitle = document.getElementById('connectViewSubtitle');
    const gpSection = document.getElementById('gpSection');
    const wgSection = document.getElementById('wgSection');

    if (currentMode === 'wireguard') {
        if (title) title.textContent = 'WireGuard VPN';
        if (subtitle) subtitle.textContent = 'Import a .conf profile and connect with one click';
        gpSection?.classList.add('hidden');
        wgSection?.classList.remove('hidden');
    } else {
        if (title) title.textContent = 'GlobalProtect VPN';
        if (subtitle) subtitle.textContent = 'Enter your portal address, the rest is automatic';
        wgSection?.classList.add('hidden');
        gpSection?.classList.remove('hidden');
    }

    renderToolWarning();
    if (lastStatus) {
        updateUI(lastStatus);
    }
}

// ---------- Tool check ----------
async function initToolCheck() {
    try {
        const resp = await fetch('/api/check_tools');
        const data = await resp.json();
        toolStatus = data;

        renderToolRow(
            data.globalprotect,
            'gpToolsBadge',
            'gpToolsStatus',
            'gpclient and openconnect are installed, sudo is ready',
            'Passwordless sudo for gpclient is not configured',
            'gpclient or openconnect is not installed'
        );

        renderToolRow(
            data.wireguard,
            'wgToolsBadge',
            'wgToolsStatus',
            'wg and wg-quick are installed, sudo is ready',
            'Passwordless sudo for WireGuard (wg / wg-quick) is not configured',
            'wg or wg-quick is not installed (install wireguard-tools)'
        );

        renderToolWarning();
    } catch (e) {
        console.error('Failed to check tools:', e);
    }
}

function renderToolRow(info, badgeId, statusId, okMsg, sudoMsg, missingMsg) {
    const badge = document.getElementById(badgeId);
    const statusText = document.getElementById(statusId);
    if (!badge || !statusText || !info) return;

    if (info.installed && info.sudo_ok) {
        badge.textContent = 'Ready';
        badge.className = 'badge ok';
        statusText.textContent = okMsg;
    } else if (info.installed) {
        badge.textContent = 'Setup needed';
        badge.className = 'badge fail';
        statusText.textContent = sudoMsg;
    } else {
        badge.textContent = 'Missing';
        badge.className = 'badge fail';
        statusText.textContent = missingMsg;
    }
}

function renderToolWarning() {
    const warning = document.getElementById('toolWarning');
    if (!warning || !toolStatus) return;

    const info = currentMode === 'wireguard' ? toolStatus.wireguard : toolStatus.globalprotect;
    if (!info || (info.installed && info.sudo_ok)) {
        warning.classList.add('hidden');
        return;
    }

    const warningIcon = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/>
            <line x1="12" y1="17" x2="12.01" y2="17"/>
        </svg>`;

    if (info.installed && !info.sudo_ok) {
        const label = currentMode === 'wireguard' ? 'WireGuard' : 'GlobalProtect';
        warning.innerHTML = `${warningIcon}
            <div>
                <strong>One-time sudo setup required for ${label}</strong>
                <p>Run in a terminal:</p>
                <pre><code>./setup.sh</code></pre>
            </div>`;
    } else if (currentMode === 'wireguard') {
        warning.innerHTML = `${warningIcon}
            <div>
                <strong>wg / wg-quick not found</strong>
                <p>Install <code>wireguard-tools</code> or run <code>./setup.sh</code> before connecting.</p>
            </div>`;
    } else {
        warning.innerHTML = `${warningIcon}
            <div>
                <strong>gpclient / openconnect not found</strong>
                <p>Install GlobalProtect-openconnect and OpenConnect before connecting.</p>
            </div>`;
    }

    warning.classList.remove('hidden');
}

// ---------- Saved portals (localStorage recent) ----------
function renderRecent() {
    const recent = JSON.parse(localStorage.getItem('gp_recent_portals') || '[]');
    const container = document.getElementById('recentPortals');
    if (!container) return;
    container.innerHTML = recent.length
        ? recent.map(p => `<div style="padding: 4px 0;">• ${escapeHtml(p)}</div>`).join('')
        : 'None';
}

function loadSavedPortal() {
    const savedPortal = localStorage.getItem('gp_last_portal');
    if (savedPortal) document.getElementById('portal').value = savedPortal;
    renderRecent();
}

function savePortal(portal) {
    localStorage.setItem('gp_last_portal', portal);

    let recent = JSON.parse(localStorage.getItem('gp_recent_portals') || '[]');
    recent = recent.filter(p => p !== portal);
    recent.unshift(portal);
    recent = recent.slice(0, 5);
    localStorage.setItem('gp_recent_portals', JSON.stringify(recent));
    renderRecent();
}

// ---------- Portal CRUD (SQLite-backed) ----------
async function loadPortals() {
    try {
        const resp = await fetch('/api/portals');
        const data = await resp.json();
        savedPortals = (data && data.success) ? data.portals : [];
    } catch (e) {
        console.error('Failed to load portals:', e);
        savedPortals = [];
    }
    renderPortalDropdown();
    renderPortalManagerList();
}

function renderPortalDropdown() {
    const select = document.getElementById('portalDropdown');
    if (!select) return;
    const current = select.value;
    let html = '<option value="">-- Select Saved Portal --</option>';
    savedPortals.forEach(p => {
        html += `<option value="${escapeHtml(p.url)}">${escapeHtml(p.name || p.url)}</option>`;
    });
    select.innerHTML = html;

    const savedPortal = localStorage.getItem('gp_last_portal');
    const match = savedPortals.find(p => p.url === savedPortal);
    if (match) {
        select.value = match.url;
    } else if (current && savedPortals.some(p => p.url === current)) {
        select.value = current;
    }
}

function onPortalSelectChange() {
    const select = document.getElementById('portalDropdown');
    const url = select.value;
    if (!url) return;
    const input = document.getElementById('portal');
    if (input) input.value = url;
    showPortalInput();
}

function openPortalManager() {
    resetPortalForm();
    renderPortalManagerList();
    document.getElementById('portalManagerModal').classList.remove('hidden');
}

function closePortalManager() {
    document.getElementById('portalManagerModal').classList.add('hidden');
}

function renderPortalManagerList() {
    const container = document.getElementById('portalList');
    if (!container) return;
    if (!savedPortals.length) {
        container.innerHTML = '<div class="empty-state">No saved portals yet.</div>';
        return;
    }
    container.innerHTML = savedPortals.map(p => `
        <div class="portal-item">
            <div class="portal-item-info">
                <div class="portal-item-name">${escapeHtml(p.name || p.url)}</div>
                <div class="portal-item-url">${escapeHtml(p.url)}</div>
            </div>
            <div class="portal-item-actions">
                <button class="btn btn-secondary btn-sm" onclick="editPortal(${p.id})">Edit</button>
                <button class="btn btn-danger btn-sm" onclick="deletePortal(${p.id})">Delete</button>
            </div>
        </div>
    `).join('');
}

function resetPortalForm() {
    editingPortalId = null;
    document.getElementById('portalName').value = '';
    document.getElementById('portalUrl').value = '';
    document.getElementById('portalFormSubmitBtn').textContent = 'Add Portal';
}

function editPortal(id) {
    const portal = savedPortals.find(p => p.id === id);
    if (!portal) return;
    editingPortalId = id;
    document.getElementById('portalName').value = portal.name || '';
    document.getElementById('portalUrl').value = portal.url || '';
    document.getElementById('portalFormSubmitBtn').textContent = 'Update Portal';
    document.getElementById('portalName').focus();
}

async function deletePortal(id) {
    const portal = savedPortals.find(p => p.id === id);
    const label = portal ? (portal.name || portal.url) : `#${id}`;
    if (!confirm(`Delete portal "${label}"?`)) return;

    try {
        const resp = await fetch(`/api/portals/${id}`, { method: 'DELETE' });
        const data = await resp.json();
        if (!data.success) {
            showToast(data.message || 'Failed to delete portal', 'error');
            return;
        }
        showToast('Portal deleted', 'info');
        if (editingPortalId === id) resetPortalForm();
        await loadPortals();
    } catch (e) {
        showToast('Error deleting portal: ' + e.message, 'error');
    }
}

async function savePortalFromForm() {
    const name = document.getElementById('portalName').value.trim();
    const url = document.getElementById('portalUrl').value.trim();

    if (!url) {
        showToast('Portal URL is required', 'error');
        return;
    }

    const isEdit = editingPortalId !== null;
    const endpoint = isEdit ? `/api/portals/${editingPortalId}` : '/api/portals';
    const method = isEdit ? 'PUT' : 'POST';

    try {
        const resp = await fetch(endpoint, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, url })
        });
        const data = await resp.json();
        if (!data.success) {
            showToast(data.message || 'Failed to save portal', 'error');
            return;
        }
        showToast(isEdit ? 'Portal updated' : 'Portal added', 'success');
        resetPortalForm();
        await loadPortals();
    } catch (e) {
        showToast('Error saving portal: ' + e.message, 'error');
    }
}

// ---------- WireGuard Profile CRUD ----------
async function loadWgProfiles() {
    try {
        const resp = await fetch('/api/wg/profiles');
        const data = await resp.json();
        savedWgProfiles = (data && data.success) ? data.profiles : [];
    } catch (e) {
        console.error('Failed to load WireGuard profiles:', e);
        savedWgProfiles = [];
    }
    renderWgDropdown();
    renderWgManagerList();
}

function renderWgDropdown() {
    const select = document.getElementById('wgProfileDropdown');
    if (!select) return;
    const current = select.value;
    let html = '<option value="">-- Select WireGuard Profile --</option>';
    savedWgProfiles.forEach(p => {
        const meta = p.endpoint ? ` (${p.endpoint})` : '';
        html += `<option value="${p.id}">${escapeHtml(p.name + meta)}</option>`;
    });
    select.innerHTML = html;

    const activeWgId = lastStatus?.mode === 'wireguard' && lastStatus?.wgProfile ? String(lastStatus.wgProfile.id) : null;
    const lastSavedId = localStorage.getItem('wg_last_profile_id');

    if (activeWgId && savedWgProfiles.some(p => String(p.id) === activeWgId)) {
        select.value = activeWgId;
    } else if (lastSavedId && savedWgProfiles.some(p => String(p.id) === lastSavedId)) {
        select.value = lastSavedId;
    } else if (current && savedWgProfiles.some(p => String(p.id) === current)) {
        select.value = current;
    } else if (savedWgProfiles.length === 1) {
        select.value = String(savedWgProfiles[0].id);
    }
}

function onWgSelectChange() {
    const select = document.getElementById('wgProfileDropdown');
    if (select && select.value) {
        localStorage.setItem('wg_last_profile_id', select.value);
    }
    if (lastStatus) {
        updateUI(lastStatus);
    }
}

function openWgManager() {
    resetWgForm();
    renderWgManagerList();
    document.getElementById('wgManagerModal').classList.remove('hidden');
}

function closeWgManager() {
    resetWgForm();
    document.getElementById('wgManagerModal').classList.add('hidden');
}

function resetWgForm() {
    selectedWgFilename = '';
    const nameEl = document.getElementById('wgProfileName');
    const fileEl = document.getElementById('wgFileInput');
    const textEl = document.getElementById('wgConfigText');
    if (nameEl) nameEl.value = '';
    if (fileEl) fileEl.value = '';
    if (textEl) textEl.value = '';
}

async function onWgFileSelected(event) {
    const file = event.target?.files?.[0];
    if (!file) return;
    selectedWgFilename = file.name || '';
    try {
        const text = await file.text();
        document.getElementById('wgConfigText').value = text;
        const nameInput = document.getElementById('wgProfileName');
        if (nameInput && !nameInput.value.trim()) {
            nameInput.value = selectedWgFilename.replace(/\.conf$/i, '');
        }
    } catch (e) {
        showToast('Failed to read file: ' + e.message, 'error');
    }
}

async function importWgProfile() {
    const name = document.getElementById('wgProfileName').value.trim();
    const config = document.getElementById('wgConfigText').value;

    if (!config.trim()) {
        showToast('Please select a .conf file or paste its content', 'error');
        return;
    }

    try {
        const resp = await fetch('/api/wg/profiles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, config, filename: selectedWgFilename })
        });
        const data = await resp.json();
        if (!data.success) {
            showToast(data.message || 'Failed to import profile', 'error');
            return;
        }
        showToast(`Imported "${data.profile.name}"`, 'success');
        localStorage.setItem('wg_last_profile_id', String(data.profile.id));
        resetWgForm();
        await loadWgProfiles();
    } catch (e) {
        showToast('Error importing profile: ' + e.message, 'error');
    }
}

function renderWgManagerList() {
    const container = document.getElementById('wgProfileList');
    if (!container) return;
    if (!savedWgProfiles.length) {
        container.innerHTML = '<div class="empty-state">No saved WireGuard profiles yet.</div>';
        return;
    }

    const activeId =
        lastStatus?.mode === 'wireguard' && lastStatus?.status !== 'disconnected' && lastStatus?.wgProfile
            ? lastStatus.wgProfile.id
            : null;

    container.innerHTML = savedWgProfiles.map(p => {
        const isActive = activeId === p.id;
        const subtitle = [p.endpoint, p.address].filter(Boolean).join(' • ') || p.interface_name;
        return `
        <div class="portal-item">
            <div class="portal-item-info">
                <div class="portal-item-name">${escapeHtml(p.name)}${isActive ? ' <span class="badge ok" style="margin-left:6px;">Active</span>' : ''}</div>
                <div class="portal-item-url">${escapeHtml(subtitle)}</div>
            </div>
            <div class="portal-item-actions">
                <button class="btn btn-secondary btn-sm" onclick="renameWgProfile(${p.id})">Rename</button>
                <button class="btn btn-danger btn-sm" onclick="deleteWgProfile(${p.id})" ${isActive ? 'disabled title="Disconnect before deleting"' : ''}>Delete</button>
            </div>
        </div>
    `;
    }).join('');
}

async function renameWgProfile(id) {
    const profile = savedWgProfiles.find(p => p.id === id);
    if (!profile) return;
    const nextName = prompt('Rename WireGuard profile:', profile.name);
    if (nextName === null) return;
    const trimmed = nextName.trim();
    if (!trimmed) {
        showToast('Profile name cannot be empty', 'error');
        return;
    }

    try {
        const resp = await fetch(`/api/wg/profiles/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: trimmed })
        });
        const data = await resp.json();
        if (!data.success) {
            showToast(data.message || 'Failed to rename profile', 'error');
            return;
        }
        showToast('Profile renamed', 'success');
        await loadWgProfiles();
        await fetchStatusOnce();
    } catch (e) {
        showToast('Error renaming profile: ' + e.message, 'error');
    }
}

async function deleteWgProfile(id) {
    const profile = savedWgProfiles.find(p => p.id === id);
    const label = profile ? profile.name : `#${id}`;
    if (!confirm(`Delete WireGuard profile "${label}"?`)) return;

    try {
        const resp = await fetch(`/api/wg/profiles/${id}`, { method: 'DELETE' });
        const data = await resp.json();
        if (!data.success) {
            showToast(data.message || 'Failed to delete profile', 'error');
            return;
        }
        showToast('WireGuard profile deleted', 'info');
        await loadWgProfiles();
    } catch (e) {
        showToast('Error deleting profile: ' + e.message, 'error');
    }
}

// Close modals on backdrop click or ESC
document.addEventListener('click', (event) => {
    const portalModal = document.getElementById('portalManagerModal');
    if (event.target === portalModal) closePortalManager();
    const wgModal = document.getElementById('wgManagerModal');
    if (event.target === wgModal) closeWgManager();
});

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        const portalModal = document.getElementById('portalManagerModal');
        if (portalModal && !portalModal.classList.contains('hidden')) closePortalManager();
        const wgModal = document.getElementById('wgManagerModal');
        if (wgModal && !wgModal.classList.contains('hidden')) closeWgManager();
    }
});

// ---------- GlobalProtect UI state ----------
function showPortalInput() {
    document.getElementById('mainActionBtn').classList.add('hidden');
    document.getElementById('loadingState').classList.add('hidden');
    document.getElementById('promptBox').classList.add('hidden');
    document.getElementById('portalForm').classList.remove('hidden');
    document.getElementById('portal').focus();
    document.getElementById('portal').select();
}

function cancelConnection() {
    document.getElementById('portalForm').classList.add('hidden');
    document.getElementById('loadingState').classList.add('hidden');
    document.getElementById('promptBox').classList.add('hidden');
    document.getElementById('mainActionBtn').classList.remove('hidden');
}

// ---------- Connect (GlobalProtect) ----------
async function startConnection() {
    const portal = document.getElementById('portal').value.trim();

    if (!portal) {
        showToast('Please enter a portal address', 'error');
        return;
    }

    gpConnecting = true;
    document.getElementById('portalForm').classList.add('hidden');
    document.getElementById('mainActionBtn').classList.add('hidden');
    document.getElementById('loadingState').classList.remove('hidden');
    document.getElementById('loadingText').textContent = `Connecting to ${portal}...`;

    try {
        const resp = await fetch('/api/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ portal })
        });

        const data = await resp.json();

        if (!data.success) {
            gpConnecting = false;
            document.getElementById('loadingState').classList.add('hidden');
            showToast(data.message || 'Failed to start connection', 'error');
            showPortalInput();
            return;
        }

        savePortal(data.portal);
        document.getElementById('loadingText').textContent = 'Waiting for authentication...';
        showToast('A browser window will open if your portal uses SSO/SAML', 'info');
    } catch (e) {
        document.getElementById('loadingState').classList.add('hidden');
        showToast('Network error: ' + e.message, 'error');
        showPortalInput();
        console.error(e);
    } finally {
        gpConnecting = false;
    }
}

// ---------- Connect (WireGuard) ----------
async function startWgConnection() {
    const select = document.getElementById('wgProfileDropdown');
    const id = select ? parseInt(select.value, 10) : NaN;

    if (!savedWgProfiles.length) {
        openWgManager();
        showToast('Import a WireGuard .conf profile first', 'info');
        return;
    }

    if (!Number.isFinite(id)) {
        showToast('Please select a WireGuard profile', 'error');
        return;
    }

    localStorage.setItem('wg_last_profile_id', String(id));
    wgConnecting = true;
    const btn = document.getElementById('wgMainActionBtn');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Connecting...';
    }

    try {
        const resp = await fetch('/api/wg/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id })
        });
        const data = await resp.json();
        if (!data.success) {
            showToast(data.message || 'Failed to connect WireGuard', 'error');
        } else {
            showToast(`Connected to ${data.profile.name}`, 'success');
        }
    } catch (e) {
        showToast('Network error: ' + e.message, 'error');
    } finally {
        wgConnecting = false;
        if (btn) btn.disabled = false;
        await fetchStatusOnce();
    }
}

async function handleDisconnect() {
    try {
        const resp = await fetch('/api/disconnect', { method: 'POST' });
        const data = await resp.json();
        if (data.success) {
            showToast('Disconnected from VPN', 'info');
        } else {
            showToast(data.message || 'Disconnect failed', 'error');
        }
        await fetchStatusOnce();
    } catch (e) {
        showToast('Error disconnecting', 'error');
    }
}

// ---------- Status polling ----------
async function fetchStatusOnce() {
    try {
        const resp = await fetch('/api/status');
        const data = await resp.json();
        updateUI(data);
    } catch (e) {
        // ignore polling errors
    }
}

function initPolling() {
    setInterval(async () => {
        const autoRefresh = document.getElementById('autoRefresh');
        if (autoRefresh && !autoRefresh.checked) return;
        await fetchStatusOnce();
    }, 1000);
}

function updateUI(data) {
    lastStatus = data;

    // On first status load, align mode switcher to any already-active tunnel
    if (!hasSyncedInitialMode) {
        hasSyncedInitialMode = true;
        if (data.mode && data.status !== 'disconnected' && data.mode !== currentMode) {
            setMode(data.mode, false);
            return;
        }
    }

    const badge = document.getElementById('statusBadge');
    const statusText = document.getElementById('connectionStatus');
    const icon = document.getElementById('connectionIcon');
    const info = document.getElementById('connectionInfo');
    const otherBanner = document.getElementById('activeOtherBanner');
    const otherText = document.getElementById('activeOtherText');

    const activeMode = data.mode;
    const isActive = data.status === 'connected' || data.status === 'connecting';
    const isSameMode = isActive && activeMode === currentMode;
    const isOtherModeActive = isActive && activeMode && activeMode !== currentMode;

    // Sidebar status badge always reflects actual tunnel state
    const modeTag = activeMode === 'wireguard' ? 'WG' : activeMode === 'globalprotect' ? 'GP' : '';
    if (data.status === 'connected') {
        badge.className = 'status-badge connected';
        badge.querySelector('.status-text').textContent = modeTag ? `Connected · ${modeTag}` : 'Connected';
    } else if (data.status === 'connecting') {
        badge.className = 'status-badge connecting';
        badge.querySelector('.status-text').textContent = modeTag ? `Connecting · ${modeTag}` : 'Connecting';
    } else {
        badge.className = 'status-badge';
        badge.querySelector('.status-text').textContent = 'Disconnected';
    }

    const wgDropdown = document.getElementById('wgProfileDropdown');
    const selectedWgId = wgDropdown ? parseInt(wgDropdown.value, 10) : NaN;
    const isDifferentWgProfile =
        currentMode === 'wireguard' &&
        activeMode === 'wireguard' &&
        data.status === 'connected' &&
        data.wgProfile &&
        Number.isFinite(selectedWgId) &&
        selectedWgId !== data.wgProfile.id;

    // Cross-mode (or different WG profile) active banner
    if (isOtherModeActive || isDifferentWgProfile) {
        const otherLabel =
            activeMode === 'wireguard'
                ? `Active: WireGuard (${data.wgProfile?.name || 'Connected'})`
                : `Active: GlobalProtect (${data.portal || 'Connected'})`;
        otherText.textContent = otherLabel;
        otherBanner.classList.remove('hidden');
    } else {
        otherBanner.classList.add('hidden');
    }

    // Update card icon & status header for currentMode
    if (isSameMode && data.status === 'connected') {
        statusText.className = 'connection-status connected';
        icon.className = 'connection-icon connected';
        if (currentMode === 'wireguard') {
            statusText.textContent = 'Connected to WireGuard';
            info.textContent = `Profile: ${data.wgProfile?.name || 'Connected'}`;
        } else {
            statusText.textContent = 'Connected to VPN';
            info.textContent = `Portal: ${data.portal || 'Connected'}`;
        }
    } else if (isSameMode && data.status === 'connecting') {
        statusText.className = 'connection-status connecting';
        icon.className = 'connection-icon connecting';
        statusText.textContent = 'Establishing tunnel...';
        info.textContent =
            currentMode === 'wireguard'
                ? `Profile: ${data.wgProfile?.name || ''}`
                : `Portal: ${data.portal || ''}`;
    } else {
        statusText.className = 'connection-status';
        statusText.textContent = 'Disconnected';
        icon.className = 'connection-icon';
        info.textContent =
            currentMode === 'wireguard'
                ? 'Select a WireGuard profile to connect'
                : 'Ready to connect';
    }

    // GlobalProtect section controls
    const mainBtn = document.getElementById('mainActionBtn');
    const loadingState = document.getElementById('loadingState');
    const promptBox = document.getElementById('promptBox');

    if (data.prompt && activeMode === 'globalprotect') {
        showPrompt(data.prompt);
    } else {
        promptBox.classList.add('hidden');
    }

    if (activeMode === 'globalprotect' && data.status === 'connected') {
        loadingState.classList.add('hidden');
        promptBox.classList.add('hidden');
        mainBtn.textContent = 'Disconnect';
        mainBtn.className = 'btn btn-danger connect-btn-large';
        mainBtn.onclick = handleDisconnect;
        mainBtn.classList.remove('hidden');
    } else if (gpConnecting || (activeMode === 'globalprotect' && data.status === 'connecting')) {
        if (!data.prompt) loadingState.classList.remove('hidden');
        mainBtn.textContent = 'Disconnect';
        mainBtn.className = 'btn btn-danger connect-btn-large';
        mainBtn.onclick = handleDisconnect;
        mainBtn.classList.remove('hidden');
    } else {
        loadingState.classList.add('hidden');
        mainBtn.textContent = isOtherModeActive ? 'Switch & Connect VPN' : 'Connect VPN';
        mainBtn.className = 'btn btn-primary connect-btn-large';
        mainBtn.onclick = showPortalInput;
        const portalFormOpen = !document.getElementById('portalForm').classList.contains('hidden');
        const promptOpen = !promptBox.classList.contains('hidden');
        if (!portalFormOpen && !promptOpen) {
            mainBtn.classList.remove('hidden');
        }
    }

    // WireGuard section controls & live stats
    const wgBtn = document.getElementById('wgMainActionBtn');
    const wgStatsGrid = document.getElementById('wgStatsGrid');

    if (activeMode === 'wireguard' && data.status === 'connected' && data.wgProfile) {
        if (wgDropdown && !wgDropdown.value) {
            wgDropdown.value = String(data.wgProfile.id);
        }
        wgStatsGrid.classList.remove('hidden');
        document.getElementById('wgStatAddress').textContent = data.wgProfile.address || '-';
        document.getElementById('wgStatEndpoint').textContent =
            data.wgStats?.endpoint || data.wgProfile.endpoint || '-';
        document.getElementById('wgStatHandshake').textContent = formatHandshake(data.wgStats?.latestHandshake);
        document.getElementById('wgStatTransfer').textContent =
            `↓ ${formatBytes(data.wgStats?.rxBytes || 0)} / ↑ ${formatBytes(data.wgStats?.txBytes || 0)}`;

        wgBtn.disabled = false;
        if (isDifferentWgProfile) {
            wgBtn.textContent = 'Switch & Connect WireGuard';
            wgBtn.className = 'btn btn-primary connect-btn-large';
            wgBtn.onclick = startWgConnection;
        } else {
            wgBtn.textContent = 'Disconnect';
            wgBtn.className = 'btn btn-danger connect-btn-large';
            wgBtn.onclick = handleDisconnect;
        }
    } else if (wgConnecting || (activeMode === 'wireguard' && data.status === 'connecting')) {
        wgStatsGrid.classList.add('hidden');
        wgBtn.disabled = true;
        wgBtn.textContent = 'Connecting...';
        wgBtn.className = 'btn btn-primary connect-btn-large';
    } else {
        wgStatsGrid.classList.add('hidden');
        wgBtn.disabled = false;
        wgBtn.textContent = isOtherModeActive ? 'Switch & Connect WireGuard' : 'Connect WireGuard';
        wgBtn.className = 'btn btn-primary connect-btn-large';
        wgBtn.onclick = startWgConnection;
    }

    // Refresh active badge in WireGuard manager modal if open
    const wgModal = document.getElementById('wgManagerModal');
    if (wgModal && !wgModal.classList.contains('hidden')) {
        renderWgManagerList();
    }

    // Logs
    if (data.log && data.log.length > 0) {
        const container = document.getElementById('logContainer');
        const isAtBottom = container.scrollHeight - container.scrollTop <= container.clientHeight + 50;

        container.innerHTML = data.log.map(l => `
            <div class="log-entry ${l.level}">
                <span class="log-ts">[${l.timestamp}]</span>
                <span class="log-msg">${escapeHtml(l.message)}</span>
            </div>
        `).join('');

        if (isAtBottom) container.scrollTop = container.scrollHeight;
    }
}

// ---------- Credential prompt ----------
let promptKind = 'text';

function showPrompt(prompt) {
    const box = document.getElementById('promptBox');
    const label = document.getElementById('promptLabel');
    const input = document.getElementById('promptInput');

    if (box.classList.contains('hidden') || promptKind !== prompt.type) {
        label.textContent = prompt.text;
        input.type = prompt.type === 'password' ? 'password' : 'text';
        input.value = '';
        input.placeholder = prompt.type === 'password' ? '••••••••' : 'Enter value';
        promptKind = prompt.type;
    }

    document.getElementById('loadingState').classList.add('hidden');
    box.classList.remove('hidden');
    input.focus();
}

async function submitPrompt() {
    const input = document.getElementById('promptInput');
    const value = input.value;

    if (!value) {
        showToast('Please enter a value', 'warning');
        return;
    }

    try {
        const resp = await fetch('/api/respond_prompt', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value })
        });
        const data = await resp.json();

        if (data.success) {
            input.value = '';
            document.getElementById('promptBox').classList.add('hidden');
            document.getElementById('loadingState').classList.remove('hidden');
        } else {
            showToast(data.message || 'Failed to submit', 'error');
        }
    } catch (e) {
        showToast('Error: ' + e.message, 'error');
    }
}

// ---------- Helpers ----------
function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    const units = ['KiB', 'MiB', 'GiB', 'TiB'];
    let val = n / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`;
}

function formatHandshake(epochSeconds) {
    if (!epochSeconds) return 'Pending';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(epochSeconds));
    if (diff < 60) return `${diff}s ago`;
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    return `${hours}h ${mins % 60}m ago`;
}

async function clearLogs() {
    await fetch('/api/clear_logs', { method: 'POST' });
    document.getElementById('logContainer').innerHTML = '<div class="empty-state">Logs cleared.</div>';
    showToast('Logs cleared', 'info');
}

function refreshStatus() {
    fetchStatusOnce();
    showToast('Status refreshed', 'info');
}

function showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;

    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('removing');
        setTimeout(() => toast.remove(), 250);
    }, 4000);
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
