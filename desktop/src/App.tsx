import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  apiClient,
  ApiError,
  clearInternalGatewayPreference,
  hintPreferInternalGateway,
  normalizeServerUrl,
} from './api';
import AnimatedContent from './components/AnimatedContent';
import Aurora from './components/Aurora';
import CountUp from './components/CountUp';
import DecryptedText from './components/DecryptedText';
import ElectricLogo from './components/ElectricLogo';
import ShinyText from './components/ShinyText';
import SpotlightCard from './components/SpotlightCard';
import SpringNav from './components/SpringNav';
import StarBorder from './components/StarBorder';
import Stepper, { Step } from './components/Stepper';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BrandShieldLogo,
  CheckIcon,
  ChevronRightIcon,
  ConsoleIcon,
  CopyIcon,
  DevicesIcon,
  DownloadFileIcon,
  GlobeIcon,
  RefreshIcon,
  RegionCodeBadge,
  ShieldCheckIcon,
  SignalBars,
  SlidersIcon,
  WinCloseIcon,
  WinMaxIcon,
  WinMinIcon,
} from './icons';

const POWER_ELECTRIC_SVG = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><path d="M91 34 A38 38 0 1 1 37 34" fill="none" stroke="#fff" stroke-width="11" stroke-linecap="round"/><line x1="64" y1="18" x2="64" y2="58" stroke="#fff" stroke-width="11" stroke-linecap="round"/></svg>'
)}`;
import {
  AdminOverview,
  AppUpdateState,
  ConnectSession,
  MyDeviceItem,
  OnboardingTunnelState,
  PersistedSettings,
  PointsSummary,
  ProviderRuntimeState,
  TunnelRuntimeState,
  UserProfile,
  VpnNode,
} from './types';

function formatPlatformMeta(platform: string, deviceName: string): { label: string; group: 'macos' | 'windows' | 'linux' | 'mobile' | 'other' } {
  const p = (platform || '').toLowerCase();
  const n = (deviceName || '').toLowerCase();
  if (p === 'macos' || n.includes('macbook') || n.includes('imac') || n.includes('mac')) {
    return { label: 'macOS', group: 'macos' };
  }
  if (p === 'windows' || n.includes('desktop-') || n.includes('win')) {
    return { label: 'Windows', group: 'windows' };
  }
  if (p === 'linux' || n.includes('ubuntu') || n.includes('debian') || n.includes('linux')) {
    return { label: 'Linux', group: 'linux' };
  }
  if (p === 'ios' || n.includes('iphone') || n.includes('ipad')) {
    return { label: 'iOS', group: 'mobile' };
  }
  if (p === 'android') {
    return { label: 'Android', group: 'mobile' };
  }
  return { label: '기타', group: 'other' };
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${Math.round(bytes || 0)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bps: number): string {
  if (!bps || bps < 1024) return `${Math.round(bps || 0)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatDuration(sec: number): string {
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(Math.floor(sec % 60)).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function normalizedIsUnreachableHint(msg: string): boolean {
  return msg.includes('서버') || msg.includes('초과') || msg.includes('10.77.0.1');
}

const SwitchToggle: React.FC<{ checked: boolean; onChange: (next: boolean) => void }> = ({
  checked,
  onChange,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    className={`switch ${checked ? 'on' : ''}`}
    onClick={() => onChange(!checked)}
  >
    <span className="switch-knob" />
  </button>
);

const FALLBACK_HOME_NODE: VpnNode = {
  id: 'kr-home-1',
  name: '대한민국 · 3004 본사',
  region: 'KR',
  country_flag: 'KR',
  host: '10.77.0.1',
  port: 51820,
  endpoint: 'Direct WireGuard Tunnel',
  subnet: '10.77.0.0/24',
  is_local: true,
  enabled: true,
};

function decodeOfflineUserFromToken(token: string | null | undefined): UserProfile | null {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(pad)) as {
      sub?: number | string;
      username?: string;
      role?: string;
      exp?: number;
    };
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
      return null;
    }
    return {
      id: Number(payload.sub) || 1,
      username: typeof payload.username === 'string' && payload.username ? payload.username : '내 계정',
      role: payload.role === 'admin' ? 'admin' : 'member',
      enabled: true,
      created_at: '',
    };
  } catch {
    return null;
  }
}

