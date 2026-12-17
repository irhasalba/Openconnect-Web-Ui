import { Electroview } from 'electrobun/view';
import type {
  AppPrefKey,
  AppPrefs,
  GpConnectRPC,
  Portal,
  Prompt,
  ToolsStatus,
  VPNMode,
  VpnStatusSnapshot,
  WGProfileSummary,
} from '../shared/rpc';

let hydrated = false;
let pendingStatus: VpnStatusSnapshot | null = null;
let pendingTools: ToolsStatus | null = null;

let currentMode: VPNMode = 'globalprotect';
let hasSyncedInitialMode = false;
let toolStatus: ToolsStatus | null = null;
let lastStatus: VpnStatusSnapshot | null = null;
let prefs: AppPrefs = {
  ui_mode: 'globalprotect',
  last_portal: '',
  recent_portals: [],
  last_wg_profile_id: '',
};

interface PendingConfirm {
  id: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

let savedPortals: Portal[] = [];
let editingPortalId: number | null = null;
const pendingDeletePortal: PendingConfirm = { id: null, timer: null };

let savedWgProfiles: WGProfileSummary[] = [];
let selectedWgFilename = '';
let renamingWgId: number | null = null;
const pendingDeleteWg: PendingConfirm = { id: null, timer: null };

let wgConnecting = false;
let gpConnecting = false;
let disconnecting = false;

let promptKind: 'text' | 'password' = 'text';
let lastPromptText = '';
let lastLogRenderKey = '';
let lastRenderedWgModalActiveId: number | null | undefined = undefined;

const rpc = Electroview.defineRPC<GpConnectRPC>({
  maxRequestTime: 45000,
  handlers: {
    requests: {},
    messages: {
      statusChanged: (snapshot) => {
        if (!hydrated) {
          pendingStatus = snapshot;
          return;
        }
        updateUI(snapshot);
      },
      toolsChanged: (tools) => {
        if (!hydrated) {
          pendingTools = tools;
          return;
        }
        applyTools(tools);
      },
    },
  },
});

new Electroview({ rpc });

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function escapeHtml(str: string): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message: string, type: 'info' | 'success' | 'error' | 'warning' = 'info'): void {
  const container = byId<HTMLDivElement>('toastContainer');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('removing');
    setTimeout(() => toast.remove(), 220);
  }, 4000);
}

async function persistPref(key: AppPrefKey, value: string): Promise<void> {
  prefs = {
    ...prefs,
    [key]: key === 'recent_portals' ? parseRecentList(value) : value,
  } as AppPrefs;

  try {
    const res = await rpc.request.setPref({ key, value });
    if (res.success) {
      prefs = res.prefs;
    }
  } catch (err) {
    console.error(`Failed to persist pref ${key}:`, err);
  }
}

function parseRecentList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

// ---------- Navigation ----------
function initNavigation(): void {
  const navItems = document.querySelectorAll<HTMLButtonElement>('.topbar-nav .nav-item');
  navItems.forEach((item) => {
    item.addEventListener('click', () => {
      const targetView = item.dataset.view;
      if (!targetView) return;

      navItems.forEach((nav) => nav.classList.remove('active'));
      item.classList.add('active');

      document.querySelectorAll<HTMLElement>('.view').forEach((view) => {
        view.classList.remove('active');
      });
      byId<HTMLElement>(`view-${targetView}`)?.classList.add('active');
    });
  });
}

// ---------- Mode Switcher ----------
function setMode(mode: VPNMode, persist = true): void {
  currentMode = mode === 'wireguard' ? 'wireguard' : 'globalprotect';
  if (persist) {
    void persistPref('ui_mode', currentMode);
  }

  document.querySelectorAll<HTMLButtonElement>('#modeSwitcher .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === currentMode);
  });

  const gpSection = byId<HTMLElement>('gpSection');
  const wgSection = byId<HTMLElement>('wgSection');

  if (currentMode === 'wireguard') {
    gpSection?.classList.add('hidden');
    wgSection?.classList.remove('hidden');
  } else {
    wgSection?.classList.add('hidden');
    gpSection?.classList.remove('hidden');
  }

  renderToolWarning();
  if (lastStatus) {
    updateUI(lastStatus);
  }
}

// ---------- Tool Readiness ----------
function applyTools(data: ToolsStatus): void {
  toolStatus = data;

  renderToolRow(
    data.globalprotect,
    'gpToolsBadge',
    'gpToolsStatus',
    'gpclient and openconnect are installed, sudo is ready',
    'Passwordless sudo for gpclient is not configured',
    'gpclient or openconnect is not installed',
  );

  renderToolRow(
    data.wireguard,
    'wgToolsBadge',
    'wgToolsStatus',
    'wg and wg-quick are installed, sudo is ready',
    'Passwordless sudo for WireGuard (wg / wg-quick) is not configured',
    'wg or wg-quick is not installed (install wireguard-tools)',
  );

  renderToolWarning();
}

