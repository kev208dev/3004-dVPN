import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface ProviderRuntimeState {
  active: boolean;
  starting: boolean;
  firewallActive: boolean;
  mystIdentity: string | null;
  activeSessions: number;
  sharedBytes: number;
  earnedPoints: number;
  lastError: string | null;
}

export interface ProviderStartPayload {
  apiUrl: string;
  token: string;
  nodeId?: string;
  nodeName?: string;
}

export interface DvpnControllerHooks {
  onProviderStateChange: (state: ProviderRuntimeState) => void;
  enableMacFirewall: (iface: string) => Promise<void>;
  disableMacFirewall: () => Promise<void>;
  beforeConnectP2P: () => Promise<void>;
  afterDisconnectP2P: () => Promise<void>;
}

interface MystSession {
  id: string;
  consumer_id: string;
  bytes_sent: number;
  bytes_received: number;
}

export class ElectronDvpnController {
  private readonly tequilapiUrl: string;
  private readonly brokerUrl: string;
  private readonly discoveryUrl: string;
  private readonly mystBinary: string;
  private readonly ifaceName: string;
  private readonly hooks: DvpnControllerHooks;

  private mystProc: ChildProcess | null = null;
  private serviceId: string | null = null;
  private workerTimer: NodeJS.Timeout | null = null;
  private prevSessionBytes = new Map<string, number>();
  private activeP2PNodeName: string | null = null;

  private providerState: ProviderRuntimeState = {
    active: false,
    starting: false,
    firewallActive: false,
    mystIdentity: null,
    activeSessions: 0,
    sharedBytes: 0,
    earnedPoints: 0,
    lastError: null,
  };

  constructor(hooks: DvpnControllerHooks) {
    this.hooks = hooks;
    this.tequilapiUrl = (process.env.VPN3004_MYST_TEQUILAPI_URL || 'http://127.0.0.1:4050').replace(/\/+$/, '');
    this.brokerUrl = process.env.VPN3004_MYST_BROKER_URL || 'nats://10.77.0.1:4222';
    this.discoveryUrl = process.env.VPN3004_MYST_DISCOVERY_URL || 'http://10.77.0.1:8050/api/v3';
    this.mystBinary =
      process.env.VPN3004_MYST_BIN ||
      (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin/myst')
        ? '/opt/homebrew/bin/myst'
        : process.platform === 'darwin' && fs.existsSync('/usr/local/bin/myst')
        ? '/usr/local/bin/myst'
        : 'myst');
    this.ifaceName = process.env.VPN3004_PROVIDER_IFACE || 'myst0';
  }

  getProviderState(): ProviderRuntimeState {
    return { ...this.providerState };
  }

  isP2PConnected(): boolean {
    return this.activeP2PNodeName !== null;
  }

  private emitProviderState(patch?: Partial<ProviderRuntimeState>): ProviderRuntimeState {
    if (patch) {
      this.providerState = { ...this.providerState, ...patch };
    }
    const snapshot = { ...this.providerState };
    this.hooks.onProviderStateChange(snapshot);
    return snapshot;
  }

