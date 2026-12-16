import type { RPCSchema } from 'electrobun/bun';
import type { WGStats, WGToolsStatus } from '../bun/wireguard';

export type VPNMode = 'globalprotect' | 'wireguard';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

export interface Portal {
  id: number;
  name: string;
  url: string;
}

export interface WGProfileSummary {
  id: number;
  name: string;
  interface_name: string;
  address: string | null;
  endpoint: string | null;
  dns: string | null;
  created_at?: string;
}

export interface Prompt {
  text: string;
  type: 'text' | 'password';
}

export type LogLevel = 'info' | 'error' | 'warning' | 'success';

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
}

export interface VpnStatusSnapshot {
  connected: boolean;
  status: ConnectionStatus;
  mode: VPNMode | null;
  portal: string | null;
  wgProfile: WGProfileSummary | null;
  wgStats: WGStats | null;
  prompt: Prompt | null;
  log: LogEntry[];
}

export interface ToolsStatus {
  installed: boolean;
  gpclient: boolean;
  openconnect: boolean;
  sudo_ok: boolean;
  globalprotect: {
    installed: boolean;
    gpclient: boolean;
    openconnect: boolean;
    sudo_ok: boolean;
  };
  wireguard: WGToolsStatus;
}

export type AppPrefKey =
  | 'ui_mode'
  | 'last_portal'
  | 'recent_portals'
  | 'last_wg_profile_id';

export interface AppPrefs {
  ui_mode: VPNMode;
  last_portal: string;
  recent_portals: string[];
  last_wg_profile_id: string;
}

export interface InitialState {
  status: VpnStatusSnapshot;
  tools: ToolsStatus;
  portals: Portal[];
  wgProfiles: WGProfileSummary[];
  prefs: AppPrefs;
  dbPath: string;
}

export type RpcResult<T = Record<string, never>> =
  | ({ success: true } & T)
  | { success: false; message: string; code?: number };

export type GpConnectRPC = {
  bun: RPCSchema<{
    requests: {
      getInitialState: { params: undefined; response: InitialState };
      checkTools: { params: undefined; response: ToolsStatus };
      listPortals: { params: undefined; response: RpcResult<{ portals: Portal[] }> };
      createPortal: {
        params: { name?: string; url: string };
        response: RpcResult<{ portal: Portal }>;
      };
      updatePortal: {
        params: { id: number; name?: string; url: string };
        response: RpcResult<{ portal: Portal }>;
      };
      deletePortal: { params: { id: number }; response: RpcResult };
      listWgProfiles: {
        params: undefined;
        response: RpcResult<{ profiles: WGProfileSummary[] }>;
      };
      importWgProfile: {
        params: { name?: string; config: string; filename?: string };
        response: RpcResult<{ profile: WGProfileSummary }>;
      };
      renameWgProfile: {
        params: { id: number; name: string };
        response: RpcResult<{ profile: WGProfileSummary }>;
      };
      deleteWgProfile: { params: { id: number }; response: RpcResult };
      connectGlobalProtect: {
        params: { portal: string };
        response: RpcResult<{ message: string; portal: string }>;
      };
      respondPrompt: { params: { value: string }; response: RpcResult };
      connectWireGuard: {
        params: { id: number };
        response: RpcResult<{ profile: WGProfileSummary }>;
      };
      disconnect: { params: undefined; response: RpcResult };
      clearLogs: { params: undefined; response: RpcResult };
      setPref: {
        params: { key: AppPrefKey; value: string };
        response: RpcResult<{ prefs: AppPrefs }>;
      };
      quitApp: { params: undefined; response: RpcResult };
    };
    messages: {};
  }>;
  webview: RPCSchema<{
    requests: {};
    messages: {
      statusChanged: VpnStatusSnapshot;
      toolsChanged: ToolsStatus;
    };
  }>;
};