function renderToolRow(
  info: { installed: boolean; sudo_ok: boolean } | undefined,
  badgeId: string,
  statusId: string,
  okMsg: string,
  sudoMsg: string,
  missingMsg: string,
): void {
  const badge = byId<HTMLElement>(badgeId);
  const statusText = byId<HTMLElement>(statusId);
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

function renderToolWarning(): void {
  const warning = byId<HTMLElement>('toolWarning');
  if (!warning || !toolStatus) return;

  const info = currentMode === 'wireguard' ? toolStatus.wireguard : toolStatus.globalprotect;
  if (!info || (info.installed && info.sudo_ok)) {
    warning.classList.add('hidden');
    return;
  }

  const warningIcon = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
      <line x1="12" y1="9" x2="12" y2="13"/>
      <line x1="12" y1="17" x2="12.01" y2="17"/>
    </svg>`;

  if (info.installed && !info.sudo_ok) {
    const label = currentMode === 'wireguard' ? 'WireGuard' : 'GlobalProtect';
    warning.innerHTML = `${warningIcon}
      <div>
        <strong>One-time sudo setup required for ${label}</strong>
        <p>Run in a terminal: <code>./setup.sh</code></p>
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

async function refreshTools(): Promise<void> {
  const btn = byId<HTMLButtonElement>('refreshToolsBtn');
  if (btn) btn.disabled = true;
  try {
    const tools = await rpc.request.checkTools();
    applyTools(tools);
    showToast('Tool status refreshed', 'info');
  } catch (err: any) {
    showToast(`Failed to check tools: ${err?.message || err}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------- Recent Portals ----------
function renderRecent(recent: string[]): void {
  const container = byId<HTMLElement>('recentPortals');
  if (!container) return;
  container.innerHTML = recent.length
    ? recent.map((p) => `<div class="recent-portal-row">• ${escapeHtml(p)}</div>`).join('')
    : 'None';
}

function recordUsedPortal(portal: string): void {
  const recent = [portal, ...prefs.recent_portals.filter((p) => p !== portal)].slice(0, 5);
  renderRecent(recent);
  void persistPref('last_portal', portal);
  void persistPref('recent_portals', JSON.stringify(recent));
}

// ---------- Inline Two-Click Delete Confirm Helpers ----------
function clearPendingConfirm(state: PendingConfirm): void {
  state.id = null;
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

function armPendingConfirm(state: PendingConfirm, id: number, onExpire: () => void): void {
  clearPendingConfirm(state);
  state.id = id;
  state.timer = setTimeout(() => {
    state.id = null;
    state.timer = null;
    onExpire();
  }, 4000);
}

// ---------- Portal CRUD ----------
async function loadPortals(): Promise<void> {
  try {
    const res = await rpc.request.listPortals();
    savedPortals = res.success ? res.portals : [];
  } catch (err) {
    console.error('Failed to load portals:', err);
    savedPortals = [];
  }
  renderPortalDropdown();
  renderPortalManagerList();
}

function renderPortalDropdown(): void {
  const select = byId<HTMLSelectElement>('portalDropdown');
  if (!select) return;

  const current = select.value;
  let html = '<option value="">-- Select Saved Portal --</option>';
  for (const p of savedPortals) {
    html += `<option value="${escapeHtml(p.url)}">${escapeHtml(p.name || p.url)}</option>`;
  }
  select.innerHTML = html;

  const portalInput = byId<HTMLInputElement>('portal');
  const activeInputVal = portalInput?.value.trim() || prefs.last_portal;
  const match = savedPortals.find((p) => p.url === activeInputVal);
  if (match) {
    select.value = match.url;
  } else if (current && savedPortals.some((p) => p.url === current)) {
    select.value = current;
  }
}

function syncPortalDropdownWithInput(): void {
  const select = byId<HTMLSelectElement>('portalDropdown');
  const input = byId<HTMLInputElement>('portal');
  if (!select || !input) return;
  const val = input.value.trim();
  const match = savedPortals.find((p) => p.url === val);
  select.value = match ? match.url : '';
}

function onPortalSelectChange(): void {
  const select = byId<HTMLSelectElement>('portalDropdown');
  const input = byId<HTMLInputElement>('portal');
  if (!select || !input) return;
  const url = select.value;
  if (!url) return;
  input.value = url;
  void persistPref('last_portal', url);
}

function openPortalManager(): void {
  clearPendingConfirm(pendingDeletePortal);
  resetPortalForm();
  renderPortalManagerList();
  byId<HTMLElement>('portalManagerModal')?.classList.remove('hidden');
}

function closePortalManager(): void {
  clearPendingConfirm(pendingDeletePortal);
  resetPortalForm();
  byId<HTMLElement>('portalManagerModal')?.classList.add('hidden');
}

function renderPortalManagerList(): void {
  const container = byId<HTMLElement>('portalList');
  if (!container) return;

  if (!savedPortals.length) {
    container.innerHTML = '<div class="empty-state">No saved portals yet.</div>';
    return;
  }

  container.innerHTML = savedPortals
    .map((p) => {
      const isPendingDelete = pendingDeletePortal.id === p.id;
      return `
        <div class="portal-item" data-id="${p.id}">
          <div class="portal-item-info">
            <div class="portal-item-name">${escapeHtml(p.name || p.url)}</div>
            <div class="portal-item-url">${escapeHtml(p.url)}</div>
          </div>
          <div class="portal-item-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-action="edit" data-id="${p.id}">Edit</button>
            <button type="button" class="btn ${isPendingDelete ? 'btn-confirm' : 'btn-danger'} btn-sm" data-action="delete" data-id="${p.id}">${isPendingDelete ? 'Confirm?' : 'Delete'}</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function resetPortalForm(): void {
  editingPortalId = null;
  const nameEl = byId<HTMLInputElement>('portalName');
  const urlEl = byId<HTMLInputElement>('portalUrl');
  const submitBtn = byId<HTMLButtonElement>('portalFormSubmitBtn');
  if (nameEl) nameEl.value = '';
  if (urlEl) urlEl.value = '';
  if (submitBtn) submitBtn.textContent = 'Add Portal';
}

function editPortal(id: number): void {
  clearPendingConfirm(pendingDeletePortal);
  const portal = savedPortals.find((p) => p.id === id);
  if (!portal) return;

  editingPortalId = id;
  const nameEl = byId<HTMLInputElement>('portalName');
  const urlEl = byId<HTMLInputElement>('portalUrl');
  const submitBtn = byId<HTMLButtonElement>('portalFormSubmitBtn');
  if (nameEl) {
    nameEl.value = portal.name || '';
    nameEl.focus();
  }
  if (urlEl) urlEl.value = portal.url || '';
  if (submitBtn) submitBtn.textContent = 'Update Portal';
  renderPortalManagerList();
}

async function handlePortalDeleteClick(id: number): Promise<void> {
  if (pendingDeletePortal.id !== id) {
    armPendingConfirm(pendingDeletePortal, id, renderPortalManagerList);
    renderPortalManagerList();
    return;
  }

  clearPendingConfirm(pendingDeletePortal);
  try {
    const res = await rpc.request.deletePortal({ id });
    if (!res.success) {
      showToast(res.message || 'Failed to delete portal', 'error');
      renderPortalManagerList();
      return;
    }
    showToast('Portal deleted', 'info');
    if (editingPortalId === id) resetPortalForm();
    await loadPortals();
  } catch (err: any) {
    showToast(`Error deleting portal: ${err?.message || err}`, 'error');
  }
}

async function savePortalFromForm(): Promise<void> {
  const name = byId<HTMLInputElement>('portalName')?.value.trim() || '';
  const url = byId<HTMLInputElement>('portalUrl')?.value.trim() || '';

  if (!url) {
    showToast('Portal URL is required', 'error');
    byId<HTMLInputElement>('portalUrl')?.focus();
    return;
  }

  const isEdit = editingPortalId !== null;
  try {
    const res = isEdit
      ? await rpc.request.updatePortal({ id: editingPortalId!, name, url })
      : await rpc.request.createPortal({ name, url });

    if (!res.success) {
      showToast(res.message || 'Failed to save portal', 'error');
      return;
    }

    showToast(isEdit ? 'Portal updated' : 'Portal added', 'success');
    resetPortalForm();
    await loadPortals();
  } catch (err: any) {
    showToast(`Error saving portal: ${err?.message || err}`, 'error');
  }
}

// ---------- WireGuard Profile CRUD ----------
async function loadWgProfiles(): Promise<void> {
  try {
    const res = await rpc.request.listWgProfiles();
    savedWgProfiles = res.success ? res.profiles : [];
  } catch (err) {
    console.error('Failed to load WireGuard profiles:', err);
    savedWgProfiles = [];
  }
  renderWgDropdown();
  renderWgManagerList();
}

function renderWgDropdown(): void {
  const select = byId<HTMLSelectElement>('wgProfileDropdown');
  if (!select) return;

  const current = select.value;
  let html = '<option value="">-- Select WireGuard Profile --</option>';
  for (const p of savedWgProfiles) {
    const meta = p.endpoint ? ` (${p.endpoint})` : '';
    html += `<option value="${p.id}">${escapeHtml(p.name + meta)}</option>`;
  }
  select.innerHTML = html;

  const activeWgId =
    lastStatus?.mode === 'wireguard' && lastStatus?.wgProfile
      ? String(lastStatus.wgProfile.id)
      : null;
  const lastSavedId = prefs.last_wg_profile_id;

  if (activeWgId && savedWgProfiles.some((p) => String(p.id) === activeWgId)) {
    select.value = activeWgId;
  } else if (lastSavedId && savedWgProfiles.some((p) => String(p.id) === lastSavedId)) {
    select.value = lastSavedId;
  } else if (current && savedWgProfiles.some((p) => String(p.id) === current)) {
    select.value = current;
  } else if (savedWgProfiles.length === 1) {
    select.value = String(savedWgProfiles[0].id);
  }
}

function onWgSelectChange(): void {
  const select = byId<HTMLSelectElement>('wgProfileDropdown');
  if (select && select.value) {
    void persistPref('last_wg_profile_id', select.value);
  }
  if (lastStatus) {
    updateUI(lastStatus);
  }
}

function openWgManager(): void {
  renamingWgId = null;
  clearPendingConfirm(pendingDeleteWg);
  resetWgForm();
  renderWgManagerList();
  byId<HTMLElement>('wgManagerModal')?.classList.remove('hidden');
}

function closeWgManager(): void {
  renamingWgId = null;
  clearPendingConfirm(pendingDeleteWg);
  resetWgForm();
  byId<HTMLElement>('wgManagerModal')?.classList.add('hidden');
}

function resetWgForm(): void {
  selectedWgFilename = '';
  const nameEl = byId<HTMLInputElement>('wgProfileName');
  const fileEl = byId<HTMLInputElement>('wgFileInput');
  const textEl = byId<HTMLTextAreaElement>('wgConfigText');
  if (nameEl) nameEl.value = '';
  if (fileEl) fileEl.value = '';
  if (textEl) textEl.value = '';
}

async function onWgFileSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;

  selectedWgFilename = file.name || '';
  try {
    const text = await file.text();
    const configEl = byId<HTMLTextAreaElement>('wgConfigText');
    if (configEl) configEl.value = text;
    const nameInput = byId<HTMLInputElement>('wgProfileName');
    if (nameInput && !nameInput.value.trim()) {
      nameInput.value = selectedWgFilename.replace(/\.conf$/i, '');
    }
  } catch (err: any) {
    showToast(`Failed to read file: ${err?.message || err}`, 'error');
  }
}

async function importWgProfile(): Promise<void> {
  const name = byId<HTMLInputElement>('wgProfileName')?.value.trim() || '';
  const config = byId<HTMLTextAreaElement>('wgConfigText')?.value || '';

  if (!config.trim()) {
    showToast('Please select a .conf file or paste its content', 'error');
    return;
  }

  try {
    const res = await rpc.request.importWgProfile({
      name,
      config,
      filename: selectedWgFilename,
    });
    if (!res.success) {
      showToast(res.message || 'Failed to import profile', 'error');
      return;
    }

    showToast(`Imported "${res.profile.name}"`, 'success');
    resetWgForm();
    await persistPref('last_wg_profile_id', String(res.profile.id));
    await loadWgProfiles();
    if (lastStatus) updateUI(lastStatus);
  } catch (err: any) {
    showToast(`Error importing profile: ${err?.message || err}`, 'error');
  }
}

function getActiveWgProfileId(status: VpnStatusSnapshot | null): number | null {
  return status?.mode === 'wireguard' &&
    status?.status !== 'disconnected' &&
    status?.wgProfile
    ? status.wgProfile.id
    : null;
}

function renderWgManagerList(): void {
  const container = byId<HTMLElement>('wgProfileList');
  if (!container) return;

  const activeId = getActiveWgProfileId(lastStatus);
  lastRenderedWgModalActiveId = activeId;

  if (!savedWgProfiles.length) {
    container.innerHTML = '<div class="empty-state">No saved WireGuard profiles yet.</div>';
    return;
  }

  container.innerHTML = savedWgProfiles
    .map((p) => {
      const isActive = activeId === p.id;
      const isRenaming = renamingWgId === p.id;
      const isPendingDelete = pendingDeleteWg.id === p.id;
      const subtitle = [p.endpoint, p.address].filter(Boolean).join(' • ') || p.interface_name;

      if (isRenaming) {
        return `
          <div class="portal-item" data-id="${p.id}">
            <div class="inline-rename-row">
              <input
                type="text"
                class="inline-rename-input"
                data-rename-input="${p.id}"
                value="${escapeHtml(p.name)}"
                aria-label="New profile name"
              >
              <button type="button" class="btn btn-primary btn-sm" data-action="save-rename" data-id="${p.id}">Save</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="cancel-rename" data-id="${p.id}">Cancel</button>
            </div>
          </div>
        `;
      }

      return `
        <div class="portal-item" data-id="${p.id}">
          <div class="portal-item-info">
            <div class="portal-item-name">${escapeHtml(p.name)}${isActive ? ' <span class="badge ok">Active</span>' : ''}</div>
            <div class="portal-item-url">${escapeHtml(subtitle)}</div>
          </div>
          <div class="portal-item-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-action="rename" data-id="${p.id}">Rename</button>
            <button type="button" class="btn ${isPendingDelete ? 'btn-confirm' : 'btn-danger'} btn-sm" data-action="delete" data-id="${p.id}" ${isActive ? 'disabled title="Disconnect before deleting"' : ''}>${isPendingDelete ? 'Confirm?' : 'Delete'}</button>
          </div>
        </div>
      `;
    })
    .join('');

  if (renamingWgId !== null) {
    const renameInput = container.querySelector<HTMLInputElement>(
      `input[data-rename-input="${renamingWgId}"]`,
    );
    if (renameInput) {
      renameInput.focus();
      renameInput.select();
    }
  }
}

function startWgRename(id: number): void {
  clearPendingConfirm(pendingDeleteWg);
  renamingWgId = id;
  renderWgManagerList();
}

function cancelWgRename(): void {
  renamingWgId = null;
  renderWgManagerList();
}

async function submitWgRename(id: number): Promise<void> {
  const container = byId<HTMLElement>('wgProfileList');
  const input = container?.querySelector<HTMLInputElement>(`input[data-rename-input="${id}"]`);
  const trimmed = input?.value.trim() || '';
  if (!trimmed) {
    showToast('Profile name cannot be empty', 'error');
    input?.focus();
    return;
  }

  try {
    const res = await rpc.request.renameWgProfile({ id, name: trimmed });
    if (!res.success) {
      showToast(res.message || 'Failed to rename profile', 'error');
      return;
    }
    renamingWgId = null;
    showToast('Profile renamed', 'success');
    await loadWgProfiles();
    if (lastStatus) updateUI(lastStatus);
  } catch (err: any) {
    showToast(`Error renaming profile: ${err?.message || err}`, 'error');
  }
}

async function handleWgDeleteClick(id: number): Promise<void> {
  if (pendingDeleteWg.id !== id) {
    renamingWgId = null;
    armPendingConfirm(pendingDeleteWg, id, renderWgManagerList);
    renderWgManagerList();
    return;
  }

  clearPendingConfirm(pendingDeleteWg);
  try {
    const res = await rpc.request.deleteWgProfile({ id });
    if (!res.success) {
      showToast(res.message || 'Failed to delete profile', 'error');
      renderWgManagerList();
      return;
    }
    showToast('WireGuard profile deleted', 'info');
    if (prefs.last_wg_profile_id === String(id)) {
      await persistPref('last_wg_profile_id', '');
    }
    await loadWgProfiles();
    if (lastStatus) updateUI(lastStatus);
  } catch (err: any) {
    showToast(`Error deleting profile: ${err?.message || err}`, 'error');
  }
}

// ---------- Connection Actions ----------
function isGpSessionActive(status: VpnStatusSnapshot | null): boolean {
  return Boolean(
    status &&
      status.mode === 'globalprotect' &&
      (status.status === 'connected' || status.status === 'connecting'),
  );
}

async function startConnection(): Promise<void> {
  if (gpConnecting || isGpSessionActive(lastStatus)) return;

  const portalInput = byId<HTMLInputElement>('portal');
  const portalDropdown = byId<HTMLSelectElement>('portalDropdown');
  const portal = portalInput?.value.trim() || portalDropdown?.value.trim() || '';

  if (!portal) {
    showToast('Please enter a portal address', 'error');
    portalInput?.focus();
    return;
  }

  gpConnecting = true;
  if (portalDropdown) portalDropdown.disabled = true;
  if (portalInput) portalInput.disabled = true;

  const mainBtn = byId<HTMLButtonElement>('mainActionBtn');
  const loadingState = byId<HTMLElement>('loadingState');
  const loadingText = byId<HTMLElement>('loadingText');
  if (mainBtn) {
    mainBtn.disabled = true;
    mainBtn.textContent = 'Connecting...';
  }
  if (loadingText) loadingText.textContent = `Connecting to ${portal}...`;
  loadingState?.classList.remove('hidden');

  try {
    const res = await rpc.request.connectGlobalProtect({ portal });
    if (!res.success) {
      showToast(res.message || 'Failed to start connection', 'error');
      return;
    }

    if (portalInput) portalInput.value = res.portal;
    syncPortalDropdownWithInput();
    recordUsedPortal(res.portal);
    if (loadingText) loadingText.textContent = 'Waiting for authentication...';
    showToast('A browser window will open if your portal uses SSO/SAML', 'info');
  } catch (err: any) {
    showToast(`Connection error: ${err?.message || err}`, 'error');
  } finally {
    gpConnecting = false;
    if (mainBtn) mainBtn.disabled = false;
    if (lastStatus) {
      updateUI(lastStatus);
    } else {
      if (portalDropdown) portalDropdown.disabled = false;
      if (portalInput) portalInput.disabled = false;
      loadingState?.classList.add('hidden');
      if (mainBtn) {
        mainBtn.textContent = 'Connect VPN';
        mainBtn.className = 'btn btn-primary connect-btn-large';
      }
    }
  }
}

async function startWgConnection(): Promise<void> {
  if (wgConnecting) return;

  const select = byId<HTMLSelectElement>('wgProfileDropdown');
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

  void persistPref('last_wg_profile_id', String(id));
  wgConnecting = true;
  const btn = byId<HTMLButtonElement>('wgMainActionBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Connecting...';
  }

  try {
    const res = await rpc.request.connectWireGuard({ id });
    if (!res.success) {
      showToast(res.message || 'Failed to connect WireGuard', 'error');
    } else {
      showToast(`Connected to ${res.profile.name}`, 'success');
    }
  } catch (err: any) {
    showToast(`Connection error: ${err?.message || err}`, 'error');
  } finally {
    wgConnecting = false;
    if (btn) btn.disabled = false;
    if (lastStatus) updateUI(lastStatus);
  }
}

async function handleDisconnect(): Promise<void> {
  if (disconnecting) return;
  disconnecting = true;
  try {
    const res = await rpc.request.disconnect();
    if (res.success) {
      showToast('Disconnected from VPN', 'info');
    } else {
      showToast(res.message || 'Disconnect failed', 'error');
    }
  } catch (err: any) {
    showToast(`Error disconnecting: ${err?.message || err}`, 'error');
  } finally {
    disconnecting = false;
  }
}

// ---------- Credential Prompt ----------
function showPrompt(prompt: Prompt): void {
  const box = byId<HTMLElement>('promptBox');
  const label = byId<HTMLElement>('promptLabel');
  const input = byId<HTMLInputElement>('promptInput');
  if (!box || !label || !input) return;

  if (
    box.classList.contains('hidden') ||
    promptKind !== prompt.type ||
    lastPromptText !== prompt.text
  ) {
    label.textContent = prompt.text;
    input.type = prompt.type === 'password' ? 'password' : 'text';
    input.value = '';
    input.placeholder = prompt.type === 'password' ? '••••••••' : 'Enter value';
    promptKind = prompt.type;
    lastPromptText = prompt.text;
  }

  byId<HTMLElement>('loadingState')?.classList.add('hidden');
  box.classList.remove('hidden');
  input.focus();
}

async function submitPrompt(): Promise<void> {
  const input = byId<HTMLInputElement>('promptInput');
  const value = input?.value || '';

  if (!value) {
    showToast('Please enter a value', 'warning');
    return;
  }

  try {
    const res = await rpc.request.respondPrompt({ value });
    if (res.success) {
      if (input) input.value = '';
      lastPromptText = '';
      byId<HTMLElement>('promptBox')?.classList.add('hidden');
      byId<HTMLElement>('loadingState')?.classList.remove('hidden');
    } else {
      showToast(res.message || 'Failed to submit', 'error');
    }
  } catch (err: any) {
    showToast(`Error: ${err?.message || err}`, 'error');
  }
}

// ---------- UI Rendering ----------
function updateUI(data: VpnStatusSnapshot): void {
  lastStatus = data;

  if (!hasSyncedInitialMode) {
    hasSyncedInitialMode = true;
    if (data.mode && data.status !== 'disconnected' && data.mode !== currentMode) {
      setMode(data.mode, false);
      return;
    }
  }

  const badge = byId<HTMLElement>('statusBadge');
  const badgeText = badge?.querySelector<HTMLElement>('.status-text');
  const statusText = byId<HTMLElement>('connectionStatus');
  const icon = byId<HTMLElement>('connectionIcon');
  const info = byId<HTMLElement>('connectionInfo');
  const otherBanner = byId<HTMLElement>('activeOtherBanner');
  const otherText = byId<HTMLElement>('activeOtherText');

  const activeMode = data.mode;
  const isActive = data.status === 'connected' || data.status === 'connecting';
  const isSameMode = isActive && activeMode === currentMode;
  const isOtherModeActive = Boolean(isActive && activeMode && activeMode !== currentMode);

  // Top bar status badge always reflects actual tunnel state
  const modeTag = activeMode === 'wireguard' ? 'WG' : activeMode === 'globalprotect' ? 'GP' : '';
  if (badge && badgeText) {
    if (data.status === 'connected') {
      badge.className = 'status-badge connected';
      badgeText.textContent = modeTag ? `Connected · ${modeTag}` : 'Connected';
    } else if (data.status === 'connecting') {
      badge.className = 'status-badge connecting';
      badgeText.textContent = modeTag ? `Connecting · ${modeTag}` : 'Connecting';
    } else {
      badge.className = 'status-badge';
      badgeText.textContent = 'Disconnected';
    }
  }

  const wgDropdown = byId<HTMLSelectElement>('wgProfileDropdown');
  const selectedWgId = wgDropdown ? parseInt(wgDropdown.value, 10) : NaN;
  const isDifferentWgProfile = Boolean(
    currentMode === 'wireguard' &&
      activeMode === 'wireguard' &&
      data.status === 'connected' &&
      data.wgProfile &&
      Number.isFinite(selectedWgId) &&
      selectedWgId !== data.wgProfile.id,
  );

  // Cross-mode or different WG profile active banner
  if (otherBanner && otherText) {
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
  }

  // Update card icon & status header for currentMode
  if (statusText && icon && info) {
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
  }

  // GlobalProtect section controls (1-click flow)
  const portalDropdown = byId<HTMLSelectElement>('portalDropdown');
  const portalInput = byId<HTMLInputElement>('portal');
  const mainBtn = byId<HTMLButtonElement>('mainActionBtn');
  const loadingState = byId<HTMLElement>('loadingState');
  const promptBox = byId<HTMLElement>('promptBox');

  if (data.prompt && activeMode === 'globalprotect') {
    showPrompt(data.prompt);
  } else {
    lastPromptText = '';
    promptBox?.classList.add('hidden');
  }

  const gpActive = gpConnecting || isGpSessionActive(data);
  if (portalDropdown) portalDropdown.disabled = gpActive;
  if (portalInput) portalInput.disabled = gpActive;

  if (activeMode === 'globalprotect' && data.status === 'connected') {
    loadingState?.classList.add('hidden');
    promptBox?.classList.add('hidden');
    if (mainBtn) {
      mainBtn.disabled = false;
      mainBtn.textContent = 'Disconnect';
      mainBtn.className = 'btn btn-danger connect-btn-large';
    }
  } else if (gpConnecting || (activeMode === 'globalprotect' && data.status === 'connecting')) {
    if (!data.prompt) {
      loadingState?.classList.remove('hidden');
    }
    if (mainBtn) {
      if (gpConnecting && activeMode !== 'globalprotect') {
        mainBtn.disabled = true;
        mainBtn.textContent = 'Connecting...';
        mainBtn.className = 'btn btn-primary connect-btn-large';
      } else {
        mainBtn.disabled = false;
        mainBtn.textContent = 'Disconnect';
        mainBtn.className = 'btn btn-danger connect-btn-large';
      }
    }
  } else {
    loadingState?.classList.add('hidden');
    if (mainBtn) {
      mainBtn.disabled = false;
      mainBtn.textContent = isOtherModeActive ? 'Switch & Connect VPN' : 'Connect VPN';
      mainBtn.className = 'btn btn-primary connect-btn-large';
    }
  }

  // WireGuard section controls & live stats
  const wgBtn = byId<HTMLButtonElement>('wgMainActionBtn');
  const wgStatsGrid = byId<HTMLElement>('wgStatsGrid');

  if (activeMode === 'wireguard' && data.status === 'connected' && data.wgProfile) {
    if (wgDropdown && !wgDropdown.value) {
      wgDropdown.value = String(data.wgProfile.id);
    }
    wgStatsGrid?.classList.remove('hidden');
    const addrEl = byId<HTMLElement>('wgStatAddress');
    const endpointEl = byId<HTMLElement>('wgStatEndpoint');
    const handshakeEl = byId<HTMLElement>('wgStatHandshake');
    const transferEl = byId<HTMLElement>('wgStatTransfer');
    if (addrEl) addrEl.textContent = data.wgProfile.address || '-';
    if (endpointEl) {
      endpointEl.textContent = data.wgStats?.endpoint || data.wgProfile.endpoint || '-';
    }
    if (handshakeEl) {
      handshakeEl.textContent = formatHandshake(data.wgStats?.latestHandshake ?? null);
    }
    if (transferEl) {
      transferEl.textContent = `↓ ${formatBytes(data.wgStats?.rxBytes || 0)} / ↑ ${formatBytes(data.wgStats?.txBytes || 0)}`;
    }

    if (wgBtn) {
      wgBtn.disabled = false;
      if (isDifferentWgProfile) {
        wgBtn.textContent = 'Switch & Connect WireGuard';
        wgBtn.className = 'btn btn-primary connect-btn-large';
      } else {
        wgBtn.textContent = 'Disconnect';
        wgBtn.className = 'btn btn-danger connect-btn-large';
      }
    }
  } else if (wgConnecting || (activeMode === 'wireguard' && data.status === 'connecting')) {
    wgStatsGrid?.classList.add('hidden');
    if (wgBtn) {
      wgBtn.disabled = true;
      wgBtn.textContent = 'Connecting...';
      wgBtn.className = 'btn btn-primary connect-btn-large';
    }
  } else {
    wgStatsGrid?.classList.add('hidden');
    if (wgBtn) {
      wgBtn.disabled = false;
      wgBtn.textContent = isOtherModeActive ? 'Switch & Connect WireGuard' : 'Connect WireGuard';
      wgBtn.className = 'btn btn-primary connect-btn-large';
    }
  }

  // Refresh active badge in WireGuard manager modal only when active profile changes
  const wgModal = byId<HTMLElement>('wgManagerModal');
  const nextWgActiveId = getActiveWgProfileId(data);
  if (
    wgModal &&
    !wgModal.classList.contains('hidden') &&
    renamingWgId === null &&
    nextWgActiveId !== lastRenderedWgModalActiveId
  ) {
    renderWgManagerList();
  }

  // Logs
  renderLogs(data.log || []);
}

function renderLogs(logs: VpnStatusSnapshot['log']): void {
  const container = byId<HTMLElement>('logContainer');
  if (!container) return;

  const lastEntry = logs.length > 0 ? logs[logs.length - 1] : null;
  const renderKey = `${logs.length}:${lastEntry?.timestamp ?? ''}:${lastEntry?.message ?? ''}`;
  if (renderKey === lastLogRenderKey) return;
  lastLogRenderKey = renderKey;

  if (!logs.length) {
    container.innerHTML = '<div class="empty-state">No logs yet. Connect to VPN to see logs.</div>';
    return;
  }

  const isAtBottom = container.scrollHeight - container.scrollTop <= container.clientHeight + 50;
  container.innerHTML = logs
    .map(
      (l) => `
      <div class="log-entry ${l.level}">
        <span class="log-ts">[${escapeHtml(l.timestamp)}]</span>
        <span class="log-msg">${escapeHtml(l.message)}</span>
      </div>
    `,
    )
    .join('');

  if (isAtBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

async function clearLogs(): Promise<void> {
  try {
    const res = await rpc.request.clearLogs();
    if (!res.success) {
      showToast(res.message || 'Failed to clear logs', 'error');
      return;
    }
    lastLogRenderKey = '0::';
    const container = byId<HTMLElement>('logContainer');
    if (container) {
      container.innerHTML = '<div class="empty-state">Logs cleared.</div>';
    }
    showToast('Logs cleared', 'info');
  } catch (err: any) {
    showToast(`Failed to clear logs: ${err?.message || err}`, 'error');
  }
}

async function quitApp(): Promise<void> {
  const btn = byId<HTMLButtonElement>('quitAppBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Quitting...';
  }
  try {
    const res = await rpc.request.quitApp();
    if (!res.success) {
      showToast(res.message || 'Failed to quit app', 'error');
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Quit App';
      }
    }
  } catch (err: any) {
    showToast(`Failed to quit app: ${err?.message || err}`, 'error');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Quit App';
    }
  }
}

// ---------- Helpers ----------
function formatBytes(bytes: number): string {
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

function formatHandshake(epochSeconds: number | null): string {
  if (!epochSeconds) return 'Pending';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(epochSeconds));
  if (diff < 60) return `${diff}s ago`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m ago`;
}

// ---------- Event Wiring & Bootstrap ----------
function bindEvents(): void {
  initNavigation();

  document.querySelectorAll<HTMLButtonElement>('#modeSwitcher .mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode === 'wireguard' ? 'wireguard' : 'globalprotect';
      setMode(mode, true);
    });
  });

  byId<HTMLButtonElement>('activeOtherDisconnectBtn')?.addEventListener('click', () => {
    void handleDisconnect();
  });

  byId<HTMLSelectElement>('portalDropdown')?.addEventListener('change', onPortalSelectChange);
  byId<HTMLButtonElement>('managePortalsBtn')?.addEventListener('click', openPortalManager);

  const portalInput = byId<HTMLInputElement>('portal');
  portalInput?.addEventListener('input', syncPortalDropdownWithInput);

  byId<HTMLFormElement>('portalForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!gpConnecting && !isGpSessionActive(lastStatus)) {
      void startConnection();
    }
  });

  byId<HTMLButtonElement>('mainActionBtn')?.addEventListener('click', () => {
    if (isGpSessionActive(lastStatus)) {
      void handleDisconnect();
    } else if (!gpConnecting) {
      void startConnection();
    }
  });

  byId<HTMLFormElement>('promptForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitPrompt();
  });

  byId<HTMLSelectElement>('wgProfileDropdown')?.addEventListener('change', onWgSelectChange);
  byId<HTMLButtonElement>('manageWgBtn')?.addEventListener('click', openWgManager);

  byId<HTMLButtonElement>('wgMainActionBtn')?.addEventListener('click', () => {
    const selectedWgId = parseInt(byId<HTMLSelectElement>('wgProfileDropdown')?.value || '', 10);
    const sameWgActive =
      lastStatus?.mode === 'wireguard' &&
      lastStatus?.status === 'connected' &&
      lastStatus?.wgProfile &&
      (!Number.isFinite(selectedWgId) || selectedWgId === lastStatus.wgProfile.id);

    if (sameWgActive) {
      void handleDisconnect();
    } else {
      void startWgConnection();
    }
  });

  byId<HTMLButtonElement>('clearLogsBtn')?.addEventListener('click', () => {
    void clearLogs();
  });
  byId<HTMLButtonElement>('refreshToolsBtn')?.addEventListener('click', () => {
    void refreshTools();
  });
  byId<HTMLButtonElement>('quitAppBtn')?.addEventListener('click', () => {
    void quitApp();
  });

  // Portal Manager Modal
  byId<HTMLButtonElement>('closePortalManagerBtn')?.addEventListener('click', closePortalManager);
  byId<HTMLButtonElement>('portalFormResetBtn')?.addEventListener('click', resetPortalForm);
  byId<HTMLFormElement>('portalManagerForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void savePortalFromForm();
  });
  byId<HTMLElement>('portalList')?.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    const id = parseInt(btn.dataset.id || '', 10);
    if (!Number.isFinite(id)) return;
    if (btn.dataset.action === 'edit') {
      editPortal(id);
    } else if (btn.dataset.action === 'delete') {
      void handlePortalDeleteClick(id);
    }
  });

  // WireGuard Manager Modal
  byId<HTMLButtonElement>('closeWgManagerBtn')?.addEventListener('click', closeWgManager);
  byId<HTMLButtonElement>('wgFormResetBtn')?.addEventListener('click', resetWgForm);
  byId<HTMLInputElement>('wgFileInput')?.addEventListener('change', (event) => {
    void onWgFileSelected(event);
  });
  byId<HTMLFormElement>('wgManagerForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void importWgProfile();
  });
  const wgList = byId<HTMLElement>('wgProfileList');
  wgList?.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    const id = parseInt(btn.dataset.id || '', 10);
    if (!Number.isFinite(id)) return;

    switch (btn.dataset.action) {
      case 'rename':
        startWgRename(id);
        break;
      case 'save-rename':
        void submitWgRename(id);
        break;
      case 'cancel-rename':
        cancelWgRename();
        break;
      case 'delete':
        void handleWgDeleteClick(id);
        break;
    }
  });
  wgList?.addEventListener('keydown', (event) => {
    const input = (event.target as HTMLElement | null)?.closest<HTMLInputElement>('input[data-rename-input]');
    if (!input) return;
    const id = parseInt(input.dataset.renameInput || '', 10);
    if (!Number.isFinite(id)) return;

    if (event.key === 'Enter') {
      event.preventDefault();
      void submitWgRename(id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelWgRename();
    }
  });

  // Backdrop click & Escape close modals
  document.addEventListener('click', (event) => {
    if (event.target === byId<HTMLElement>('portalManagerModal')) closePortalManager();
    if (event.target === byId<HTMLElement>('wgManagerModal')) closeWgManager();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const portalModal = byId<HTMLElement>('portalManagerModal');
    if (portalModal && !portalModal.classList.contains('hidden')) {
      closePortalManager();
    }
    const wgModal = byId<HTMLElement>('wgManagerModal');
    if (wgModal && !wgModal.classList.contains('hidden')) {
      closeWgManager();
    }
  });
}

async function hydrateInitialState(): Promise<void> {
  try {
    const initial = await rpc.request.getInitialState();
    prefs = initial.prefs;
    savedPortals = initial.portals;
    savedWgProfiles = initial.wgProfiles;

    const dbPathEl = byId<HTMLElement>('dbPathValue');
    if (dbPathEl) dbPathEl.textContent = initial.dbPath || '-';

    const portalInput = byId<HTMLInputElement>('portal');
    if (portalInput && prefs.last_portal) {
      portalInput.value = prefs.last_portal;
    }

    renderRecent(prefs.recent_portals);
    renderPortalDropdown();
    renderWgDropdown();
    setMode(prefs.ui_mode, false);

    // Enable live pushes only after prefs and profile/portal lists are hydrated.
    hydrated = true;
    const toolsToApply = pendingTools ?? initial.tools;
    const statusToApply = pendingStatus ?? initial.status;
    pendingTools = null;
    pendingStatus = null;

    applyTools(toolsToApply);
    updateUI(statusToApply);
  } catch (err: any) {
    console.error('Failed to load initial state:', err);
    showToast(`Failed to initialize: ${err?.message || err}`, 'error');
    hydrated = true;
    if (pendingTools) {
      const tools = pendingTools;
      pendingTools = null;
      applyTools(tools);
    }
    if (pendingStatus) {
      const status = pendingStatus;
      pendingStatus = null;
      updateUI(status);
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  void hydrateInitialState();
});