  private async tequilapi<T>(method: string, path: string, body?: unknown, timeoutMs = 6000): Promise<T> {
    const res = await fetch(`${this.tequilapiUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Tequilapi ${method} ${path} 실패 (${res.status}): ${text.slice(0, 180)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async isMystHealthy(): Promise<boolean> {
    try {
      await this.tequilapi('GET', '/healthcheck', undefined, 2000);
      return true;
    } catch {
      return false;
    }
  }

  private async ensureMystDaemon(): Promise<void> {
    if (await this.isMystHealthy()) return;

    if (!this.mystProc || this.mystProc.killed) {
      const args = [
        '--tequilapi.address=127.0.0.1',
        '--tequilapi.port=4050',
        `--broker-address=${this.brokerUrl}`,
        `--discovery.address=${this.discoveryUrl}`,
        '--discovery.type=api',
        'daemon',
      ];
      try {
        this.mystProc = spawn(this.mystBinary, args, {
          stdio: 'ignore',
          windowsHide: true,
        });
        this.mystProc.on('error', () => {
          this.mystProc = null;
        });
        this.mystProc.on('exit', () => {
          this.mystProc = null;
        });
      } catch {
        this.mystProc = null;
      }
    }

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (await this.isMystHealthy()) return;
      await new Promise((r) => setTimeout(r, 350));
    }

    throw new Error(
      '로컬 Mysterium(myst) 데몬에 연결할 수 없습니다. myst 바이너리를 설치하거나 데몬을 실행한 뒤 다시 시도해 주세요.'
    );
  }

  private async resolveIdentity(): Promise<string> {
    const data = await this.tequilapi<{ identities?: Array<{ id?: string }> }>('GET', '/identities');
    let id = data.identities?.find((item) => item?.id)?.id;
    if (!id) {
      const created = await this.tequilapi<{ id: string }>('POST', '/identities', { passphrase: '' });
      id = created.id;
    }
    if (id) {
      await this.tequilapi('PUT', `/identities/${encodeURIComponent(id)}/unlock`, { passphrase: '' }).catch(
        () => undefined
      );
    }
    return id;
  }

  private async enableFirewallGuard(): Promise<void> {
    if (process.platform === 'darwin') {
      await this.hooks.enableMacFirewall(this.ifaceName);
      return;
    }
    if (process.platform === 'linux') {
      const chain = 'VPN3004_PROVIDER_GUARD';
      const cmds: string[][] = [
        ['iptables', '-N', chain],
        ['iptables', '-F', chain],
        ['iptables', '-A', chain, '-p', 'tcp', '-m', 'multiport', '--dports', '25,465,587', '-j', 'DROP'],
        ['iptables', '-A', chain, '-p', 'tcp', '--dport', '6881:6999', '-j', 'DROP'],
        ['iptables', '-A', chain, '-p', 'udp', '--dport', '6881:6999', '-j', 'DROP'],
        ['iptables', '-A', chain, '-m', 'string', '--algo', 'bm', '--string', 'BitTorrent protocol', '-j', 'DROP'],
        ['iptables', '-A', chain, '-m', 'string', '--algo', 'bm', '--string', 'd1:ad2:id20:', '-j', 'DROP'],
        ['iptables', '-A', chain, '-j', 'RETURN'],
        ['iptables', '-I', 'FORWARD', '1', '-i', this.ifaceName, '-j', chain],
      ];
      for (const cmd of cmds) {
        await execFileAsync(cmd[0], cmd.slice(1)).catch(() => undefined);
      }
      return;
    }
    if (process.platform === 'win32') {
      const rules = [
        ['advfirewall', 'firewall', 'add', 'rule', 'name=VPN3004-Provider-Guard-SMTP', 'dir=out', 'action=block', 'protocol=TCP', 'remoteport=25,465,587'],
        ['advfirewall', 'firewall', 'add', 'rule', 'name=VPN3004-Provider-Guard-BT-TCP', 'dir=out', 'action=block', 'protocol=TCP', 'remoteport=6881-6999'],
        ['advfirewall', 'firewall', 'add', 'rule', 'name=VPN3004-Provider-Guard-BT-UDP', 'dir=out', 'action=block', 'protocol=UDP', 'remoteport=6881-6999'],
      ];
      for (const args of rules) {
        await execFileAsync('netsh', args).catch(() => undefined);
      }
    }
  }

  private async disableFirewallGuard(): Promise<void> {
    if (process.platform === 'darwin') {
      await this.hooks.disableMacFirewall().catch(() => undefined);
      return;
    }
    if (process.platform === 'linux') {
      const chain = 'VPN3004_PROVIDER_GUARD';
      const cmds: string[][] = [
        ['iptables', '-D', 'FORWARD', '-i', this.ifaceName, '-j', chain],
        ['iptables', '-F', chain],
        ['iptables', '-X', chain],
      ];
      for (const cmd of cmds) {
        await execFileAsync(cmd[0], cmd.slice(1)).catch(() => undefined);
      }
      return;
    }
    if (process.platform === 'win32') {
      for (const name of [
        'VPN3004-Provider-Guard-SMTP',
        'VPN3004-Provider-Guard-BT-TCP',
        'VPN3004-Provider-Guard-BT-UDP',
      ]) {
        await execFileAsync('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${name}`]).catch(
          () => undefined
        );
      }
    }
  }

  async startProvider(payload: ProviderStartPayload): Promise<ProviderRuntimeState> {
    if (this.providerState.active || this.providerState.starting) {
      return this.getProviderState();
    }

    this.emitProviderState({ starting: true, lastError: null });
    let firewallEnabled = false;
    try {
      await this.ensureMystDaemon();
      const identity = await this.resolveIdentity();

      await this.enableFirewallGuard();
      firewallEnabled = true;

      const svc = await this.tequilapi<{ id?: string }>('POST', '/services', {
        provider_id: identity,
        type: 'wireguard',
        options: {
          price_per_gb: 0,
          price_per_hour: 0,
        },
      });
      this.serviceId = svc.id || null;
      this.prevSessionBytes.clear();

      this.emitProviderState({
        active: true,
        starting: false,
        firewallActive: true,
        mystIdentity: identity,
        activeSessions: 0,
        sharedBytes: 0,
        earnedPoints: 0,
        lastError: null,
      });

      const nodeId = payload.nodeId || `p2p-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
      const nodeName = payload.nodeName || `${os.hostname()} P2P Node`;
      const apiBase = payload.apiUrl.replace(/\/+$/, '');

      // Immediate first heartbeat + 10-second settlement/heartbeat loop
      const runTick = async () => {
        if (!this.providerState.active) return;
        try {
          await this.runProviderTick(apiBase, payload.token, nodeId, nodeName, identity);
        } catch (err) {
          this.emitProviderState({
            lastError: err instanceof Error ? err.message : String(err),
          });
        }
      };

      void runTick();
      this.workerTimer = setInterval(() => {
        void runTick();
      }, 10_000);

      return this.getProviderState();
    } catch (err) {
      if (firewallEnabled) {
        await this.disableFirewallGuard();
      }
      return this.emitProviderState({
        active: false,
        starting: false,
        firewallActive: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async runProviderTick(
    apiBase: string,
    token: string,
    nodeId: string,
    nodeName: string,
    identity: string
  ): Promise<void> {
    // 1. Poll active sessions & settle deltas (myst 1.43+ returns `items`, older versions return `sessions`)
    const sessData = await this.tequilapi<{ items?: MystSession[]; sessions?: MystSession[] }>(
      'GET',
      '/sessions'
    ).catch(() => ({
      items: [],
      sessions: [],
    }));
    const sessions = sessData.items || sessData.sessions || [];
    const seenIds = new Set<string>();
    let tickDeltaBytes = 0;
    let tickEarned = 0;

    for (const s of sessions) {
      if (!s.id) continue;
      seenIds.add(s.id);
      const total = Math.max(0, (s.bytes_sent || 0) + (s.bytes_received || 0));
      const prev = this.prevSessionBytes.get(s.id) ?? 0;
      const delta = Math.max(0, total - prev);
      this.prevSessionBytes.set(s.id, total);
      if (delta <= 0) continue;

      tickDeltaBytes += delta;
      const res = await fetch(`${apiBase}/api/v1/billing/settle`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          session_id: s.id,
          provider_identity: identity,
          consumer_identity: s.consumer_id,
          delta_bytes: delta,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          action?: string;
          points_transferred?: number;
        };
        if (typeof body.points_transferred === 'number') {
          tickEarned += body.points_transferred;
        }
        if (body.action === 'STOP') {
          await this.tequilapi('DELETE', `/sessions/${encodeURIComponent(s.id)}`).catch(() => undefined);
          this.prevSessionBytes.delete(s.id);
        }
      }
    }

    for (const oldId of Array.from(this.prevSessionBytes.keys())) {
      if (!seenIds.has(oldId)) {
        this.prevSessionBytes.delete(oldId);
      }
    }

    // 2. Measure RTT to control server & send node heartbeat
    const t0 = Date.now();
    let rttMs = 25;
    try {
      await fetch(`${apiBase}/api/v1/ping`, { signal: AbortSignal.timeout(3000) });
      rttMs = Math.max(1, Date.now() - t0);
    } catch {
      rttMs = 150;
    }

    await fetch(`${apiBase}/api/v1/nodes/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        node_id: nodeId,
        name: nodeName,
        region: 'KR',
        country_flag: '🇰🇷',
        myst_identity: identity,
        rtt_ms: rttMs,
        bandwidth_up_mbps: 100.0,
        bandwidth_down_mbps: 100.0,
        packet_loss_pct: 0.0,
      }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);

    this.emitProviderState({
      activeSessions: sessions.length,
      sharedBytes: this.providerState.sharedBytes + tickDeltaBytes,
      earnedPoints: Number((this.providerState.earnedPoints + tickEarned).toFixed(4)),
      lastError: null,
    });
  }

  async stopProvider(): Promise<ProviderRuntimeState> {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
    try {
      if (this.serviceId) {
        await this.tequilapi('DELETE', `/services/${encodeURIComponent(this.serviceId)}`).catch(() => undefined);
        this.serviceId = null;
      }
    } finally {
      await this.disableFirewallGuard();
      this.prevSessionBytes.clear();
    }

    return this.emitProviderState({
      active: false,
      starting: false,
      firewallActive: false,
      activeSessions: 0,
      lastError: null,
    });
  }

  async connectP2P(payload: {
    providerId: string;
    nodeName: string;
    consumerId?: string;
  }): Promise<{ connected: boolean; nodeName: string }> {
    await this.hooks.beforeConnectP2P();
    try {
      await this.ensureMystDaemon();
      const consumerId = payload.consumerId || (await this.resolveIdentity());
      await this.tequilapi('PUT', '/connection', {
        consumer_id: consumerId,
        provider_id: payload.providerId,
        service_type: 'wireguard',
      });
      this.activeP2PNodeName = payload.nodeName;
      return { connected: true, nodeName: payload.nodeName };
    } catch (err) {
      await this.hooks.afterDisconnectP2P().catch(() => undefined);
      this.activeP2PNodeName = null;
      throw err;
    }
  }

  async disconnectP2P(): Promise<void> {
    try {
      await this.tequilapi('DELETE', '/connection').catch(() => undefined);
    } finally {
      this.activeP2PNodeName = null;
      await this.hooks.afterDisconnectP2P().catch(() => undefined);
    }
  }

  async shutdown(): Promise<void> {
    if (this.providerState.active || this.providerState.firewallActive) {
      await this.stopProvider();
    }
    if (this.activeP2PNodeName) {
      await this.disconnectP2P();
    }
    if (this.mystProc && !this.mystProc.killed) {
      this.mystProc.kill('SIGTERM');
      this.mystProc = null;
    }
  }
}
