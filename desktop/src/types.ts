export interface UserProfile {
  id: number;
  username: string;
  role: 'admin' | 'member';
  enabled: boolean;
  points?: number;
  created_at: string;
}

export interface PointLedgerItem {
  id: number;
  session_id: string | null;
  entry_type: 'seed' | 'earn' | 'spend' | 'self_transfer' | string;
  delta_points: number;
  balance_after: number;
  delta_bytes: number;
  counterparty_user_id: number | null;
  memo: string;
  created_at: string;
}

export interface PointsSummary {
  user_id: number;
  username: string;
  points: number;
  points_per_gb: number;
  ledger: PointLedgerItem[];
}

export interface ProviderRuntimeState {
  active: boolean;
  starting: boolean;
  firewallActive: boolean;
  mystIdentity: string | null;
  publicKey?: string | null;
  endpoint?: string | null;
  upnpMapped?: boolean;
  activeSessions: number;
  sharedBytes: number;
  earnedPoints: number;
  lastError: string | null;
}

export interface VpnNode {
  id: string;
  name: string;
  region: string;
  country_flag: string;
  host: string;
  port: number;
  endpoint: string;
  subnet: string;
  is_local: boolean;
  enabled: boolean;
  node_type?: 'cloud_gateway' | 'p2p_provider' | string;
  provider_user_id?: number | null;
  public_key?: string | null;
  myst_identity?: string | null;
  rtt_ms?: number | null;
  bandwidth_up_mbps?: number | null;
  bandwidth_down_mbps?: number | null;
  packet_loss_pct?: number | null;
  last_heartbeat_at?: string | null;
  healthy?: boolean;
}

export interface ConnectSession {
  device_id: number;
  node_id: string;
  node_name: string;
  region: string;
  assigned_ip: string;
  dns: string;
  endpoint: string;
  server_public_key: string;
  allowed_ips: string;
  config: string;
}

export interface PersistedSettings {
  apiUrl: string;
  token: string | null;
  deviceUid: string;
  deviceName: string;
  selectedNodeId: string | null;
  launchAtStartup: boolean;
  autoConnect: boolean;
  tunnelMode: 'full' | 'split';
  clientPrivateKey?: string;
  clientPublicKey?: string;
  cachedUser?: UserProfile | null;
  cachedNodes?: VpnNode[];
  cachedSessions?: Record<string, ConnectSession>;
}

export interface TunnelRuntimeState {
  connected: boolean;
  connecting: boolean;
  assignedIp: string | null;
  nodeName: string | null;
  connectedAt: number | null;
  rxBytes: number;
  txBytes: number;
  rxSpeedBps: number;
  txSpeedBps: number;
  toolMissing: boolean;
  lastError: string | null;
  statusMessage?: string | null;
  platform?: string;
}

export interface MyDeviceItem {
  id: number;
  node_id: string;
  node_name?: string;
  node_region?: string;
  device_uid: string;
  device_name: string;
  platform: 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'other' | string;
  assigned_ip: string;
  mode: string;
  enabled: boolean;
  online?: boolean;
  handshake_ago_sec?: number | null;
  rx_bytes?: number;
  tx_bytes?: number;
  created_at?: string;
  updated_at?: string;
}

export interface AdminDeviceItem {
  id: number;
  username: string;
  node_id: string;
  node_name: string;
  device_name: string;
  platform: string;
  assigned_ip: string;
  mode: string;
  enabled: boolean;
  online: boolean;
  handshake_ago_sec: number | null;
  rx_bytes: number;
  tx_bytes: number;
}

export interface AdminInviteItem {
  id: number;
  code: string;
  memo: string;
  max_uses: number;
  used_count: number;
  created_at: string;
}

export interface OnboardingTunnelState {
  active: boolean;
  starting?: boolean;
  url: string | null;
  error?: string | null;
  source?: 'server' | 'relay';
}

export interface AdminOverview {
  users: UserProfile[];
  invites: AdminInviteItem[];
  nodes: VpnNode[];
  devices: AdminDeviceItem[];
  onboarding_tunnel?: OnboardingTunnelState;
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface AppUpdateState {
  status: UpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  progress: number;
  message: string | null;
  manualDownloadUrl: string | null;
}

declare global {
  interface Window {
    vpnDesktop?: {
      platform?: string;
      getSettings: () => Promise<PersistedSettings>;
      updateSettings: (patch: Partial<PersistedSettings>) => Promise<PersistedSettings>;
      getVpnState: () => Promise<TunnelRuntimeState>;
      minimizeWindow: () => Promise<void>;
      toggleMaximizeWindow: () => Promise<void>;
      closeWindow: () => Promise<void>;
      connectTunnel: (payload: {
        config: string;
        assignedIp: string;
        nodeName: string;
        nodeId?: string;
        isP2P?: boolean;
        apiUrl?: string;
        token?: string;
      }) => Promise<TunnelRuntimeState>;
      connectCachedTunnel: (payload: { nodeName: string }) => Promise<TunnelRuntimeState>;
      disconnectTunnel: () => Promise<TunnelRuntimeState>;
      saveConfFile: (payload: { filename: string; content: string }) => Promise<boolean>;
      measurePing: (payload: {
        host: string;
        apiUrl: string;
        isLocal: boolean;
      }) => Promise<number | null>;
      fetchPublicIp: (apiUrl: string) => Promise<string>;
      checkVpnConflicts: () => Promise<{ conflicts: string[]; hasWarp: boolean }>;
      disconnectWarp: () => Promise<boolean>;
      repairNetwork: () => Promise<boolean>;
      getUpdateState: () => Promise<AppUpdateState>;
      checkForUpdates: () => Promise<AppUpdateState>;
      installUpdate: () => Promise<void>;
      getRelayState: () => Promise<OnboardingTunnelState>;
      startRelay: () => Promise<OnboardingTunnelState>;
      stopRelay: () => Promise<OnboardingTunnelState>;
      httpRequest?: (payload: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number;
      }) => Promise<{
        ok: boolean;
        status: number;
        contentType: string;
        text: string;
        timeout?: boolean;
        error?: string;
      }>;
      getProviderState: () => Promise<ProviderRuntimeState>;
      startProviderMode: (payload: {
        apiUrl: string;
        token: string;
        nodeId?: string;
        nodeName?: string;
        customEndpoint?: string;
        listenPort?: number;
      }) => Promise<ProviderRuntimeState>;
      stopProviderMode: () => Promise<ProviderRuntimeState>;
      connectMystP2P: (payload: {
        providerId: string;
        nodeName: string;
        consumerId?: string;
      }) => Promise<TunnelRuntimeState>;
      disconnectMystP2P: () => Promise<TunnelRuntimeState>;
      onStateChange: (cb: (state: TunnelRuntimeState) => void) => () => void;
      onUpdateStateChange: (cb: (state: AppUpdateState) => void) => () => void;
      onRelayStateChange: (cb: (state: OnboardingTunnelState) => void) => () => void;
      onProviderStateChange: (cb: (state: ProviderRuntimeState) => void) => () => void;
      onTrayQuickConnect: (cb: () => void) => () => void;
    };
  }
}