export const App: React.FC = () => {
  const [booting, setBooting] = useState(true);
  const [settings, setSettings] = useState<PersistedSettings>({
    apiUrl: 'https://dvpn3004.tailbaa1a1.ts.net',
    token: null,
    deviceUid: 'desk-local',
    deviceName: '3004-Desktop',
    selectedNodeId: null,
    launchAtStartup: false,
    autoConnect: true,
    tunnelMode: 'full',
  });

  const [user, setUser] = useState<UserProfile | null>(null);
  const [nav, setNav] = useState<'connect' | 'devices' | 'servers' | 'settings' | 'admin'>('connect');
  const [myDevices, setMyDevices] = useState<MyDeviceItem[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [deviceFilter, setDeviceFilter] = useState<'all' | 'macos' | 'windows' | 'linux' | 'mobile'>('all');
  const [busyMyDeviceId, setBusyMyDeviceId] = useState<number | null>(null);
  const [busyUserId, setBusyUserId] = useState<number | null>(null);

  const [onboardStep, setOnboardStep] = useState(1);
  const [pendingAuth, setPendingAuth] = useState<{
    apiUrl: string;
    token: string;
    user: UserProfile;
  } | null>(null);
  const [urlInput, setUrlInput] = useState('https://dvpn3004.tailbaa1a1.ts.net');
  const [authTab, setAuthTab] = useState<'login' | 'register'>('login');
  const [bootstrapMode, setBootstrapMode] = useState(false);
  const [serverOnline, setServerOnline] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeBanner, setProbeBanner] = useState<{
    kind: 'checking' | 'ok' | 'err';
    text: string;
  } | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const [nodes, setNodes] = useState<VpnNode[]>([]);
  const [pings, setPings] = useState<Record<string, number | null>>({});
  const [publicIp, setPublicIp] = useState('—');
  const [session, setSession] = useState<ConnectSession | null>(null);
  const [vpnState, setVpnState] = useState<TunnelRuntimeState>({
    connected: false,
    connecting: false,
    assignedIp: null,
    nodeName: null,
    connectedAt: null,
    rxBytes: 0,
    txBytes: 0,
    rxSpeedBps: 0,
    txSpeedBps: 0,
    toolMissing: false,
    lastError: null,
  });
  const [speedHistory, setSpeedHistory] = useState<number[]>(Array(28).fill(0));
  const [uptimeSec, setUptimeSec] = useState(0);
  const autoConnectDone = useRef(false);

  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [savingPw, setSavingPw] = useState(false);
  const [ipRefreshing, setIpRefreshing] = useState(false);
  const [pingingNodes, setPingingNodes] = useState(false);
  const [adminRefreshing, setAdminRefreshing] = useState(false);
  const [issuingInvite, setIssuingInvite] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [busyDeviceId, setBusyDeviceId] = useState<number | null>(null);
  const [updateState, setUpdateState] = useState<AppUpdateState>({
    status: 'idle',
    currentVersion: '1.5.8',
    availableVersion: null,
    progress: 0,
    message: null,
    manualDownloadUrl: null,
  });
  const [relayState, setRelayState] = useState<OnboardingTunnelState>({
    active: false,
    starting: false,
    url: null,
  });
  const [togglingRelay, setTogglingRelay] = useState(false);

  const [pointsSummary, setPointsSummary] = useState<PointsSummary | null>(null);
  const [pointsModalOpen, setPointsModalOpen] = useState(false);
  const [pointsLoading, setPointsLoading] = useState(false);
  const [pointsEditTarget, setPointsEditTarget] = useState<UserProfile | null>(null);
  const [pointsEditMode, setPointsEditMode] = useState<'set' | 'adjust'>('set');
  const [pointsEditAmount, setPointsEditAmount] = useState('');
  const [pointsEditReason, setPointsEditReason] = useState('');
  const [pointsEditSaving, setPointsEditSaving] = useState(false);
  const [homeRole, setHomeRole] = useState<'consumer' | 'provider'>('consumer');
  const [providerEndpointInput, setProviderEndpointInput] = useState('');
  const [showAdvancedEndpoint, setShowAdvancedEndpoint] = useState(false);
  const [providerStartedAt, setProviderStartedAt] = useState<number | null>(null);
  const [providerUptimeSec, setProviderUptimeSec] = useState(0);
  const [baselineIp, setBaselineIp] = useState<string | null>(null);
  const [providerState, setProviderState] = useState<ProviderRuntimeState>({
    active: false,
    starting: false,
    firewallActive: false,
    mystIdentity: null,
    publicKey: null,
    endpoint: null,
    upnpMapped: false,
    activeSessions: 0,
    sharedBytes: 0,
    earnedPoints: 0,
    lastError: null,
  });

  useEffect(() => {
    const bridge = window.vpnDesktop;
    if (!bridge?.getProviderState || !bridge?.onProviderStateChange) return;
    void bridge.getProviderState().then((s) => {
      setProviderState(s);
      if (s.active) {
        setHomeRole('provider');
        setProviderStartedAt((prev) => prev ?? Date.now());
      }
    }).catch(() => undefined);
    return bridge.onProviderStateChange((next) => {
      setProviderState(next);
      if (next.active) {
        setProviderStartedAt((prev) => prev ?? Date.now());
      } else {
        setProviderStartedAt(null);
      }
    });
  }, []);

  useEffect(() => {
    const bridge = window.vpnDesktop;
    if (!bridge?.getUpdateState || !bridge?.onUpdateStateChange) return;
    void bridge.getUpdateState().then((s) => setUpdateState(s)).catch(() => undefined);
    return bridge.onUpdateStateChange((next) => setUpdateState(next));
  }, []);

  useEffect(() => {
    const bridge = window.vpnDesktop;
    if (!bridge?.getRelayState || !bridge?.onRelayStateChange) return;
    void bridge.getRelayState().then((s) => setRelayState(s)).catch(() => undefined);
    return bridge.onRelayStateChange((next) => setRelayState(next));
  }, []);

  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [inviteMemo, setInviteMemo] = useState('');
  const [nodeModalOpen, setNodeModalOpen] = useState(false);
  const [newNodeForm, setNewNodeForm] = useState({
    id: '',
    name: '',
    region: 'JP',
    country_flag: 'JP',
    endpoint: '',
    subnet: '10.78.0.0/24',
    server_ip: '10.78.0.1',
    agent_url: '',
    agent_secret: '',
  });

  const isMac =
    (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.userAgent)) ||
    (window.vpnDesktop?.platform || vpnState.platform) === 'darwin';

  const patchSettings = useCallback(async (patch: Partial<PersistedSettings>) => {
    if (window.vpnDesktop) {
      const updated = await window.vpnDesktop.updateSettings(patch);
      setSettings(updated);
      return updated;
    }
    setSettings((prev) => ({ ...prev, ...patch }));
    return null;
  }, []);

  const refreshPublicIp = useCallback(
    async (apiUrl: string, manual = false) => {
      setIpRefreshing(true);
      try {
        if (window.vpnDesktop) {
          const ip = await window.vpnDesktop.fetchPublicIp(apiUrl);
          setPublicIp(ip);
        } else {
          const res = await fetch('https://api.ipify.org?format=json');
          const data = await res.json();
          setPublicIp(data.ip);
        }
        if (manual) showToast('공인 IP 정보가 갱신되었습니다.');
      } catch {
        setPublicIp('조회 실패');
      } finally {
        setTimeout(() => setIpRefreshing(false), 350);
      }
    },
    [showToast]
  );

  const refreshPoints = useCallback(
    async (apiUrl: string, token: string, silent = true) => {
      if (!silent) setPointsLoading(true);
      try {
        const data = await apiClient.getPointsSummary(apiUrl, token, 30);
        setPointsSummary(data);
        setUser((prev) => (prev ? { ...prev, points: data.points } : prev));
      } catch {
      } finally {
        if (!silent) setPointsLoading(false);
      }
    },
    []
  );

  const handleToggleProvider = useCallback(
    async (next: boolean) => {
      const bridge = window.vpnDesktop;
      if (!bridge?.startProviderMode || !bridge?.stopProviderMode) {
        showToast('데스크톱 앱 환경에서만 공유 모드를 제어할 수 있습니다.');
        return;
      }
      if (!settings.token) return;
      if (next) {
        if (vpnState.connected || vpnState.connecting) {
          showToast('VPN에 연결된 상태에서는 공유 모드를 켤 수 없습니다. 먼저 연결을 해제해 주세요.');
          return;
        }
        const res = await bridge.startProviderMode({
          apiUrl: settings.apiUrl,
          token: settings.token,
          nodeId: `p2p-${settings.deviceUid.slice(0, 10)}`,
          nodeName: `${settings.deviceName} (P2P)`,
          customEndpoint: providerEndpointInput.trim() || undefined,
        });
        setProviderState(res);
        if (res.active) {
          showToast('WireGuard P2P 공유 모드가 활성화되었습니다. (NAT·방화벽 가드 적용됨)');
          void refreshPoints(settings.apiUrl, settings.token, true);
        } else if (res.lastError) {
          showToast(res.lastError);
        }
      } else {
        const res = await bridge.stopProviderMode();
        setProviderState(res);
        showToast('Provider 공유 모드를 종료하고 NAT·방화벽 규칙을 원복했습니다.');
        void refreshPoints(settings.apiUrl, settings.token, true);
      }
    },
    [
      providerEndpointInput,
      refreshPoints,
      settings.apiUrl,
      settings.deviceName,
      settings.deviceUid,
      settings.token,
      showToast,
      vpnState.connected,
      vpnState.connecting,
    ]
  );

  const probeHealth = useCallback(
    async (targetUrl: string, quiet = false): Promise<boolean> => {
      setProbing(true);
      setAuthError(null);
      if (!quiet) {
        setProbeBanner({ kind: 'checking', text: '서버 응답을 확인하는 중입니다...' });
      }
      try {
        const h = await apiClient.checkHealth(targetUrl);
        setServerOnline(true);
        setBootstrapMode(Boolean(h.bootstrap_required));
        setUrlInput(h.normalizedUrl);
        await patchSettings({ apiUrl: h.normalizedUrl });
        setProbeBanner({
          kind: 'ok',
          text: `연결 확인됨 · 응답 시간 ${h.rttMs} ms`,
        });
        if (!user && settings.token) {
          try {
            const me = await apiClient.getMe(h.normalizedUrl, settings.token);
            setUser(me.user);
          } catch (err) {
            if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
              await patchSettings({ token: null });
            }
          }
        }
        return true;
      } catch (err) {
        setServerOnline(false);
        const msg = err instanceof Error ? err.message : String(err);
        setProbeBanner({ kind: 'err', text: msg });
        return false;
      } finally {
        setProbing(false);
      }
    },
    [patchSettings]
  );

  useEffect(() => {
    (async () => {
      let loaded = settings;
      let initialVpnState: TunnelRuntimeState | null = null;
      if (window.vpnDesktop) {
        loaded = await window.vpnDesktop.getSettings();
        initialVpnState = await window.vpnDesktop.getVpnState();
        setVpnState(initialVpnState);
        if (initialVpnState.connected) {
          hintPreferInternalGateway();
        }
      }
      setSettings(loaded);
      setUrlInput(loaded.apiUrl);

      if (loaded.token) {
        const offlineUser = loaded.cachedUser || decodeOfflineUserFromToken(loaded.token);
        const initialNodes =
          loaded.cachedNodes && loaded.cachedNodes.length > 0
            ? loaded.cachedNodes
            : [FALLBACK_HOME_NODE];
        if (offlineUser) {
          setUser(offlineUser);
          setNodes(initialNodes);
          setBooting(false);
        }

        try {
          const me = await apiClient.getMe(loaded.apiUrl, loaded.token);
          setUser(me.user);
          setServerOnline(true);
          await patchSettings({ cachedUser: me.user });
        } catch (err) {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            await patchSettings({ token: null, cachedUser: null });
            setUser(null);
          } else if (!offlineUser) {
            setProbeBanner({
              kind: 'err',
              text: '일시적으로 서버에 연결할 수 없습니다. 네트워크 확인 후 [연결 확인]을 눌러 주세요.',
            });
          }
        }
        setBooting(false);
        return;
      }

      await probeHealth(loaded.apiUrl, true);
      setBooting(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [vpnConflicts, setVpnConflicts] = useState<string[]>([]);
  const [hasWarpConflict, setHasWarpConflict] = useState(false);
  const [clearingWarp, setClearingWarp] = useState(false);

  const checkConflicts = useCallback(async () => {
    if (!window.vpnDesktop?.checkVpnConflicts) return;
    try {
      const res = await window.vpnDesktop.checkVpnConflicts();
      setVpnConflicts(res.conflicts || []);
      setHasWarpConflict(Boolean(res.hasWarp));
    } catch {
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    void checkConflicts();
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void checkConflicts();
    }, 15000);
    const onFocus = () => void checkConflicts();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [user, vpnState.connected, checkConflicts]);

  useEffect(() => {
    if (!window.vpnDesktop) return;
    return window.vpnDesktop.onStateChange((s) => {
      setVpnState(s);
      setSpeedHistory((prev) => [...prev.slice(1), Math.round((s.rxSpeedBps || 0) / 1024)]);
    });
  }, []);

  useEffect(() => {
    if (!vpnState.connected && /^\d+\.\d+\.\d+\.\d+$/.test(publicIp)) {
      setBaselineIp(publicIp);
    }
  }, [publicIp, vpnState.connected]);

  useEffect(() => {
    const id = setInterval(() => {
      if (vpnState.connected && vpnState.connectedAt) {
        setUptimeSec(Math.floor((Date.now() - vpnState.connectedAt) / 1000));
      } else {
        setUptimeSec(0);
      }
      if (providerState.active && providerStartedAt) {
        setProviderUptimeSec(Math.floor((Date.now() - providerStartedAt) / 1000));
      } else {
        setProviderUptimeSec(0);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [vpnState.connected, vpnState.connectedAt, providerState.active, providerStartedAt]);

  const visibleNodes = useMemo(() => {
    const filtered = nodes.filter(
      (n) => !(n.endpoint === '127.0.0.1:51820' && n.node_type !== 'p2p_provider')
    );
    return [...filtered].sort((a, b) => {
      const aP2P = a.node_type === 'p2p_provider' ? 1 : 0;
      const bP2P = b.node_type === 'p2p_provider' ? 1 : 0;
      if (aP2P !== bP2P) return bP2P - aP2P;
      const aMine = user && a.provider_user_id === user.id ? 1 : 0;
      const bMine = user && b.provider_user_id === user.id ? 1 : 0;
      if (aMine !== bMine) return aMine - bMine;
      return (a.rtt_ms ?? 9999) - (b.rtt_ms ?? 9999);
    });
  }, [nodes, user]);

  const onlineP2PCount = useMemo(
    () => visibleNodes.filter((n) => n.node_type === 'p2p_provider').length,
    [visibleNodes]
  );

  const selectedNode = useMemo(() => {
    const explicit = visibleNodes.find((n) => n.id === settings.selectedNodeId);
    if (explicit) return explicit;
    const otherP2P = visibleNodes.find(
      (n) => n.node_type === 'p2p_provider' && (!user || n.provider_user_id !== user.id)
    );
    return otherP2P || visibleNodes[0] || null;
  }, [visibleNodes, settings.selectedNodeId, user]);

  useEffect(() => {
    if (!user || !window.vpnDesktop || nodes.length === 0) return;
    let inFlight = false;
    const tickPing = async () => {
      if (inFlight || document.hidden || vpnState.connecting || !window.vpnDesktop) return;
      inFlight = true;
      try {
        const targets = nav === 'servers' ? nodes : selectedNode ? [selectedNode] : [];
        for (const n of targets) {
          const ms = await window.vpnDesktop.measurePing({
            host: n.host,
            apiUrl: settings.apiUrl,
            isLocal: n.is_local,
          });
          setPings((prev) => (prev[n.id] === ms ? prev : { ...prev, [n.id]: ms }));
        }
      } catch {
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void tickPing(), 5000);
    return () => window.clearInterval(timer);
  }, [user, nav, nodes, selectedNode, settings.apiUrl, vpnState.connecting, vpnState.connected]);

  const loadNodesAndPings = useCallback(
    async (apiUrl: string, token: string, manual = false) => {
      setPingingNodes(true);
      try {
        const list = await apiClient.listNodes(apiUrl, token);
        setNodes(list);
        await patchSettings({
          cachedNodes: list,
          ...(list.length > 0 && !settings.selectedNodeId ? { selectedNodeId: list[0].id } : {}),
        });
        for (const n of list) {
          if (window.vpnDesktop) {
            const ms = await window.vpnDesktop.measurePing({
              host: n.host,
              apiUrl,
              isLocal: n.is_local,
            });
            setPings((prev) => ({ ...prev, [n.id]: ms }));
          }
        }
        if (manual) showToast('전체 노드 지연시간 측정이 완료되었습니다.');
      } catch (err) {
        if (manual) {
          showToast(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setTimeout(() => setPingingNodes(false), 300);
      }
    },
    [patchSettings, settings.selectedNodeId, showToast]
  );

  useEffect(() => {
    if (!user || !settings.token) return;
    const refreshSilently = async () => {
      if (document.hidden || !settings.token) return;
      try {
        const list = await apiClient.listNodes(settings.apiUrl, settings.token);
        setNodes(list);
      } catch {
      }
    };
    const timer = window.setInterval(() => {
      if (nav === 'servers' || visibleNodes.length === 0) {
        void refreshSilently();
      }
    }, 8000);
    return () => window.clearInterval(timer);
  }, [user, settings.apiUrl, settings.token, nav, visibleNodes.length]);

  useEffect(() => {
    if (!user || !settings.token) return;
    const t = window.setTimeout(() => {
      if (settings.token) {
        void apiClient.listNodes(settings.apiUrl, settings.token).then(setNodes).catch(() => undefined);
      }
    }, 1500);
    return () => window.clearTimeout(t);
  }, [providerState.active, user, settings.apiUrl, settings.token]);

  const handleConnect = useCallback(
    async (overrideNode?: VpnNode) => {
      const target = overrideNode || selectedNode;
      if (!settings.token) return;
      if (!target) {
        showToast('현재 온라인 P2P 노드가 없습니다. 상대 PC에서 [내 IP 공유]를 먼저 켜주세요.');
        setNav('servers');
        return;
      }
      if (providerState.active || providerState.starting) {
        showToast('Provider 공유 모드가 켜져 있습니다. 먼저 공유 모드를 끄고 연결해 주세요.');
        return;
      }
      const isP2PNode = target.node_type === 'p2p_provider';
      try {
        const osPlat = isMac
          ? 'macos'
          : vpnState.platform === 'win32'
          ? 'windows'
          : vpnState.platform === 'linux'
          ? 'linux'
          : 'other';

        let issued: ConnectSession | null = null;
        try {
          const hasLocalCache = Boolean(settings.cachedSessions?.[target.id]);
          const rawIssued = await apiClient.connect(
            settings.apiUrl,
            settings.token,
            {
              node_id: target.id,
              device_uid: settings.deviceUid,
              device_name: settings.deviceName,
              platform: osPlat,
              mode: settings.tunnelMode,
              ...(settings.clientPublicKey ? { client_public_key: settings.clientPublicKey } : {}),
            },
            hasLocalCache ? 3200 : 8000
          );
          const resolvedConfig =
            settings.clientPrivateKey && rawIssued.config.includes('<CLIENT_LOCAL_PRIVATE_KEY>')
              ? rawIssued.config.replace('<CLIENT_LOCAL_PRIVATE_KEY>', settings.clientPrivateKey)
              : rawIssued.config;
          issued = { ...rawIssued, config: resolvedConfig };
          setSession(issued);
          await patchSettings({
            cachedSessions: {
              ...(settings.cachedSessions || {}),
              [target.id]: issued,
            },
          });
        } catch (apiErr) {
          if (apiErr instanceof ApiError && apiErr.status > 0) {
            throw apiErr;
          }
          const savedSession = settings.cachedSessions?.[target.id];
          if (savedSession) {
            issued = savedSession;
            setSession(savedSession);
          }
        }

        if (window.vpnDesktop) {
          const preCheck = await window.vpnDesktop.checkVpnConflicts?.().catch(() => null);
          if (preCheck && preCheck.conflicts.length > 0) {
            if (preCheck.hasWarp) {
              showToast('Cloudflare WARP가 감지되어 자동 해제 후 3004 dVPN에 연결합니다.');
            } else {
              showToast(`다른 VPN(${preCheck.conflicts.join(', ')})이 켜져 있어 충돌할 수 있습니다.`);
            }
          }
          if (issued) {
            await window.vpnDesktop.connectTunnel({
              config: issued.config,
              assignedIp: issued.assigned_ip,
              nodeName: issued.node_name,
              nodeId: target.id,
              isP2P: isP2PNode,
              apiUrl: settings.apiUrl,
              token: settings.token || undefined,
            });
          } else {
            await window.vpnDesktop.connectCachedTunnel({
              nodeName: target.name,
            });
          }
        }

        if (!isP2PNode) {
          hintPreferInternalGateway();
        }
        void checkConflicts();
        const tk = settings.token;
        setTimeout(() => {
          void refreshPublicIp(settings.apiUrl);
          if (tk) {
            void apiClient
              .getMe(settings.apiUrl, tk)
              .then(async (me) => {
                setUser(me.user);
                await patchSettings({ cachedUser: me.user });
              })
              .catch(() => undefined);
            void loadNodesAndPings(settings.apiUrl, tk);
          }
        }, 900);
        setTimeout(() => {
          void refreshPublicIp(settings.apiUrl);
        }, 2800);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [
      checkConflicts,
      isMac,
      loadNodesAndPings,
      patchSettings,
      providerState.active,
      providerState.starting,
      refreshPoints,
      refreshPublicIp,
      selectedNode,
      settings.apiUrl,
      settings.cachedSessions,
      settings.clientPrivateKey,
      settings.clientPublicKey,
      settings.deviceName,
      settings.deviceUid,
      settings.token,
      settings.tunnelMode,
      showToast,
      vpnState.platform,
    ]
  );

  useEffect(() => {
    if (!window.vpnDesktop) return;
    return window.vpnDesktop.onTrayQuickConnect(() => {
      if (!vpnState.connected && user && selectedNode) {
        void handleConnect(selectedNode);
      }
    });
  }, [handleConnect, selectedNode, user, vpnState.connected]);

  useEffect(() => {
    if (!user || !settings.token) return;
    void refreshPublicIp(settings.apiUrl);
    void loadNodesAndPings(settings.apiUrl, settings.token);
    void refreshPoints(settings.apiUrl, settings.token, true);
  }, [loadNodesAndPings, refreshPoints, refreshPublicIp, settings.apiUrl, settings.token, user]);

  useEffect(() => {
    if (!user || !settings.token) return;
    if (!vpnState.connected && !providerState.active) return;
    const timer = setInterval(() => {
      void refreshPoints(settings.apiUrl, settings.token!, true);
    }, 15_000);
    return () => clearInterval(timer);
  }, [providerState.active, refreshPoints, settings.apiUrl, settings.token, user, vpnState.connected]);

  useEffect(() => {
    if (
      user &&
      nodes.length > 0 &&
      settings.autoConnect &&
      !vpnState.connected &&
      !autoConnectDone.current
    ) {
      autoConnectDone.current = true;
      void handleConnect(nodes.find((n) => n.id === settings.selectedNodeId) || nodes[0]);
    }
  }, [handleConnect, nodes, settings.autoConnect, settings.selectedNodeId, user, vpnState.connected]);

  const handleDisconnect = async () => {
    clearInternalGatewayPreference();
    if (window.vpnDesktop) {
      await window.vpnDesktop.disconnectTunnel();
    }
    if (settings.token) {
      void refreshPoints(settings.apiUrl, settings.token, true);
    }
    setTimeout(() => refreshPublicIp(settings.apiUrl), 1200);
  };

  const isValidUsername = (u: string): boolean => /^[a-zA-Z0-9_-]{3,32}$/.test(u.trim());

  const getUsernameError = (u: string): string | null => {
    const trimmed = u.trim();
    if (!trimmed) return '아이디를 입력해 주세요.';
    if (trimmed.length < 3 || trimmed.length > 32) return '아이디는 3~32자로 입력해 주세요.';
    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      return '아이디는 영문, 숫자, 밑줄(_), 하이픈(-)만 사용할 수 있습니다.';
    }
    return null;
  };

  const isStrongPassword = (pw: string): boolean =>
    pw.length >= 10 && /[A-Za-z]/.test(pw) && /\d/.test(pw);

  const getPasswordError = (pw: string): string | null => {
    if (!pw) return '비밀번호를 입력해 주세요.';
    if (pw.length < 10) return '비밀번호는 10자 이상이어야 합니다.';
    if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
      return '비밀번호에 영문과 숫자를 모두 포함해 주세요.';
    }
    return null;
  };

  const runStep2Auth = async (): Promise<boolean> => {
    const isSignup = bootstrapMode || authTab === 'register';
    let hasFieldError = false;

    if (isSignup) {
      const uErr = getUsernameError(username);
      setUsernameError(uErr);
      if (uErr) hasFieldError = true;

      const pErr = getPasswordError(password);
      setPasswordError(pErr);
      if (pErr) hasFieldError = true;

      if (!bootstrapMode && authTab === 'register') {
        const iErr = !inviteCode.trim() ? '관리자에게 받은 초대코드를 입력해 주세요.' : null;
        setInviteError(iErr);
        if (iErr) hasFieldError = true;
      } else {
        setInviteError(null);
      }
    } else {
      const uErr = !username.trim() ? '아이디를 입력해 주세요.' : null;
      const pErr = !password ? '비밀번호를 입력해 주세요.' : null;
      setUsernameError(uErr);
      setPasswordError(pErr);
      setInviteError(null);
      if (uErr || pErr) hasFieldError = true;
    }

    if (hasFieldError) {
      setAuthError(null);
      return false;
    }
    if (isSignup && (!isValidUsername(username) || !isStrongPassword(password))) {
      return false;
    }
    setAuthBusy(true);
    setAuthError(null);
    try {
      const normalized = normalizeServerUrl(urlInput);
      setUrlInput(normalized);
      const resp = bootstrapMode
        ? await apiClient.bootstrap(normalized, username.trim(), password)
        : authTab === 'register'
        ? await apiClient.register(normalized, username.trim(), password, inviteCode.trim())
        : await apiClient.login(normalized, username.trim(), password);

      setServerOnline(true);
      setPendingAuth({ apiUrl: normalized, token: resp.access_token, user: resp.user });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAuthError(msg);
      if (normalizedIsUnreachableHint(msg)) {
        setOnboardStep(1);
      }
      return false;
    } finally {
      setAuthBusy(false);
    }
  };

  const handleOnboardingNext = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (onboardStep === 1) {
      const ok = serverOnline ? true : await probeHealth(urlInput, false);
      if (ok) setOnboardStep(2);
      return;
    }
    if (onboardStep === 2) {
      const ok = await runStep2Auth();
      if (ok) setOnboardStep(3);
      return;
    }
    if (onboardStep === 3 && pendingAuth) {
      await patchSettings({
        apiUrl: pendingAuth.apiUrl,
        token: pendingAuth.token,
        cachedUser: pendingAuth.user,
      });
      setUser(pendingAuth.user);
      setPendingAuth(null);
      setOnboardStep(1);
    }
  };

  const handleLogout = async () => {
    clearInternalGatewayPreference();
    if (vpnState.connected && window.vpnDesktop) {
      await window.vpnDesktop.disconnectTunnel().catch(() => undefined);
    }
    await patchSettings({ token: null, cachedUser: null });
    setUser(null);
    setPendingAuth(null);
    setOnboardStep(1);
    autoConnectDone.current = false;
  };

  const loadAdminOverview = useCallback(
    async (manual = false) => {
      if (!settings.token || user?.role !== 'admin') return;
      setAdminRefreshing(true);
      try {
        const data = await apiClient.getAdminOverview(settings.apiUrl, settings.token);
        setOverview(data);
        if (manual) showToast('세션 목록이 갱신되었습니다.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setTimeout(() => setAdminRefreshing(false), 300);
      }
    },
    [settings.apiUrl, settings.token, showToast, user?.role]
  );

  useEffect(() => {
    if (nav === 'admin') void loadAdminOverview(false);
  }, [nav, loadAdminOverview]);

  const sparklinePath = useMemo(() => {
    const maxVal = Math.max(8, ...speedHistory);
    return speedHistory
      .map((v, i) => {
        const x = (i / (speedHistory.length - 1)) * 120;
        const y = 26 - (v / maxVal) * 22;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [speedHistory]);

  const spotlightAccent = vpnState.connecting
    ? 'rgba(245, 158, 11, 0.18)'
    : vpnState.connected
    ? 'rgba(34, 197, 94, 0.16)'
    : 'rgba(173, 109, 255, 0.16)';

  const auroraStops: [string, string, string] = vpnState.connecting
    ? ['#92400e', '#f59e0b', '#78350f']
    : vpnState.connected
    ? ['#065f46', '#10b981', '#0369a1']
    : ['#3b1d8a', '#7c3aed', '#1e1b4b'];

  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(e.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [accountMenuOpen]);

  const loadMyDevices = useCallback(
    async (manual = false) => {
      if (!settings.token) return;
      setDevicesLoading(true);
      try {
        const list = await apiClient.listMyDevices(settings.apiUrl, settings.token);
        setMyDevices(list);
        if (manual) showToast('내 기기 목록을 갱신했습니다.');
      } catch (err) {
        if (manual) showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setTimeout(() => setDevicesLoading(false), 260);
      }
    },
    [settings.apiUrl, settings.token, showToast]
  );

  useEffect(() => {
    if (nav === 'devices' && user && settings.token) {
      void loadMyDevices(false);
    }
  }, [nav, user, settings.token, loadMyDevices]);

  const navItems = useMemo(() => {
    const base: Array<{
      id: 'connect' | 'devices' | 'servers' | 'settings' | 'admin';
      label: string;
      icon: React.ReactNode;
    }> = [
      { id: 'connect', label: '연결', icon: <ShieldCheckIcon size={14} /> },
      { id: 'servers', label: 'P2P 노드', icon: <GlobeIcon size={14} /> },
      { id: 'devices', label: '내 기기', icon: <DevicesIcon size={14} /> },
      { id: 'settings', label: '환경설정', icon: <SlidersIcon size={14} /> },
    ];
    if (user?.role === 'admin') {
      base.push({ id: 'admin', label: '관리 콘솔', icon: <ConsoleIcon size={14} /> });
    }
    return base;
  }, [user?.role]);

  return (
    <div className="window-frame">
        {/* Unified Top Navigation Bar */}
        <header className={`titlebar ${isMac ? 'mac' : ''}`}>
          <div className="titlebar-left">
            <div className="titlebar-brand">
              <BrandShieldLogo size={17} />
              <ShinyText text="3004 dVPN" speed={5} />
            </div>
            {user && (
              <span
                className={`status-dot ${vpnState.connected || providerState.active ? 'online' : ''}`}
                title={
                  providerState.active
                    ? 'Provider 공유 활성'
                    : vpnState.connected
                    ? 'dVPN 연결됨'
                    : '연결 대기 중'
                }
                style={
                  vpnState.connecting || providerState.starting
                    ? { background: 'var(--accent-amber)', boxShadow: '0 0 8px rgba(245,158,11,0.75)' }
                    : undefined
                }
              />
            )}
          </div>

          <div className="titlebar-center">
            {user && !booting && (
              <SpringNav
                items={navItems}
                activeId={nav}
                onSelect={setNav}
                connected={vpnState.connected}
              />
            )}
          </div>

          <div className="titlebar-right">
            {updateState.status === 'downloaded' && (
              <button
                type="button"
                className="update-pill ready"
                title={`v${updateState.availableVersion ?? ''} 설치 후 자동 재시작`}
                onClick={() => void window.vpnDesktop?.installUpdate()}
              >
                <span className="update-pill-dot" />
                <span>재시작하여 업데이트</span>
              </button>
            )}
            {updateState.status === 'downloading' && (
              <span className="update-pill downloading" title="업데이트 다운로드 중">
                업데이트 {updateState.progress}%
              </span>
            )}
            {updateState.status === 'available' && updateState.availableVersion && (
              <button
                type="button"
                className="update-pill available"
                title={
                  updateState.manualDownloadUrl
                    ? '새 macOS 설치 파일(.dmg) 다운로드'
                    : '새 버전 다운로드 시작'
                }
                onClick={() => void window.vpnDesktop?.installUpdate()}
              >
                <DownloadFileIcon />
                <span>
                  v{updateState.availableVersion}{' '}
                  {updateState.manualDownloadUrl ? '다운로드' : '업데이트'}
                </span>
              </button>
            )}
            {user && !booting && (
              <button
                type="button"
                className="points-pill"
                title="보유 기여도 포인트 및 정산 원장 보기"
                onClick={() => {
                  setPointsModalOpen(true);
                  if (settings.token) {
                    void refreshPoints(settings.apiUrl, settings.token, false);
                  }
                }}
              >
                <span className="points-pill-dot" />
                <span className="mono">
                  {(pointsSummary?.points ?? user.points ?? 1000).toLocaleString('ko-KR', {
                    maximumFractionDigits: 1,
                  })}{' '}
                  P
                </span>
              </button>
            )}
            {user && !booting && (
              <div className="account-menu-wrap" ref={accountMenuRef}>
                <button
                  type="button"
                  className={`account-trigger ${accountMenuOpen ? 'open' : ''}`}
                  onClick={() => setAccountMenuOpen((o) => !o)}
                >
                  <span className="account-avatar">{user.username.slice(0, 1)}</span>
                  <span>{user.username}</span>
                </button>
                {accountMenuOpen && (
                  <div className="account-popover">
                    <div className="account-popover__head">
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>
                        {user.username}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                        {user.role === 'admin' ? 'Administrator' : 'Member'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="account-popover__item"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        void handleLogout();
                      }}
                    >
                      <span>로그아웃</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {!isMac && (
              <div className="win-controls">
                <button
                  type="button"
                  className="win-btn"
                  title="최소화"
                  onClick={() => window.vpnDesktop?.minimizeWindow()}
                >
                  <WinMinIcon />
                </button>
                <button
                  type="button"
                  className="win-btn"
                  title="최대화"
                  onClick={() => window.vpnDesktop?.toggleMaximizeWindow()}
                >
                  <WinMaxIcon />
                </button>
                <button
                  type="button"
                  className="win-btn close"
                  title="트레이로 최소화"
                  onClick={() => window.vpnDesktop?.closeWindow()}
                >
                  <WinCloseIcon />
                </button>
              </div>
            )}
          </div>
        </header>

        {booting ? (
          <div className="auth-screen" style={{ color: 'var(--text-muted)' }}>
            <Aurora colorStops={['#3b1d8a', '#7c3aed', '#1e1b4b']} amplitude={0.9} blend={0.6} speed={0.5} style={{ opacity: 0.35 }} />
            <ShinyText text="초기화 중..." speed={2.5} />
          </div>
        ) : !user ? (
          <div className="auth-screen">
            <Aurora
              colorStops={['#3b1d8a', '#ad6dff', '#1e1b4b']}
              amplitude={1.0}
              blend={0.6}
              speed={0.55}
              style={{ opacity: 0.42 }}
            />
            <div style={{ position: 'relative', zIndex: 1 }}>
              <Stepper
            step={onboardStep}
            onStepChange={(next) => {
              if (next < onboardStep) setOnboardStep(next);
            }}
            linear
            theme="dark"
            radius={20}
            width={460}
            backButtonText="이전"
            nextButtonText={
              onboardStep === 1
                ? probing
                  ? '확인 중...'
                  : '다음'
                : authBusy
                ? '인증 중...'
                : bootstrapMode
                ? '관리자 생성'
                : authTab === 'register'
                ? '가입 및 다음'
                : '로그인'
            }
            completeButtonText="시작하기"
            nextButtonProps={{
              disabled: probing || authBusy,
              onClick: handleOnboardingNext,
            }}
          >
            <Step title="서버 연결">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
                <BrandShieldLogo size={36} />
                <div>
                  <div style={{ fontSize: 17, fontWeight: 700, letterSpacing: '-0.02em' }}>
                    3004 dVPN 시작하기
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                    라즈베리파이 dVPN 중앙 서버 주소(HTTPS 또는 LAN :8100)를 확인합니다.
                  </div>
                </div>
              </div>

              <div className="field">
                <label className="field-label">컨트롤 서버 주소</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="input mono"
                    value={urlInput}
                    onChange={(e) => {
                      setUrlInput(e.target.value);
                      setServerOnline(false);
                      setProbeBanner(null);
                    }}
                    placeholder="https://xxxx.trycloudflare.com"
                  />
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={probing}
                    style={{ minWidth: 88 }}
                    onClick={() => probeHealth(urlInput, false)}
                  >
                    {probing ? (
                      <>
                        <span className="spinner" />
                        <span>확인 중</span>
                      </>
                    ) : (
                      <span>연결 확인</span>
                    )}
                  </button>
                </div>

                {probeBanner && (
                  <div className={`probe-banner ${probeBanner.kind}`}>{probeBanner.text}</div>
                )}
              </div>
            </Step>

            <Step title="계정 인증">
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 16, fontWeight: 700 }}>
                  {bootstrapMode ? '초기 관리자 계정 생성' : '계정 로그인'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                  {bootstrapMode
                    ? '첫 실행 상태입니다. 사용할 최고 관리자 계정을 등록하세요.'
                    : '기존 계정으로 로그인하거나 관리자의 초대코드로 가입합니다.'}
                </div>
              </div>

              {!bootstrapMode && (
                <div className="segmented">
                  <button
                    type="button"
                    className={`seg-btn ${authTab === 'login' ? 'active' : ''}`}
                    onClick={() => {
                      setAuthTab('login');
                      setAuthError(null);
                      setUsernameError(null);
                      setPasswordError(null);
                      setInviteError(null);
                    }}
                  >
                    로그인
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${authTab === 'register' ? 'active' : ''}`}
                    onClick={() => {
                      setAuthTab('register');
                      setAuthError(null);
                      setUsernameError(null);
                      setPasswordError(null);
                      setInviteError(null);
                    }}
                  >
                    초대코드 가입
                  </button>
                </div>
              )}

              <div className="field">
                <label className="field-label">아이디</label>
                <input
                  className={`input ${usernameError ? 'input-error' : ''}`}
                  value={username}
                  placeholder={
                    bootstrapMode || authTab === 'register'
                      ? '영문, 숫자, _, - (3~32자)'
                      : '아이디 입력'
                  }
                  onChange={(e) => {
                    const next = e.target.value;
                    setUsername(next);
                    if (bootstrapMode || authTab === 'register') {
                      setUsernameError(next.trim() ? getUsernameError(next) : null);
                    } else {
                      setUsernameError(null);
                    }
                  }}
                  autoFocus
                />
                {usernameError ? (
                  <div className="field-error-text">{usernameError}</div>
                ) : (bootstrapMode || authTab === 'register') ? (
                  <div className="field-hint-text">영문, 숫자, 밑줄(_), 하이픈(-) 3~32자</div>
                ) : null}
              </div>

              <div className="field">
                <label className="field-label">비밀번호</label>
                <input
                  type="password"
                  className={`input ${passwordError ? 'input-error' : ''}`}
                  value={password}
                  placeholder={
                    bootstrapMode || authTab === 'register'
                      ? '10자 이상 (영문 + 숫자 포함)'
                      : '비밀번호 입력'
                  }
                  onChange={(e) => {
                    const next = e.target.value;
                    setPassword(next);
                    if (bootstrapMode || authTab === 'register') {
                      setPasswordError(next ? getPasswordError(next) : null);
                    } else {
                      setPasswordError(null);
                    }
                  }}
                  onKeyDown={async (e) => {
                    if (e.key === 'Enter' && !authBusy) {
                      const ok = await runStep2Auth();
                      if (ok) setOnboardStep(3);
                    }
                  }}
                />
                {passwordError && <div className="field-error-text">{passwordError}</div>}
                {(bootstrapMode || authTab === 'register') && (
                  <div className="field-hint-text">
                    비밀번호 규칙: 10자 이상, 영문과 숫자를 모두 포함
                  </div>
                )}
              </div>

              {!bootstrapMode && authTab === 'register' && (
                <div className="field">
                  <label className="field-label">초대코드</label>
                  <input
                    className={`input mono ${inviteError ? 'input-error' : ''}`}
                    value={inviteCode}
                    onChange={(e) => {
                      setInviteCode(e.target.value);
                      if (inviteError) setInviteError(null);
                    }}
                    placeholder="3004-XXXX-XXXX"
                  />
                  {inviteError && <div className="field-error-text">{inviteError}</div>}
                </div>
              )}

              {authError && <div className="probe-banner err">{authError}</div>}
            </Step>

            <Step title="시작 설정">
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 16, fontWeight: 700 }}>
                  환영합니다, {pendingAuth?.user.username ?? username}님
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                  기본 연결 옵션을 선택하면 바로 시작할 수 있습니다.
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div style={{ fontWeight: 500, fontSize: 13 }}>시스템 로그인 시 자동 실행</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    부팅 시 트레이에서 백그라운드로 자동 시작
                  </div>
                </div>
                <SwitchToggle
                  checked={settings.launchAtStartup}
                  onChange={(next) => patchSettings({ launchAtStartup: next })}
                />
              </div>

              <div className="setting-row">
                <div>
                  <div style={{ fontWeight: 500, fontSize: 13 }}>앱 시작 시 자동 VPN 연결</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    실행 즉시 마지막 서버로 자동 연결
                  </div>
                </div>
                <SwitchToggle
                  checked={settings.autoConnect}
                  onChange={(next) => patchSettings({ autoConnect: next })}
                />
              </div>

              <div className="setting-row">
                <div>
                  <div style={{ fontWeight: 500, fontSize: 13 }}>전체 트래픽 우회 (Full-Tunnel)</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    모든 웹사이트 접속 시 서버 공인 IP 사용
                  </div>
                </div>
                <SwitchToggle
                  checked={settings.tunnelMode === 'full'}
                  onChange={(next) => patchSettings({ tunnelMode: next ? 'full' : 'split' })}
                />
              </div>
            </Step>
              </Stepper>
            </div>
          </div>
        ) : (
        <div className="workspace">
          {/* Main Content Area */}
          <main className="content-pane">
            <div className="content-inner">
            {nav === 'connect' && (
              <AnimatedContent key="tab-connect" className="connect-layout">
                {vpnConflicts.length > 0 && (
                  <div className="vpn-conflict-banner">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span className="conflict-dot" />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600, color: '#fde68a' }}>
                          다른 VPN 연결 감지됨: {vpnConflicts.join(', ')}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'rgba(254, 243, 199, 0.72)' }}>
                          동시 실행 시 라우팅·DNS 충돌로 연결이 불안정할 수 있습니다.
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      {hasWarpConflict && (
                        <button
                          type="button"
                          className="btn-conflict-action"
                          disabled={clearingWarp}
                          onClick={async () => {
                            if (!window.vpnDesktop?.disconnectWarp) return;
                            setClearingWarp(true);
                            try {
                              await window.vpnDesktop.disconnectWarp();
                              await checkConflicts();
                              showToast('Cloudflare WARP 연결을 해제했습니다.');
                            } finally {
                              setClearingWarp(false);
                            }
                          }}
                        >
                          {clearingWarp ? '해제 중...' : 'WARP 끄기'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-action-btn"
                        title="다시 확인"
                        onClick={() => void checkConflicts()}
                      >
                        <RefreshIcon size={13} />
                      </button>
                    </div>
                  </div>
                )}

                <section className="hero-card">
                  <Aurora
                    colorStops={
                      homeRole === 'provider' && providerState.active
                        ? ['#14532d', '#22c55e', '#10b981']
                        : auroraStops
                    }
                    amplitude={vpnState.connecting || providerState.starting ? 1.25 : 0.85}
                    blend={0.6}
                    speed={vpnState.connecting || providerState.starting ? 1.15 : 0.48}
                    style={{ opacity: vpnState.connected || providerState.active ? 0.34 : 0.24 }}
                  />

                  <div className="role-switcher" style={{ position: 'relative', zIndex: 1 }}>
                    <button
                      type="button"
                      className={`role-tab consumer ${homeRole === 'consumer' ? 'active' : ''}`}
                      onClick={() => setHomeRole('consumer')}
                    >
                      {vpnState.connected && <span className="role-tab-dot" />}
                      <span>P2P 연결 (Consumer)</span>
                    </button>
                    <button
                      type="button"
                      className={`role-tab provider ${homeRole === 'provider' ? 'active' : ''}`}
                      onClick={() => setHomeRole('provider')}
                    >
                      {providerState.active && <span className="role-tab-dot" />}
                      <span>내 IP 공유 (Provider)</span>
                    </button>
                  </div>

                  {homeRole === 'consumer' ? (
                    <>
                      <div className={`tunnel-badge ${vpnState.connected ? 'active' : ''}`} style={{ position: 'relative', zIndex: 1 }}>
                        <span className={`status-dot ${vpnState.connected ? 'online' : ''}`} />
                        <ShinyText
                          text={
                            vpnState.connecting
                              ? vpnState.statusMessage || '터널 협상 중'
                              : vpnState.connected
                              ? vpnState.statusMessage || 'WireGuard P2P 암호화 활성'
                              : providerState.active
                              ? '현재 내 IP 공유 중 (공유 종료 후 연결 가능)'
                              : '연결 대기 중'
                          }
                          tone={
                            vpnState.connecting || providerState.active
                              ? 'amber'
                              : vpnState.connected
                              ? 'green'
                              : 'default'
                          }
                          speed={vpnState.connecting ? 1.8 : 3.8}
                        />
                      </div>

                      <div className="power-button-outer">
                        <button
                          type="button"
                          aria-busy={vpnState.connecting}
                          aria-label={
                            vpnState.connecting
                              ? 'dVPN 연결 협상 중'
                              : vpnState.connected
                              ? 'dVPN 연결 해제'
                              : 'dVPN 연결 시작'
                          }
                          className={`power-electric-btn ${
                            vpnState.connecting
                              ? 'connecting'
                              : vpnState.connected
                              ? 'connected'
                              : ''
                          }`}
                          onClick={() => {
                            if (vpnState.connecting) return;
                            if (vpnState.connected) {
                              void handleDisconnect();
                            } else {
                              void handleConnect();
                            }
                          }}
                        >
                          <ElectricLogo
                            src={POWER_ELECTRIC_SVG}
                            color={
                              vpnState.connecting
                                ? '#fef08a'
                                : vpnState.connected
                                ? '#bbf7d0'
                                : '#ecc7ff'
                            }
                            glowColor={
                              vpnState.connecting
                                ? '#f59e0b'
                                : vpnState.connected
                                ? '#22c55e'
                                : '#ad6dff'
                            }
                            scale={0.62}
                            intensity={vpnState.connecting ? 1.2 : vpnState.connected ? 1.15 : 0.92}
                            glow={vpnState.connecting ? 1.2 : vpnState.connected ? 1.15 : 0.85}
                            thickness={vpnState.connected ? 1.65 : 1.4}
                            strands={vpnState.connecting ? 5 : vpnState.connected ? 4 : 3}
                            bend={vpnState.connecting ? 0.85 : 0.55}
                            crackle={vpnState.connecting ? 2.0 : vpnState.connected ? 1.55 : 1.2}
                            arcs={vpnState.connecting ? 1.6 : vpnState.connected ? 1.1 : 0.55}
                            flicker={vpnState.connecting ? 0.75 : 0.5}
                            fill={vpnState.connected ? 0.25 : 0.08}
                            speed={vpnState.connecting ? 4.2 : vpnState.connected ? 2.6 : 1.7}
                            interactive={true}
                            cursorIntensity={0.85}
                            cursorRadius={90}
                            theme="dark"
                          />
                        </button>
                      </div>

                      <div
                        className={`power-status-caption ${
                          vpnState.connecting
                            ? 'connecting'
                            : vpnState.connected
                            ? 'connected'
                            : ''
                        }`}
                      >
                        {vpnState.connecting
                          ? vpnState.statusMessage || 'CONNECTING...'
                          : vpnState.connected
                          ? 'CONNECTED · 클릭하여 해제'
                          : providerState.active
                          ? 'PROVIDER ACTIVE · 공유 모드 종료 후 연결'
                          : 'DISCONNECTED · 클릭하여 연결'}
                      </div>

                      <div
                        className="mono"
                        style={{
                          marginTop: 6,
                          fontSize: 18,
                          fontWeight: 500,
                          color: vpnState.connected ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        {formatDuration(uptimeSec)}
                      </div>

                      <StarBorder
                        className="selected-server-star"
                        color={vpnState.connected ? '#22c55e' : '#ad6dff'}
                        speed={vpnState.connected ? '4s' : '6s'}
                        innerClassName="selected-server-strip-inner"
                        onClick={() => setNav('servers')}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
                          <RegionCodeBadge region={selectedNode?.region || 'KR'} />
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600 }}>
                              <span>{selectedNode?.name || '온라인 P2P 노드 없음'}</span>
                              {selectedNode && user && selectedNode.provider_user_id === user.id && (
                                <span className="node-type-badge mine">내 노드</span>
                              )}
                            </div>
                            <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {vpnState.connected && vpnState.assignedIp ? (
                                <>
                                  내부 할당 <DecryptedText text={vpnState.assignedIp} speed={26} />
                                </>
                              ) : selectedNode ? (
                                selectedNode.endpoint || selectedNode.host
                              ) : (
                                '상대 PC에서 [내 IP 공유]를 켜주세요'
                              )}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="node-type-badge p2p">온라인 P2P {onlineP2PCount}개</span>
                          {selectedNode && (
                            <>
                              <SignalBars
                                ms={
                                  selectedNode.node_type === 'p2p_provider' && typeof selectedNode.rtt_ms === 'number'
                                    ? Math.round(selectedNode.rtt_ms)
                                    : pings[selectedNode.id]
                                }
                              />
                              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                {selectedNode.node_type === 'p2p_provider' && typeof selectedNode.rtt_ms === 'number' ? (
                                  <CountUp to={Math.round(selectedNode.rtt_ms)} suffix=" ms" duration={360} />
                                ) : typeof pings[selectedNode.id] === 'number' ? (
                                  <CountUp to={pings[selectedNode.id] as number} suffix=" ms" duration={360} />
                                ) : (
                                  '—'
                                )}
                              </span>
                            </>
                          )}
                          <ChevronRightIcon size={15} />
                        </div>
                      </StarBorder>
                    </>
                  ) : (
                    <>
                      <div className={`tunnel-badge ${providerState.active ? 'active' : ''}`} style={{ position: 'relative', zIndex: 1 }}>
                        <span className={`status-dot ${providerState.active ? 'online' : ''}`} />
                        <ShinyText
                          text={
                            providerState.starting
                              ? 'WireGuard Provider & NAT 시작 중'
                              : providerState.active
                              ? '내 IP 공유 활성 · 방화벽 가드 보호 중'
                              : vpnState.connected
                              ? 'VPN 연결 해제 후 공유 가능'
                              : '내 IP 공유 대기 중 (SMTP·토렌트 자동 차단)'
                          }
                          tone={
                            providerState.starting || vpnState.connected
                              ? 'amber'
                              : providerState.active
                              ? 'green'
                              : 'default'
                          }
                          speed={providerState.starting ? 1.8 : 3.8}
                        />
                      </div>

                      <div className="power-button-outer">
                        <button
                          type="button"
                          aria-busy={providerState.starting}
                          aria-label={
                            providerState.starting
                              ? 'Provider 공유 시작 중'
                              : providerState.active
                              ? '내 IP 공유 종료'
                              : '내 IP 공유 시작'
                          }
                          className={`power-electric-btn ${
                            providerState.starting
                              ? 'connecting'
                              : providerState.active
                              ? 'connected'
                              : ''
                          }`}
                          onClick={() => {
                            if (providerState.starting) return;
                            void handleToggleProvider(!providerState.active);
                          }}
                        >
                          <ElectricLogo
                            src={POWER_ELECTRIC_SVG}
                            color={
                              providerState.starting
                                ? '#fef08a'
                                : providerState.active
                                ? '#bbf7d0'
                                : '#a7f3d0'
                            }
                            glowColor={
                              providerState.starting
                                ? '#f59e0b'
                                : providerState.active
                                ? '#22c55e'
                                : '#10b981'
                            }
                            scale={0.62}
                            intensity={providerState.starting ? 1.2 : providerState.active ? 1.15 : 0.92}
                            glow={providerState.starting ? 1.2 : providerState.active ? 1.15 : 0.85}
                            thickness={providerState.active ? 1.65 : 1.4}
                            strands={providerState.starting ? 5 : providerState.active ? 4 : 3}
                            bend={providerState.starting ? 0.85 : 0.55}
                            crackle={providerState.starting ? 2.0 : providerState.active ? 1.55 : 1.2}
                            arcs={providerState.starting ? 1.6 : providerState.active ? 1.1 : 0.55}
                            flicker={providerState.starting ? 0.75 : 0.5}
                            fill={providerState.active ? 0.25 : 0.08}
                            speed={providerState.starting ? 4.2 : providerState.active ? 2.6 : 1.7}
                            interactive={true}
                            cursorIntensity={0.85}
                            cursorRadius={90}
                            theme="dark"
                          />
                        </button>
                      </div>

                      <div
                        className={`power-status-caption ${
                          providerState.starting
                            ? 'connecting'
                            : providerState.active
                            ? 'connected'
                            : ''
                        }`}
                      >
                        {providerState.starting
                          ? 'STARTING PROVIDER...'
                          : providerState.active
                          ? 'SHARING · 클릭하여 공유 종료'
                          : 'READY · 클릭하여 내 IP 공유 시작'}
                      </div>

                      <div
                        className="mono"
                        style={{
                          marginTop: 6,
                          fontSize: 18,
                          fontWeight: 500,
                          color: providerState.active ? 'var(--text-primary)' : 'var(--text-muted)',
                        }}
                      >
                        {formatDuration(providerUptimeSec)}
                      </div>

                      <StarBorder
                        className="selected-server-star"
                        color={providerState.active ? '#22c55e' : '#10b981'}
                        speed={providerState.active ? '4s' : '6s'}
                        innerClassName="selected-server-strip-inner"
                        onClick={() => {
                          if (providerState.endpoint) {
                            void navigator.clipboard.writeText(providerState.endpoint);
                            showToast(`엔드포인트(${providerState.endpoint})를 복사했습니다.`);
                          }
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
                          <RegionCodeBadge region="KR" />
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600 }}>
                              <span>{settings.deviceName} (P2P)</span>
                              <span
                                className={`node-type-badge ${
                                  providerState.firewallActive ? 'guard-on' : 'guard-off'
                                }`}
                              >
                                {providerState.firewallActive ? '방화벽 가드 활성' : '방화벽 대기'}
                              </span>
                            </div>
                            <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {providerState.active && providerState.endpoint
                                ? `엔드포인트 ${providerState.endpoint} (클릭하여 복사)`
                                : '공유 시작 시 WireGuard 51821/udp + NAT 자동 활성화'}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          {providerState.active && (
                            <span
                              className={`node-type-badge ${
                                providerState.upnpMapped ? 'guard-on' : 'mine'
                              }`}
                            >
                              {providerState.upnpMapped ? 'UPnP 자동 개방 ✓' : 'UPnP 미감지'}
                            </span>
                          )}
                        </div>
                      </StarBorder>
                    </>
                  )}
                </section>

                {homeRole === 'consumer' ? (
                  <section className="telemetry-grid">
                    <SpotlightCard className="metric-card" spotlightColor={spotlightAccent}>
                      <div className="metric-head">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span>외부 공인 IPv4</span>
                          {vpnState.connected &&
                            baselineIp &&
                            /^\d+\.\d+\.\d+\.\d+$/.test(publicIp) &&
                            publicIp !== baselineIp && (
                              <span className="node-type-badge ip-swapped">IP 교체됨 ✓</span>
                            )}
                        </span>
                        <button
                          type="button"
                          className="icon-action-btn"
                          disabled={ipRefreshing}
                          onClick={() => refreshPublicIp(settings.apiUrl, true)}
                          title="공인 IP 다시 확인"
                        >
                          <RefreshIcon size={13} spinning={ipRefreshing} />
                        </button>
                      </div>
                      <div
                        className="metric-val mono"
                        style={{ opacity: ipRefreshing ? 0.5 : 1, transition: 'opacity 0.15s ease' }}
                      >
                        <DecryptedText text={publicIp} speed={28} />
                      </div>
                      <div className="metric-sub mono">
                        {vpnState.connected && baselineIp && publicIp !== baselineIp
                          ? `원래 IP ${baselineIp} → 교체됨`
                          : settings.tunnelMode === 'full'
                          ? '전체 트래픽 라우팅'
                          : '내부망 분할 라우팅'}
                      </div>
                    </SpotlightCard>

                    <SpotlightCard className="metric-card" spotlightColor={spotlightAccent}>
                      <div className="metric-head">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <ArrowDownIcon size={12} /> 다운로드
                        </span>
                        <svg width="64" height="18" viewBox="0 0 120 28">
                          <path
                            d={sparklinePath}
                            fill="none"
                            stroke="#22c55e"
                            strokeWidth="2"
                          />
                        </svg>
                      </div>
                      <div className="metric-val mono">{formatSpeed(vpnState.rxSpeedBps)}</div>
                      <div className="metric-sub mono">누적 {formatBytes(vpnState.rxBytes)}</div>
                    </SpotlightCard>

                    <SpotlightCard className="metric-card" spotlightColor={spotlightAccent}>
                      <div className="metric-head">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <ArrowUpIcon size={12} /> 업로드
                        </span>
                      </div>
                      <div className="metric-val mono">{formatSpeed(vpnState.txSpeedBps)}</div>
                      <div className="metric-sub mono">누적 {formatBytes(vpnState.txBytes)}</div>
                    </SpotlightCard>
                  </section>
                ) : (
                  <>
                    <section className="telemetry-grid">
                      <SpotlightCard className="metric-card" spotlightColor="rgba(34, 197, 94, 0.16)">
                        <div className="metric-head">
                          <span>연결 소비자</span>
                        </div>
                        <div className="metric-val mono">{providerState.activeSessions}명</div>
                        <div className="metric-sub">
                          {providerState.firewallActive ? 'SMTP·토렌트 아웃바운드 차단 중' : '공유 대기 중'}
                        </div>
                      </SpotlightCard>

                      <SpotlightCard className="metric-card" spotlightColor="rgba(34, 197, 94, 0.16)">
                        <div className="metric-head">
                          <span>공유 트래픽</span>
                        </div>
                        <div className="metric-val mono">
                          {(providerState.sharedBytes / (1024 * 1024)).toFixed(2)} MB
                        </div>
                        <div className="metric-sub mono">WireGuard · 10.182.0.1/24</div>
                      </SpotlightCard>

                      <SpotlightCard
                        className="metric-card"
                        spotlightColor="rgba(173, 109, 255, 0.2)"
                        onClick={() => {
                          setPointsModalOpen(true);
                          if (settings.token) {
                            void refreshPoints(settings.apiUrl, settings.token, false);
                          }
                        }}
                      >
                        <div className="metric-head">
                          <span>적립 포인트</span>
                        </div>
                        <div className="metric-val mono" style={{ color: '#86efac' }}>
                          +{providerState.earnedPoints.toFixed(2)} P
                        </div>
                        <div className="metric-sub">클릭하여 실시간 원장 보기</div>
                      </SpotlightCard>
                    </section>

                    {!providerState.active && (
                      <div className="provider-adv-box">
                        <button
                          type="button"
                          className="provider-adv-toggle"
                          onClick={() => setShowAdvancedEndpoint((v) => !v)}
                        >
                          <span>{showAdvancedEndpoint ? '▾' : '▸'}</span>
                          <span>고급: 외부 UDP 주소 직접 지정 (playit.gg 무료 UDP / 수동 포트포워딩)</span>
                        </button>
                        {showAdvancedEndpoint && (
                          <div style={{ marginTop: 8 }}>
                            <input
                              className="input mono"
                              style={{ fontSize: 11.5, padding: '7px 10px' }}
                              placeholder="비우면 공인 IP:51821 + UPnP 자동 감지 (예: xxx.gl.at.ply.gg:12345)"
                              value={providerEndpointInput}
                              disabled={providerState.starting}
                              onChange={(e) => setProviderEndpointInput(e.target.value)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {providerState.active && !providerState.upnpMapped && !providerEndpointInput.trim() && (
                      <div className="probe-banner checking" style={{ marginTop: 10 }}>
                        UPnP가 감지되지 않았습니다. 친구 PC에서 연결 후 인터넷이 안 되면 집 공유기에서{' '}
                        <strong className="mono">UDP 51821</strong> 포트포워딩을 열거나, 공유를 끄고 고급 설정에{' '}
                        <strong className="mono">playit.gg 무료 UDP</strong> 주소를 입력해 주세요.
                      </div>
                    )}

                    {providerState.lastError && (
                      <div className="probe-banner err" style={{ marginTop: 10 }}>
                        {providerState.lastError}
                      </div>
                    )}
                  </>
                )}
              </AnimatedContent>
            )}

            {nav === 'devices' && (
              <AnimatedContent key="tab-devices">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 14,
                  }}
                >
                  <div>
                    <div className="section-title">
                      <ShinyText text={`${user.username} 계정의 연결 기기`} speed={5} />
                    </div>
                    <div className="section-desc" style={{ marginBottom: 0 }}>
                      현재 ID로 등록된 MacBook, Windows, Linux 및 모바일 기기를 한눈에 관리합니다.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={devicesLoading}
                    onClick={() => void loadMyDevices(true)}
                  >
                    <RefreshIcon spinning={devicesLoading} />
                    <span>{devicesLoading ? '갱신 중...' : '새로고침'}</span>
                  </button>
                </div>

                <div className="filter-chip-row">
                  {(
                    [
                      ['all', '전체'],
                      ['macos', 'MacBook / macOS'],
                      ['windows', 'Windows'],
                      ['linux', 'Linux'],
                      ['mobile', '모바일'],
                    ] as const
                  ).map(([key, label]) => {
                    const count =
                      key === 'all'
                        ? myDevices.length
                        : myDevices.filter(
                            (d) => formatPlatformMeta(d.platform, d.device_name).group === key
                          ).length;
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`filter-chip ${deviceFilter === key ? 'active' : ''}`}
                        onClick={() => setDeviceFilter(key)}
                      >
                        <span>{label}</span>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  {(() => {
                    const filtered =
                      deviceFilter === 'all'
                        ? myDevices
                        : myDevices.filter(
                            (d) => formatPlatformMeta(d.platform, d.device_name).group === deviceFilter
                          );
                    if (filtered.length === 0) {
                      return (
                        <div style={{ padding: '26px 8px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                          {devicesLoading
                            ? '기기 목록을 불러오는 중입니다...'
                            : '표시할 기기가 없습니다. VPN에 연결하면 기기가 자동 등록됩니다.'}
                        </div>
                      );
                    }
                    return (
                      <div className="table-scroll">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>플랫폼</th>
                              <th>기기 이름</th>
                              <th>할당 IP</th>
                              <th>상태</th>
                              <th>누적 전송량</th>
                              <th style={{ textAlign: 'right' }}>관리</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filtered.map((d) => {
                              const meta = formatPlatformMeta(d.platform, d.device_name);
                              const isCurrent = d.device_uid === settings.deviceUid;
                              return (
                                <tr key={d.id}>
                                  <td className="cell-nowrap">
                                    <span className={`os-badge ${meta.group}`}>{meta.label}</span>
                                  </td>
                                  <td>
                                    <div className="device-cell" title={d.device_name}>
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <span className="device-cell__user">{d.device_name}</span>
                                        {isCurrent && <span className="current-device-tag">현재 기기</span>}
                                      </div>
                                      <span className="device-cell__name">
                                        {d.node_name || d.node_id} · {d.mode === 'full' ? 'Full-Tunnel' : 'Split'}
                                      </span>
                                    </div>
                                  </td>
                                  <td className="mono cell-nowrap">{d.assigned_ip}</td>
                                  <td className="cell-nowrap">
                                    <span
                                      className="status-pill-inline"
                                      style={{
                                        color: !d.enabled
                                          ? 'var(--accent-danger)'
                                          : d.online
                                          ? '#4ade80'
                                          : 'var(--text-muted)',
                                      }}
                                    >
                                      <span
                                        className={`status-dot ${d.enabled && d.online ? 'online' : ''}`}
                                      />
                                      {!d.enabled ? '차단됨' : d.online ? '온라인' : '오프라인'}
                                    </span>
                                  </td>
                                  <td className="mono cell-nowrap">
                                    <div className="traffic-cell">
                                      <span style={{ color: 'var(--text-primary)' }}>
                                        ↓ {formatBytes(d.rx_bytes || 0)}
                                      </span>
                                      <span style={{ color: 'var(--text-muted)' }}>
                                        ↑ {formatBytes(d.tx_bytes || 0)}
                                      </span>
                                    </div>
                                  </td>
                                  <td className="cell-nowrap" style={{ textAlign: 'right' }}>
                                    <button
                                      type="button"
                                      className="btn-subtle"
                                      disabled={busyMyDeviceId === d.id}
                                      style={{
                                        padding: '4px 10px',
                                        fontSize: 11.5,
                                        color: 'var(--accent-danger)',
                                      }}
                                      onClick={async () => {
                                        if (!settings.token) return;
                                        setBusyMyDeviceId(d.id);
                                        try {
                                          await apiClient.deleteMyDevice(
                                            settings.apiUrl,
                                            settings.token,
                                            d.id
                                          );
                                          await loadMyDevices(false);
                                          showToast(`${d.device_name} 기기를 해제했습니다.`);
                                        } catch (err) {
                                          showToast(err instanceof Error ? err.message : String(err));
                                        } finally {
                                          setBusyMyDeviceId(null);
                                        }
                                      }}
                                    >
                                      {busyMyDeviceId === d.id ? '...' : '삭제'}
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    );
                  })()}
                </SpotlightCard>
              </AnimatedContent>
            )}

            {nav === 'servers' && (
              <AnimatedContent key="tab-servers">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 16,
                  }}
                >
                  <div>
                    <div className="section-title">
                      <ShinyText text="P2P dVPN 노드" speed={5} />
                    </div>
                    <div className="section-desc" style={{ marginBottom: 0 }}>
                      현재 공유 중인 P2P 노드가 8초마다 자동 갱신됩니다. 연결할 상대 노드를 선택하세요.
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-subtle"
                    disabled={pingingNodes}
                    onClick={() =>
                      settings.token && loadNodesAndPings(settings.apiUrl, settings.token, true)
                    }
                  >
                    <RefreshIcon spinning={pingingNodes} />
                    <span>{pingingNodes ? '갱신 중...' : '노드 새로고침'}</span>
                  </button>
                </div>

                {visibleNodes.length === 0 ? (
                  <div className="empty-nodes-card">
                    <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>
                      현재 온라인 P2P 노드가 없습니다
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 14 }}>
                      친구 PC에서 [내 IP 공유 (Provider)] 전원 버튼을 켜면 몇 초 안에 여기에 자동으로 나타납니다.
                    </div>
                    <button
                      type="button"
                      className="btn-subtle"
                      onClick={() => {
                        setHomeRole('provider');
                        setNav('connect');
                      }}
                    >
                      내 IP 공유하러 가기
                    </button>
                  </div>
                ) : (
                  visibleNodes.map((node, idx) => {
                    const active = selectedNode?.id === node.id;
                    const isP2P = node.node_type === 'p2p_provider';
                    const isMine = Boolean(user && node.provider_user_id === user.id);
                    const measuredMs = pings[node.id];
                    const displayMs =
                      typeof node.rtt_ms === 'number' && isP2P
                        ? Math.round(node.rtt_ms)
                        : measuredMs;
                    return (
                      <AnimatedContent key={node.id} delay={idx * 45}>
                        <SpotlightCard
                          spotlightColor={active ? 'rgba(34, 197, 94, 0.18)' : spotlightAccent}
                          className={`server-item ${active ? 'active' : ''}`}
                          onClick={async () => {
                            await patchSettings({ selectedNodeId: node.id });
                            setHomeRole('consumer');
                            setNav('connect');
                            if (vpnState.connected) {
                              await handleConnect(node);
                            }
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            <RegionCodeBadge region={node.region} />
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                                <span style={{ fontWeight: 600, fontSize: 13.5 }}>{node.name}</span>
                                <span className={`node-type-badge ${isP2P ? 'p2p' : 'cloud'}`}>
                                  {isP2P ? 'P2P Node' : 'Cloud Gateway'}
                                </span>
                                {isMine && <span className="node-type-badge mine">내 노드</span>}
                              </div>
                              <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                                {isP2P ? `${node.endpoint} · 손실 ${(node.packet_loss_pct ?? 0).toFixed(1)}%` : node.endpoint}
                              </div>
                            </div>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                            <SignalBars ms={displayMs} />
                            <span
                              className="mono"
                              style={{ width: 52, textAlign: 'right', fontSize: 12, color: 'var(--text-secondary)' }}
                            >
                              {pingingNodes && !isP2P ? '...' : displayMs != null ? `${displayMs} ms` : '—'}
                            </span>
                          </div>
                        </SpotlightCard>
                      </AnimatedContent>
                    );
                  })
                )}
              </AnimatedContent>
            )}

            {nav === 'settings' && (
              <AnimatedContent key="tab-settings">
                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  <div className="section-title">
                    <ShinyText text="연결 및 시작 동작" speed={5} />
                  </div>
                  <div className="section-desc">시스템 부팅 및 라우팅 방식을 제어합니다.</div>

                  <div className="setting-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>시스템 로그인 시 자동 실행</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        컴퓨터를 켜면 백그라운드 트레이 상태로 자동 시작합니다.
                      </div>
                    </div>
                    <SwitchToggle
                      checked={settings.launchAtStartup}
                      onChange={(next) => patchSettings({ launchAtStartup: next })}
                    />
                  </div>

                  <div className="setting-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>앱 시작 시 자동 연결</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        마지막으로 선택한 게이트웨이로 즉시 터널을 연결합니다.
                      </div>
                    </div>
                    <SwitchToggle
                      checked={settings.autoConnect}
                      onChange={(next) => patchSettings({ autoConnect: next })}
                    />
                  </div>

                  <div className="setting-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>전체 트래픽 우회 (Full-Tunnel)</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        모든 외부 웹사이트 접속 시 VPN 서버의 공인 IP를 사용합니다.
                      </div>
                    </div>
                    <SwitchToggle
                      checked={settings.tunnelMode === 'full'}
                      onChange={(next) =>
                        patchSettings({ tunnelMode: next ? 'full' : 'split' })
                      }
                    />
                  </div>

                  {session && (
                    <div className="setting-row">
                      <div>
                        <div style={{ fontWeight: 500 }}>수동 WireGuard 구성 내보내기</div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          현재 기기의 표준 .conf 구성 파일을 로컬에 백업합니다.
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-subtle"
                        onClick={() =>
                          window.vpnDesktop?.saveConfFile({
                            filename: `3004-VPN-${session.region}.conf`,
                            content: session.config,
                          })
                        }
                      >
                        <DownloadFileIcon />
                        <span>.conf 저장</span>
                      </button>
                    </div>
                  )}

                  <div className="setting-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>Wi-Fi DNS 및 라우팅 복구</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        VPN 반복 전환 후 Wi-Fi DNS나 경로가 꼬였을 때 기본 DHCP 상태로 즉시 초기화합니다.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-subtle"
                      onClick={async () => {
                        try {
                          await window.vpnDesktop?.repairNetwork();
                          showToast('Wi-Fi DNS 및 라우팅 캐시를 정상 복구했습니다.');
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    >
                      <RefreshIcon size={13} />
                      <span>네트워크 복구</span>
                    </button>
                  </div>

                  <div className="setting-row">
                    <div>
                      <div style={{ fontWeight: 500 }}>
                        앱 업데이트 <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>v{updateState.currentVersion}</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {updateState.status === 'checking'
                          ? '최신 버전을 확인하고 있습니다...'
                          : updateState.status === 'downloading'
                          ? `새 버전(v${updateState.availableVersion ?? ''}) 다운로드 중... (${updateState.progress}%)`
                          : updateState.status === 'downloaded'
                          ? `v${updateState.availableVersion ?? ''} 준비 완료 - 재시작하면 자동으로 설치됩니다.`
                          : updateState.status === 'available'
                          ? updateState.manualDownloadUrl
                            ? `새 버전(v${updateState.availableVersion ?? ''})이 있습니다. macOS는 설치 파일(.dmg)을 내려받아 덮어씌워 주세요.`
                            : `새 버전(v${updateState.availableVersion ?? ''})을 내려받을 수 있습니다.`
                          : updateState.status === 'not-available'
                          ? updateState.message || '현재 최신 버전을 사용 중입니다.'
                          : updateState.status === 'error'
                          ? updateState.message || '업데이트 확인에 실패했습니다.'
                          : 'GitHub 릴리스에서 최신 버전을 확인하고 바로 업데이트합니다.'}
                      </div>
                    </div>
                    {updateState.status === 'downloaded' ? (
                      <button
                        type="button"
                        className="update-pill ready"
                        onClick={() => void window.vpnDesktop?.installUpdate()}
                      >
                        <span className="update-pill-dot" />
                        <span>재시작하여 업데이트</span>
                      </button>
                    ) : updateState.status === 'available' ? (
                      <button
                        type="button"
                        className="btn-subtle"
                        onClick={() => void window.vpnDesktop?.installUpdate()}
                      >
                        <DownloadFileIcon />
                        <span>{updateState.manualDownloadUrl ? '.dmg 받기' : '다운로드'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-subtle"
                        disabled={updateState.status === 'checking' || updateState.status === 'downloading'}
                        onClick={async () => {
                          if (!window.vpnDesktop?.checkForUpdates) return;
                          const next = await window.vpnDesktop.checkForUpdates();
                          if (next.status === 'not-available') {
                            showToast(next.message || '이미 최신 버전입니다.');
                          } else if (next.status === 'error' && next.message) {
                            showToast(`업데이트 확인 실패: ${next.message}`);
                          }
                        }}
                      >
                        <RefreshIcon size={13} />
                        <span>
                          {updateState.status === 'checking'
                            ? '확인 중...'
                            : updateState.status === 'downloading'
                            ? `${updateState.progress}%`
                            : '업데이트 확인'}
                        </span>
                      </button>
                    )}
                  </div>
                </SpotlightCard>

                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  <div className="section-title">컨트롤 게이트웨이 주소</div>
                  <div className="section-desc">
                    한 번 등록된 기기는 외부 터널(trycloudflare)이 꺼져 있어도 저장된 WireGuard 터널로 직접 연결되며, 연결 후에는 내부 게이트웨이(10.77.0.1:8000)로 자동 통신합니다.
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
                    <input
                      className="input mono"
                      placeholder="https://dvpn3004.tailbaa1a1.ts.net"
                      value={urlInput}
                      onChange={(e) => setUrlInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-subtle"
                      onClick={async () => {
                        const normalized = normalizeServerUrl(urlInput);
                        setUrlInput(normalized);
                        clearInternalGatewayPreference();
                        if (vpnState.connected && window.vpnDesktop) {
                          await window.vpnDesktop.disconnectTunnel().catch(() => undefined);
                        }
                        await patchSettings({ apiUrl: normalized });
                        try {
                          const h = await apiClient.checkHealth(normalized);
                          showToast(`게이트웨이 확인 및 저장 완료 (${h.rttMs} ms) - 이제 전원 버튼을 눌러 연결하세요.`);
                        } catch {
                          showToast('주소는 저장되었으나 현재 해당 주소에 응답이 없습니다.');
                        }
                      }}
                    >
                      주소 저장
                    </button>
                  </div>
                </SpotlightCard>

                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  <div className="section-title">계정 비밀번호 변경</div>
                  <div className="section-desc">
                    10자 이상(영문+숫자 포함)으로 설정하세요. 변경 시 보안을 위해 다른 기기의 로그인 세션이 해제됩니다.
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8 }}>
                    <input
                      type="password"
                      className="input"
                      placeholder="현재 비밀번호"
                      value={curPw}
                      onChange={(e) => setCurPw(e.target.value)}
                    />
                    <input
                      type="password"
                      className="input"
                      placeholder="새 비밀번호 (10자 이상, 영문+숫자)"
                      value={newPw}
                      onChange={(e) => setNewPw(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-subtle"
                      disabled={savingPw}
                      onClick={async () => {
                        if (!settings.token || !isStrongPassword(newPw)) {
                          showToast('새 비밀번호는 10자 이상이며 영문과 숫자를 모두 포함해야 합니다.');
                          return;
                        }
                        setSavingPw(true);
                        try {
                          const res = await apiClient.changePassword(
                            settings.apiUrl,
                            settings.token,
                            curPw,
                            newPw
                          );
                          if (res?.access_token) {
                            await patchSettings({ token: res.access_token });
                          }
                          setCurPw('');
                          setNewPw('');
                          showToast('비밀번호가 변경되었습니다. 다른 기기의 로그인 세션은 해제되었습니다.');
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : String(err));
                        } finally {
                          setSavingPw(false);
                        }
                      }}
                    >
                      {savingPw ? '저장 중...' : '변경 저장'}
                    </button>
                  </div>
                </SpotlightCard>
              </AnimatedContent>
            )}

            {nav === 'admin' && (
              <AnimatedContent key="tab-admin">
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr 1fr',
                    gap: 12,
                    marginBottom: 14,
                  }}
                >
                  <SpotlightCard className="metric-card" spotlightColor={spotlightAccent}>
                    <div className="metric-head">등록 계정</div>
                    <div className="metric-val mono">
                      <CountUp to={overview?.users.length ?? 0} />
                    </div>
                  </SpotlightCard>
                  <SpotlightCard className="metric-card" spotlightColor={spotlightAccent}>
                    <div className="metric-head">할당된 기기</div>
                    <div className="metric-val mono">
                      <CountUp to={overview?.devices.length ?? 0} />
                    </div>
                  </SpotlightCard>
                  <SpotlightCard className="metric-card" spotlightColor={spotlightAccent}>
                    <div className="metric-head">게이트웨이 노드</div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span className="metric-val mono">
                        <CountUp to={overview?.nodes.length ?? 0} />
                      </span>
                      <button
                        type="button"
                        className="btn-subtle"
                        style={{ padding: '4px 9px', fontSize: 11.5 }}
                        onClick={() => setNodeModalOpen(true)}
                      >
                        + 노드 등록
                      </button>
                    </div>
                  </SpotlightCard>
                </div>

                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  <div className="section-title">
                    <ShinyText text="계정 · 권한 · 포인트 관리" speed={5} />
                  </div>
                  <div className="section-desc">
                    관리 콘솔은 아래에서 Administrator로 지정된 계정에만 표시되며, 계정별 포인트를 직접 설정하거나 증감할 수 있습니다.
                  </div>
                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>계정 ID</th>
                          <th>권한</th>
                          <th style={{ textAlign: 'right' }}>보유 포인트</th>
                          <th style={{ textAlign: 'right' }}>관리</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview?.users.map((u) => {
                          const isSelf = u.id === user.id;
                          return (
                            <tr key={u.id}>
                              <td className="cell-nowrap" style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                                {u.username}
                                {isSelf && (
                                  <span className="current-device-tag" style={{ marginLeft: 8 }}>
                                    본인
                                  </span>
                                )}
                              </td>
                              <td className="cell-nowrap">
                                <span
                                  className={`os-badge ${u.role === 'admin' ? 'macos' : 'mobile'}`}
                                  style={{ minWidth: 84 }}
                                >
                                  {u.role === 'admin' ? 'Administrator' : 'Member'}
                                </span>
                              </td>
                              <td
                                className="cell-nowrap mono"
                                style={{ textAlign: 'right', color: '#e9d5ff', fontWeight: 600 }}
                              >
                                {(u.points ?? 0).toLocaleString('ko-KR', {
                                  minimumFractionDigits: 0,
                                  maximumFractionDigits: 2,
                                })}{' '}
                                P
                              </td>
                              <td className="cell-nowrap" style={{ textAlign: 'right' }}>
                                <div style={{ display: 'inline-flex', gap: 6, justifyContent: 'flex-end' }}>
                                  <button
                                    type="button"
                                    className="btn-subtle"
                                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                                    onClick={() => {
                                      setPointsEditTarget(u);
                                      setPointsEditMode('set');
                                      setPointsEditAmount(String(u.points ?? 0));
                                      setPointsEditReason('');
                                    }}
                                  >
                                    포인트 수정
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-subtle"
                                    disabled={isSelf || busyUserId === u.id}
                                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                                    onClick={async () => {
                                      if (!settings.token) return;
                                      const nextRole = u.role === 'admin' ? 'member' : 'admin';
                                      setBusyUserId(u.id);
                                      try {
                                        await apiClient.updateUserRole(
                                          settings.apiUrl,
                                          settings.token,
                                          u.id,
                                          nextRole
                                        );
                                        await loadAdminOverview(false);
                                        showToast(
                                          `${u.username} 권한을 ${
                                            nextRole === 'admin' ? '관리자' : '일반 사용자'
                                          }로 변경했습니다.`
                                        );
                                      } catch (err) {
                                        showToast(err instanceof Error ? err.message : String(err));
                                      } finally {
                                        setBusyUserId(null);
                                      }
                                    }}
                                  >
                                    {isSelf
                                      ? '유지'
                                      : busyUserId === u.id
                                      ? '...'
                                      : u.role === 'admin'
                                      ? '일반 전환'
                                      : '관리자 지정'}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </SpotlightCard>

                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  <div className="section-title">
                    <ShinyText text="초대코드 발행" speed={5} />
                  </div>
                  <div className="section-desc">
                    신규 기기 첫 가입 시에는 아래 <strong>외부 접속 주소</strong>와 <strong>초대코드</strong>를 함께 전달하세요. (한 번 연결된 뒤에는 외부 주소 없이 자동 연결됩니다.)
                  </div>

                  {(() => {
                    const liveUrl = relayState.url || overview?.onboarding_tunnel?.url || null;
                    const isLocalRelay = Boolean(relayState.active && relayState.url);
                    return (
                      <div
                        style={{
                          padding: '10px 12px',
                          borderRadius: 10,
                          border: '1px solid var(--border-hairline)',
                          background: 'rgba(255, 255, 255, 0.025)',
                          marginBottom: 12,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                            <span className={`status-dot ${liveUrl ? 'online' : ''}`} />
                            <span>신규 기기용 외부 접속 주소</span>
                          </div>
                          <div
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              color: liveUrl ? '#86efac' : 'var(--text-muted)',
                              marginTop: 3,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {liveUrl || '꺼져 있음 - 새 노트북·폰 초대 시 [외부 주소 열기]를 눌러 주세요'}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          {liveUrl && (
                            <button
                              type="button"
                              className="btn-subtle"
                              style={{ padding: '5px 10px', fontSize: 11.5 }}
                              onClick={() => {
                                void navigator.clipboard.writeText(liveUrl);
                                showToast(`외부 접속 주소 복사됨: ${liveUrl}`);
                              }}
                            >
                              <CopyIcon size={12} />
                              <span>주소 복사</span>
                            </button>
                          )}
                          {isLocalRelay ? (
                            <button
                              type="button"
                              className="btn-subtle"
                              style={{ padding: '5px 10px', fontSize: 11.5 }}
                              onClick={async () => {
                                await window.vpnDesktop?.stopRelay();
                                showToast('임시 외부 초대 주소를 닫았습니다.');
                              }}
                            >
                              <span>닫기</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn-subtle"
                              disabled={togglingRelay || relayState.starting}
                              style={{ padding: '5px 10px', fontSize: 11.5 }}
                              onClick={async () => {
                                if (!vpnState.connected) {
                                  showToast('먼저 내 기기의 3004 VPN을 켠 뒤 외부 초대 주소를 열어 주세요.');
                                  return;
                                }
                                setTogglingRelay(true);
                                try {
                                  if (window.vpnDesktop?.startRelay) {
                                    const r = await window.vpnDesktop.startRelay();
                                    if (r.active && r.url) {
                                      await navigator.clipboard.writeText(r.url).catch(() => undefined);
                                      showToast(`외부 접속 주소 활성화 및 복사됨: ${r.url}`);
                                      return;
                                    }
                                  }
                                  if (settings.token) {
                                    const srv = await apiClient.restartOnboardingTunnel(
                                      settings.apiUrl,
                                      settings.token
                                    );
                                    await loadAdminOverview(false);
                                    if (srv.url) {
                                      await navigator.clipboard.writeText(srv.url).catch(() => undefined);
                                      showToast(`외부 접속 주소 활성화 및 복사됨: ${srv.url}`);
                                      return;
                                    }
                                  }
                                  showToast('외부 초대 주소를 생성하지 못했습니다.');
                                } catch (err) {
                                  showToast(err instanceof Error ? err.message : String(err));
                                } finally {
                                  setTogglingRelay(false);
                                }
                              }}
                            >
                              <RefreshIcon size={12} spinning={togglingRelay || Boolean(relayState.starting)} />
                              <span>
                                {togglingRelay || relayState.starting
                                  ? '여는 중...'
                                  : liveUrl
                                  ? '새 주소 발급'
                                  : '외부 주소 열기'}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                    <input
                      className="input"
                      placeholder="용도 메모 (예: 거실 데스크톱)"
                      value={inviteMemo}
                      onChange={(e) => setInviteMemo(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-solid"
                      style={{ width: 136 }}
                      disabled={issuingInvite}
                      onClick={async () => {
                        if (!settings.token) return;
                        setIssuingInvite(true);
                        try {
                          const created = await apiClient.createInvite(
                            settings.apiUrl,
                            settings.token,
                            inviteMemo,
                            1
                          );
                          await navigator.clipboard.writeText(created.code).catch(() => undefined);
                          setInviteMemo('');
                          setCopiedCode(created.code);
                          setTimeout(() => setCopiedCode(null), 1600);
                          showToast(`코드 발급 및 복사됨: ${created.code}`);
                          await loadAdminOverview(false);
                        } finally {
                          setIssuingInvite(false);
                        }
                      }}
                    >
                      {issuingInvite ? '발급 중...' : '발급 및 복사'}
                    </button>
                  </div>

                  {overview && overview.invites.length > 0 && (
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>코드</th>
                          <th>메모</th>
                          <th>사용</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {overview.invites.slice(0, 5).map((inv) => (
                          <tr key={inv.id}>
                            <td className="mono" style={{ color: 'var(--text-primary)' }}>
                              {inv.code}
                            </td>
                            <td>{inv.memo || '—'}</td>
                            <td className="mono">
                              {inv.used_count}/{inv.max_uses}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <button
                                type="button"
                                className="btn-subtle"
                                style={{ padding: '4px 8px' }}
                                onClick={() => {
                                  navigator.clipboard.writeText(inv.code);
                                  setCopiedCode(inv.code);
                                  setTimeout(() => setCopiedCode(null), 1500);
                                  showToast('클립보드에 복사되었습니다.');
                                }}
                              >
                                {copiedCode === inv.code ? (
                                  <CheckIcon size={12} />
                                ) : (
                                  <CopyIcon size={12} />
                                )}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </SpotlightCard>

                <SpotlightCard className="panel-card" spotlightColor={spotlightAccent}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 10,
                    }}
                  >
                    <div className="section-title" style={{ marginBottom: 0 }}>
                      <ShinyText text="클라이언트 세션 관리" speed={5} />
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <button
                        type="button"
                        className="btn-subtle"
                        title="이 프로그램 외부에서 수동으로 추가했던 라즈베리파이 구버전 피어를 모두 제거하고 DB와 동기화합니다."
                        onClick={async () => {
                          if (!settings.token) return;
                          try {
                            const res = await apiClient.reconcilePeers(
                              settings.apiUrl,
                              settings.token
                            );
                            await loadAdminOverview(false);
                            showToast(
                              `동기화 완료 · 미등록 피어 정리 ${res.removed_conf_peers + res.removed_live_peers}건`
                            );
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      >
                        <span>미등록 기기 정리</span>
                      </button>
                      <button
                        type="button"
                        className="btn-subtle"
                        disabled={adminRefreshing}
                        onClick={() => loadAdminOverview(true)}
                      >
                        <RefreshIcon spinning={adminRefreshing} />
                        <span>{adminRefreshing ? '갱신 중...' : '새로고침'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>계정 · 기기</th>
                          <th>할당 IP</th>
                          <th>상태</th>
                          <th>누적 전송량</th>
                          <th style={{ textAlign: 'right' }}>제어</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview?.devices.map((d) => (
                          <tr key={d.id}>
                            <td>
                              <div className="device-cell" title={`${d.username} · ${d.device_name}`}>
                                <span className="device-cell__user">{d.username}</span>
                                <span className="device-cell__name">{d.device_name}</span>
                              </div>
                            </td>
                            <td className="mono cell-nowrap">{d.assigned_ip}</td>
                            <td className="cell-nowrap">
                              <span
                                className="status-pill-inline"
                                style={{
                                  color: !d.enabled
                                    ? 'var(--accent-danger)'
                                    : d.online
                                    ? '#4ade80'
                                    : 'var(--text-muted)',
                                }}
                              >
                                <span
                                  className={`status-dot ${d.enabled && d.online ? 'online' : ''}`}
                                />
                                {!d.enabled ? '차단됨' : d.online ? '온라인' : '오프라인'}
                              </span>
                            </td>
                            <td className="mono cell-nowrap">
                              <div className="traffic-cell">
                                <span style={{ color: 'var(--text-primary)' }}>↓ {formatBytes(d.rx_bytes)}</span>
                                <span style={{ color: 'var(--text-muted)' }}>↑ {formatBytes(d.tx_bytes)}</span>
                              </div>
                            </td>
                            <td className="cell-nowrap" style={{ textAlign: 'right' }}>
                              <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'nowrap' }}>
                                <button
                                  type="button"
                                  className="btn-subtle"
                                  disabled={busyDeviceId === d.id}
                                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                                  onClick={async () => {
                                    if (!settings.token) return;
                                    setBusyDeviceId(d.id);
                                    try {
                                      await apiClient.toggleDevice(
                                        settings.apiUrl,
                                        settings.token,
                                        d.id
                                      );
                                      await loadAdminOverview(false);
                                      showToast(
                                        d.enabled ? '기기가 일시 차단되었습니다.' : '차단이 해제되었습니다.'
                                      );
                                    } finally {
                                      setBusyDeviceId(null);
                                    }
                                  }}
                                >
                                  {busyDeviceId === d.id ? '...' : d.enabled ? '일시차단' : '해제'}
                                </button>
                                <button
                                  type="button"
                                  className="btn-subtle"
                                  disabled={busyDeviceId === d.id}
                                  style={{
                                    padding: '4px 10px',
                                    fontSize: 11.5,
                                    color: 'var(--accent-danger)',
                                  }}
                                  onClick={async () => {
                                    if (!settings.token) return;
                                    setBusyDeviceId(d.id);
                                    try {
                                      await apiClient.deleteDevice(
                                        settings.apiUrl,
                                        settings.token,
                                        d.id
                                      );
                                      await loadAdminOverview(false);
                                      showToast('기기가 삭제되었습니다.');
                                    } finally {
                                      setBusyDeviceId(null);
                                    }
                                  }}
                                >
                                  삭제
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </SpotlightCard>
              </AnimatedContent>
            )}
            </div>
          </main>
        </div>
      )}

      {/* Add Remote Node Modal */}
      {nodeModalOpen && (
        <div className="modal-backdrop" onClick={() => setNodeModalOpen(false)}>
          <SpotlightCard
            className="modal-box"
            spotlightColor={spotlightAccent}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="section-title">원격 클라우드 게이트웨이 추가</div>
            <div className="section-desc">Oracle Cloud 등 외부 WireGuard 에이전트 노드를 연결합니다.</div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="field">
                <label className="field-label">노드 ID</label>
                <input
                  className="input mono"
                  placeholder="jp-tokyo-1"
                  value={newNodeForm.id}
                  onChange={(e) => setNewNodeForm({ ...newNodeForm, id: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label">국가 코드 (2자리)</label>
                <input
                  className="input mono"
                  placeholder="JP"
                  maxLength={2}
                  value={newNodeForm.region}
                  onChange={(e) =>
                    setNewNodeForm({
                      ...newNodeForm,
                      region: e.target.value.toUpperCase(),
                      country_flag: e.target.value.toUpperCase(),
                    })
                  }
                />
              </div>
            </div>

            <div className="field">
              <label className="field-label">표시 이름</label>
              <input
                className="input"
                placeholder="일본 · 도쿄 리전"
                value={newNodeForm.name}
                onChange={(e) => setNewNodeForm({ ...newNodeForm, name: e.target.value })}
              />
            </div>

            <div className="field">
              <label className="field-label">WireGuard Endpoint (IP:Port)</label>
              <input
                className="input mono"
                placeholder="152.xx.xx.xx:51820"
                value={newNodeForm.endpoint}
                onChange={(e) => setNewNodeForm({ ...newNodeForm, endpoint: e.target.value })}
              />
            </div>

            <div className="field">
              <label className="field-label">에이전트 API URL</label>
              <input
                className="input mono"
                placeholder="http://152.xx.xx.xx:8000"
                value={newNodeForm.agent_url}
                onChange={(e) => setNewNodeForm({ ...newNodeForm, agent_url: e.target.value })}
              />
            </div>

            <div className="field">
              <label className="field-label">에이전트 인증 시크릿</label>
              <input
                type="password"
                className="input mono"
                value={newNodeForm.agent_secret}
                onChange={(e) => setNewNodeForm({ ...newNodeForm, agent_secret: e.target.value })}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button
                type="button"
                className="btn-subtle"
                onClick={() => setNodeModalOpen(false)}
              >
                취소
              </button>
              <button
                type="button"
                className="btn-solid"
                style={{ width: 110 }}
                onClick={async () => {
                  if (!settings.token) return;
                  try {
                    await apiClient.addNode(settings.apiUrl, settings.token, newNodeForm);
                    setNodeModalOpen(false);
                    showToast('새 게이트웨이 노드가 추가되었습니다.');
                    await loadAdminOverview();
                    await loadNodesAndPings(settings.apiUrl, settings.token);
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                등록
              </button>
            </div>
          </SpotlightCard>
        </div>
      )}

      {pointsModalOpen && (
        <div className="modal-backdrop" onClick={() => setPointsModalOpen(false)}>
          <SpotlightCard
            className="modal-card points-modal"
            spotlightColor={spotlightAccent}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <div>
                <div style={{ fontSize: 15.5, fontWeight: 700 }}>기여도 포인트 원장</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  초대 가입 시 1,000 P 지급 · 1 GB당 {pointsSummary?.points_per_gb ?? 100} P 정산
                </div>
              </div>
              <button
                type="button"
                className="icon-action-btn"
                title="새로고침"
                onClick={() => settings.token && void refreshPoints(settings.apiUrl, settings.token, false)}
              >
                <RefreshIcon size={14} spinning={pointsLoading} />
              </button>
            </div>

            <div className="points-balance-box">
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>현재 보유 잔액</div>
              <div className="mono" style={{ fontSize: 26, fontWeight: 700, color: '#e9d5ff', marginTop: 2 }}>
                {(pointsSummary?.points ?? user?.points ?? 1000).toLocaleString('ko-KR', {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 2,
                })}{' '}
                P
              </div>
            </div>

            <div className="ledger-list">
              {(pointsSummary?.ledger || []).length === 0 ? (
                <div style={{ textAlign: 'center', padding: '20px 0', fontSize: 12, color: 'var(--text-muted)' }}>
                  아직 포인트 정산 내역이 없습니다.
                </div>
              ) : (
                (pointsSummary?.ledger || []).map((item) => {
                  const positive = item.delta_points > 0;
                  const neutral = item.delta_points === 0;
                  return (
                    <div key={item.id} className="ledger-row">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                          {item.entry_type === 'seed'
                            ? '초기 가입 보너스'
                            : item.entry_type === 'earn'
                            ? '노드 공유 적립'
                            : item.entry_type === 'spend'
                            ? 'P2P 트래픽 차감'
                            : '본인 기기 간 연결 (0 P)'}
                        </div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                          {item.delta_bytes > 0
                            ? `${(item.delta_bytes / (1024 * 1024)).toFixed(2)} MB · `
                            : ''}
                          {item.memo || item.created_at}
                        </div>
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          flexShrink: 0,
                          color: neutral
                            ? 'var(--text-muted)'
                            : positive
                            ? '#4ade80'
                            : '#f87171',
                        }}
                      >
                        {positive ? '+' : ''}
                        {item.delta_points.toFixed(2)} P
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
              <button
                type="button"
                className="btn-subtle"
                onClick={() => setPointsModalOpen(false)}
              >
                닫기
              </button>
            </div>
          </SpotlightCard>
        </div>
      )}

      {pointsEditTarget && (() => {
        const curPts = pointsEditTarget.points ?? 0;
        const parsedVal = Number(pointsEditAmount);
        const validNum = pointsEditAmount.trim() !== '' && Number.isFinite(parsedVal);
        const previewPts = validNum
          ? Math.round((pointsEditMode === 'set' ? parsedVal : curPts + parsedVal) * 10000) / 10000
          : null;
        const invalidNegative = previewPts !== null && previewPts < 0;
        const presets =
          pointsEditMode === 'set'
            ? [
                { label: '0 P', val: 0 },
                { label: '100 P', val: 100 },
                { label: '1,000 P', val: 1000 },
                { label: '5,000 P', val: 5000 },
              ]
            : [
                { label: '-500 P', val: -500 },
                { label: '-100 P', val: -100 },
                { label: '+100 P', val: 100 },
                { label: '+1,000 P', val: 1000 },
              ];

        const handleSavePoints = async () => {
          if (!settings.token || !validNum || invalidNegative || pointsEditSaving) return;
          setPointsEditSaving(true);
          try {
            const res = await apiClient.updateUserPoints(
              settings.apiUrl,
              settings.token,
              pointsEditTarget.id,
              pointsEditMode,
              parsedVal,
              pointsEditReason.trim()
            );
            await loadAdminOverview(false);
            if (user && res.id === user.id) {
              setUser((prev) => (prev ? { ...prev, points: res.points } : prev));
              void refreshPoints(settings.apiUrl, settings.token, true);
            }
            const sign = res.delta >= 0 ? '+' : '';
            showToast(
              `${res.username} 포인트가 ${res.points.toLocaleString('ko-KR', {
                maximumFractionDigits: 2,
              })} P (${sign}${res.delta.toLocaleString('ko-KR', {
                maximumFractionDigits: 2,
              })} P)로 변경되었습니다.`
            );
            setPointsEditTarget(null);
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          } finally {
            setPointsEditSaving(false);
          }
        };

        return (
          <div
            className="modal-backdrop"
            onClick={() => !pointsEditSaving && setPointsEditTarget(null)}
          >
            <SpotlightCard
              className="modal-card points-modal"
              spotlightColor={spotlightAccent}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 15.5, fontWeight: 700 }}>
                  포인트 수정 · {pointsEditTarget.username}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  현재 잔액:{' '}
                  <span className="mono" style={{ color: '#e9d5ff', fontWeight: 600 }}>
                    {curPts.toLocaleString('ko-KR', { maximumFractionDigits: 2 })} P
                  </span>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 12 }}>
                <button
                  type="button"
                  className={pointsEditMode === 'set' ? 'btn-primary' : 'btn-subtle'}
                  style={{ padding: '8px 10px', fontSize: 12 }}
                  onClick={() => {
                    setPointsEditMode('set');
                    setPointsEditAmount(String(curPts));
                  }}
                >
                  직접 설정 (Set)
                </button>
                <button
                  type="button"
                  className={pointsEditMode === 'adjust' ? 'btn-primary' : 'btn-subtle'}
                  style={{ padding: '8px 10px', fontSize: 12 }}
                  onClick={() => {
                    setPointsEditMode('adjust');
                    setPointsEditAmount('100');
                  }}
                >
                  지급 · 차감 (Adjust)
                </button>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                {presets.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className="btn-subtle mono"
                    style={{ padding: '4px 10px', fontSize: 11.5 }}
                    onClick={() => setPointsEditAmount(String(p.val))}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>
                    {pointsEditMode === 'set' ? '설정할 최종 포인트 (P)' : '증감할 포인트 (양수=지급, 음수=차감)'}
                  </div>
                  <input
                    className="input mono"
                    type="number"
                    step="any"
                    value={pointsEditAmount}
                    onChange={(e) => setPointsEditAmount(e.target.value)}
                    placeholder={pointsEditMode === 'set' ? '예: 1000' : '예: 500 또는 -100'}
                  />
                </div>

                <div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 4 }}>
                    사유 (선택 · 원장에 기록됨)
                  </div>
                  <input
                    className="input"
                    type="text"
                    maxLength={120}
                    value={pointsEditReason}
                    onChange={(e) => setPointsEditReason(e.target.value)}
                    placeholder="예: 이벤트 지급, 시연 테스트, 오정산 복구"
                  />
                </div>

                <div
                  className="points-balance-box"
                  style={{ padding: '10px 12px', marginBottom: 0 }}
                >
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>변경 후 예상 잔액</div>
                  <div
                    className="mono"
                    style={{
                      fontSize: 18,
                      fontWeight: 700,
                      marginTop: 2,
                      color: invalidNegative ? '#f87171' : '#4ade80',
                    }}
                  >
                    {previewPts === null
                      ? '-'
                      : invalidNegative
                      ? `${previewPts.toLocaleString('ko-KR', { maximumFractionDigits: 2 })} P (0 미만 불가)`
                      : `${previewPts.toLocaleString('ko-KR', { maximumFractionDigits: 2 })} P`}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
                <button
                  type="button"
                  className="btn-subtle"
                  disabled={pointsEditSaving}
                  onClick={() => setPointsEditTarget(null)}
                >
                  취소
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!validNum || invalidNegative || pointsEditSaving}
                  onClick={() => void handleSavePoints()}
                >
                  {pointsEditSaving ? '저장 중...' : '적용'}
                </button>
              </div>
            </SpotlightCard>
          </div>
        );
      })()}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
