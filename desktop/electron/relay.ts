import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { discoverStunEndpoint, resolveStunServers, StunServerTarget } from './stun';

const execFileAsync = promisify(execFile);

const WS_OPEN = WebSocket.OPEN;
const KEEPALIVE_INTERVAL_MS = 20_000;
const RECONNECT_DELAY_MS = 3_000;
const SESSION_IDLE_MS = 5 * 60_000;
const PUNCH_UNESTABLISHED_IDLE_MS = 15_000;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;
const PUNCH_PREFIX = Buffer.from('3004PNCH');
const PONG_PREFIX = Buffer.from('3004PONG');
const KEEP_PREFIX = Buffer.from('3004KEEP');

export type ConsumerTransportKind = 'udp-hole-punch' | 'cloud-udp-relay' | 'ws-relay';

export interface ConsumerTransportBridge {
  readonly kind: ConsumerTransportKind;
  getLocalPort(): number;
  start(): Promise<number>;
  stop(): Promise<void>;
}

function buildPunchControlPacket(prefix: Buffer, tokenHex: string): Buffer {
  return Buffer.concat([prefix, Buffer.from(tokenHex, 'ascii')]);
}

function parsePunchControlPacket(buf: Buffer): { kind: 'punch' | 'pong' | 'keep'; token: string } | null {
  if (buf.length < 16 || buf.length > 64) return null;
  const head = buf.subarray(0, 8);
  if (head.equals(PUNCH_PREFIX)) {
    return { kind: 'punch', token: buf.subarray(8).toString('ascii') };
  }
  if (head.equals(PONG_PREFIX)) {
    return { kind: 'pong', token: buf.subarray(8).toString('ascii') };
  }
  if (head.equals(KEEP_PREFIX)) {
    return { kind: 'keep', token: buf.subarray(8).toString('ascii') };
  }
  return null;
}

function disableNagle(ws: WebSocket): void {
  try {
    const sock = (ws as unknown as { _socket?: { setNoDelay?: (noDelay: boolean) => void } })._socket;
    sock?.setNoDelay?.(true);
  } catch {
    // ignore
  }
}

function shouldDropForBackpressure(ws: WebSocket, wgPayload: Buffer): boolean {
  // WireGuard message type 4 is transport data; preserve handshake/control packets (types 1-3).
  return ws.bufferedAmount > MAX_WS_BUFFERED_BYTES && wgPayload.length >= 4 && wgPayload[0] === 4;
}

function toBuffer(data: WebSocket.RawData): Buffer | null {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return null;
}

export function buildRelayWsUrl(
  apiBase: string,
  role: 'provider' | 'consumer',
  nodeId: string,
  token: string
): string {
  const normalized = apiBase.replace(/\/+$/, '');
  const wsBase = normalized.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/api/v1/relay/${role}/${encodeURIComponent(nodeId)}?token=${encodeURIComponent(token)}`;
}

export interface RelayBypassInfo {
  hostname: string;
  ips: string[];
  stunTargets: StunServerTarget[];
  gateway: string | null;
  ifIndex: number | null;
}

async function detectDefaultIpv4Route(): Promise<{ gateway: string | null; ifIndex: number | null }> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "$r = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -and $_.NextHop -ne '0.0.0.0' } | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1; if ($r) { Write-Output \"$($r.NextHop)|$($r.InterfaceIndex)\" }",
        ],
        { windowsHide: true, timeout: 4000 }
      );
      const line = stdout.trim().split(/\r?\n/)[0]?.trim() || '';
      const [gw, idxStr] = line.split('|');
      const gateway = gw && /^\d+\.\d+\.\d+\.\d+$/.test(gw) ? gw : null;
      const ifIndex = idxStr && /^\d+$/.test(idxStr) ? Number(idxStr) : null;
      return { gateway, ifIndex };
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('/sbin/route', ['-n', 'get', 'default'], { timeout: 3000 });
      const m = stdout.match(/gateway:\s*(\d+\.\d+\.\d+\.\d+)/);
      return { gateway: m ? m[1] : null, ifIndex: null };
    }
    const { stdout } = await execFileAsync('ip', ['-4', 'route', 'show', 'default'], { timeout: 3000 });
    const m = stdout.match(/default via (\d+\.\d+\.\d+\.\d+)/);
    return { gateway: m ? m[1] : null, ifIndex: null };
  } catch {
    return { gateway: null, ifIndex: null };
  }
}

export async function captureRelayBypassInfo(apiBase: string): Promise<RelayBypassInfo | null> {
  try {
    const parsed = new URL(apiBase);
    const hostname = parsed.hostname;
    if (!hostname || hostname === '127.0.0.1' || hostname === 'localhost') {
      return null;
    }
    const [records, routeInfo, stunTargets] = await Promise.all([
      dns.promises.lookup(hostname, { all: true, family: 4 }).catch(() => []),
      detectDefaultIpv4Route(),
      resolveStunServers().catch(() => []),
    ]);
    const ips = Array.from(new Set(records.map((r) => r.address))).filter(
      (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !ip.startsWith('127.')
    );
    return { hostname, ips, stunTargets, gateway: routeInfo.gateway, ifIndex: routeInfo.ifIndex };
  } catch {
    return null;
  }
}

async function addBypassRoutesForIps(
  ips: string[],
  gateway: string | null,
  ifIndex: number | null
): Promise<string[]> {
  if (!gateway || ips.length === 0) return [];
  const uniqueIps = Array.from(new Set(ips)).filter(
    (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !ip.startsWith('127.')
  );
  const added: string[] = [];
  for (const ip of uniqueIps) {
    try {
      if (process.platform === 'win32') {
        await execFileAsync('route.exe', ['DELETE', ip], { windowsHide: true, timeout: 3000 }).catch(() => undefined);
        const args = ['ADD', ip, 'MASK', '255.255.255.255', gateway, 'METRIC', '5'];
        if (ifIndex) {
          args.push('IF', String(ifIndex));
        }
        await execFileAsync('route.exe', args, {
          windowsHide: true,
          timeout: 3000,
        });
      } else if (process.platform === 'darwin') {
        await execFileAsync('/sbin/route', ['-n', 'delete', '-host', ip], { timeout: 3000 }).catch(() => undefined);
        await execFileAsync('/sbin/route', ['-n', 'add', '-host', ip, gateway], { timeout: 3000 });
      } else {
        await execFileAsync('ip', ['route', 'replace', `${ip}/32`, 'via', gateway], { timeout: 3000 });
      }
      added.push(ip);
    } catch {
    }
  }
  return added;
}

async function addHostBypassRoutes(info: RelayBypassInfo | null): Promise<string[]> {
  if (!info) return [];
  return addBypassRoutesForIps(info.ips, info.gateway, info.ifIndex);
}

async function removeHostBypassRoutes(ips: string[]): Promise<void> {
  for (const ip of ips) {
    try {
      if (process.platform === 'win32') {
        await execFileAsync('route.exe', ['DELETE', ip], { windowsHide: true, timeout: 3000 });
      } else if (process.platform === 'darwin') {
        await execFileAsync('/sbin/route', ['-n', 'delete', '-host', ip], { timeout: 3000 });
      } else {
        await execFileAsync('ip', ['route', 'del', `${ip}/32`], { timeout: 3000 });
      }
    } catch {
    }
  }
}

interface ProviderPunchSession {
  sessionId: number;
  token: string;
  extSock: dgram.Socket;
  localSock: dgram.Socket;
  localReady: boolean;
  localQueue: Buffer[];
  peerIp: string;
  peerPort: number;
  established: boolean;
  lastActive: number;
  punchTimer: NodeJS.Timeout | null;
  keepaliveTimer: NodeJS.Timeout | null;
}

export class ProviderRelayBridge {
  private ws: WebSocket | null = null;
  private stopped = false;
  private connected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private gcTimer: NodeJS.Timeout | null = null;
  private sessions = new Map<number, { sock: dgram.Socket; ready: boolean; queue: Buffer[]; lastActive: number }>();
  private punchSessions = new Map<number, ProviderPunchSession>();

  constructor(
    private readonly apiBase: string,
    private readonly token: string,
    private readonly nodeId: string,
    private readonly localWgPort: number,
    private readonly onStatusChange?: (connected: boolean) => void
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.gcTimer = setInterval(() => this.cleanupIdleSessions(), 60_000);
  }

  private setConnected(val: boolean): void {
    if (this.connected !== val) {
      this.connected = val;
      this.onStatusChange?.(val);
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const url = buildRelayWsUrl(this.apiBase, 'provider', this.nodeId, this.token);
    try {
      const ws = new WebSocket(url, { handshakeTimeout: 8000, family: 4, perMessageDeflate: false });
      this.ws = ws;

      ws.on('open', () => {
        if (this.stopped) {
          ws.close();
          return;
        }
        disableNagle(ws);
        this.setConnected(true);
        if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WS_OPEN) {
            try {
              this.ws.send('ping');
            } catch {
            }
          }
        }, KEEPALIVE_INTERVAL_MS);
      });

      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = typeof data === 'string' ? data : toBuffer(data)?.toString('utf8');
          if (text && text.startsWith('{')) {
            void this.handleSignalText(text);
          }
          return;
        }
        const buf = toBuffer(data);
        if (!buf || buf.length <= 4) return;
        const sessionId = buf.readUInt32BE(0);
        const payload = buf.subarray(4);
        this.forwardToLocalWg(sessionId, payload);
      });

      ws.on('close', () => {
        this.setConnected(false);
        if (this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = null;
        }
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });

      ws.on('error', () => {
      });
    } catch {
      this.setConnected(false);
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_DELAY_MS);
  }

  private forwardToLocalWg(sessionId: number, payload: Buffer): void {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      const sock = dgram.createSocket('udp4');
      entry = { sock, ready: false, queue: [], lastActive: Date.now() };
      this.sessions.set(sessionId, entry);
      sock.on('message', (msg) => {
        const cur = this.sessions.get(sessionId);
        if (cur) cur.lastActive = Date.now();
        if (this.ws && this.ws.readyState === WS_OPEN) {
          if (shouldDropForBackpressure(this.ws, msg)) return;
          const frame = Buffer.allocUnsafe(4 + msg.length);
          frame.writeUInt32BE(sessionId, 0);
          msg.copy(frame, 4);
          try {
            this.ws.send(frame, { binary: true, compress: false });
          } catch {
          }
        }
      });
      sock.on('error', () => {
        try {
          sock.close();
        } catch {
        }
        this.sessions.delete(sessionId);
      });
      const currentEntry = entry;
      sock.bind(0, '127.0.0.1', () => {
        currentEntry.ready = true;
        while (currentEntry.queue.length > 0) {
          const pkt = currentEntry.queue.shift();
          if (pkt) sock.send(pkt, this.localWgPort, '127.0.0.1');
        }
      });
    }
    entry.lastActive = Date.now();
    if (entry.ready) {
      entry.sock.send(payload, this.localWgPort, '127.0.0.1');
    } else if (entry.queue.length < 32) {
      entry.queue.push(Buffer.from(payload));
    }
  }

  private sendSignal(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
      } catch {
      }
    }
  }

  private closePunchSession(sessionId: number): void {
    const entry = this.punchSessions.get(sessionId);
    if (!entry) return;
    this.punchSessions.delete(sessionId);
    if (entry.punchTimer) clearInterval(entry.punchTimer);
    if (entry.keepaliveTimer) clearInterval(entry.keepaliveTimer);
    try {
      entry.extSock.close();
    } catch {
    }
    try {
      entry.localSock.close();
    } catch {
    }
  }

  private async handleSignalText(text: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type !== 'punch_init') return;
    const sessionId = typeof msg.session_id === 'number' ? msg.session_id : null;
    const consumerIp = typeof msg.ip === 'string' ? msg.ip.trim() : '';
    const consumerPort = typeof msg.port === 'number' ? msg.port : 0;
    const token = typeof msg.token === 'string' && msg.token.length >= 8 ? msg.token : '';
    if (
      sessionId === null ||
      !/^\d+\.\d+\.\d+\.\d+$/.test(consumerIp) ||
      consumerPort <= 0 ||
      consumerPort > 65535 ||
      !token
    ) {
      return;
    }

    this.closePunchSession(sessionId);

    const extSock = dgram.createSocket('udp4');
    const localSock = dgram.createSocket('udp4');
    const session: ProviderPunchSession = {
      sessionId,
      token,
      extSock,
      localSock,
      localReady: false,
      localQueue: [],
      peerIp: consumerIp,
      peerPort: consumerPort,
      established: false,
      lastActive: Date.now(),
      punchTimer: null,
      keepaliveTimer: null,
    };
    this.punchSessions.set(sessionId, session);

    extSock.on('error', () => this.closePunchSession(sessionId));
    localSock.on('error', () => this.closePunchSession(sessionId));

    try {
      await new Promise<void>((resolve, reject) => {
        extSock.once('error', reject);
        extSock.bind(0, '0.0.0.0', () => {
          extSock.removeListener('error', reject);
          resolve();
        });
      });

      const mapped = await discoverStunEndpoint(extSock, undefined, 1800);
      if (!mapped || this.stopped || !this.punchSessions.has(sessionId)) {
        this.sendSignal({ type: 'punch_error', session_id: sessionId, reason: 'stun_failed' });
        this.closePunchSession(sessionId);
        return;
      }

      localSock.on('message', (wgMsg) => {
        session.lastActive = Date.now();
        if (!session.established) return;
        try {
          extSock.send(wgMsg, session.peerPort, session.peerIp);
        } catch {
        }
      });

      localSock.bind(0, '127.0.0.1', () => {
        session.localReady = true;
        while (session.localQueue.length > 0) {
          const pkt = session.localQueue.shift();
          if (pkt) localSock.send(pkt, this.localWgPort, '127.0.0.1');
        }
      });

      const punchPkt = buildPunchControlPacket(PUNCH_PREFIX, token);
      const pongPkt = buildPunchControlPacket(PONG_PREFIX, token);
      const keepPkt = buildPunchControlPacket(KEEP_PREFIX, token);

      extSock.on('message', (pkt, rinfo) => {
        const ctrl = parsePunchControlPacket(pkt);
        if (ctrl) {
          if (ctrl.token !== token) return;
          session.lastActive = Date.now();
          session.peerIp = rinfo.address;
          session.peerPort = rinfo.port;
          if (!session.established) {
            session.established = true;
            if (session.punchTimer) {
              clearInterval(session.punchTimer);
              session.punchTimer = null;
            }
            session.keepaliveTimer = setInterval(() => {
              if (!this.punchSessions.has(sessionId)) return;
              try {
                extSock.send(keepPkt, session.peerPort, session.peerIp);
              } catch {
              }
            }, KEEPALIVE_INTERVAL_MS);
          }
          if (ctrl.kind === 'punch') {
            try {
              extSock.send(pongPkt, session.peerPort, session.peerIp);
            } catch {
            }
          }
          return;
        }

        if (!session.established) return;
        if (rinfo.address !== session.peerIp || rinfo.port !== session.peerPort) {
          // Allow NAT rebind if consumer port shifts slightly on same IP
          if (rinfo.address === session.peerIp) {
            session.peerPort = rinfo.port;
          } else {
            return;
          }
        }
        session.lastActive = Date.now();
        if (session.localReady) {
          localSock.send(pkt, this.localWgPort, '127.0.0.1');
        } else if (session.localQueue.length < 32) {
          session.localQueue.push(Buffer.from(pkt));
        }
      });

      this.sendSignal({
        type: 'punch_ready',
        session_id: sessionId,
        ip: mapped.ip,
        port: mapped.port,
        token,
      });

      let attempts = 0;
      const sendPunch = () => {
        if (!this.punchSessions.has(sessionId) || session.established || attempts >= 22) {
          if (session.punchTimer) {
            clearInterval(session.punchTimer);
            session.punchTimer = null;
          }
          return;
        }
        attempts += 1;
        try {
          extSock.send(punchPkt, session.peerPort, session.peerIp);
        } catch {
        }
      };
      sendPunch();
      session.punchTimer = setInterval(sendPunch, 150);
    } catch {
      this.sendSignal({ type: 'punch_error', session_id: sessionId, reason: 'provider_error' });
      this.closePunchSession(sessionId);
    }
  }

  private cleanupIdleSessions(): void {
    const now = Date.now();
    for (const [sid, entry] of this.sessions.entries()) {
      if (now - entry.lastActive > SESSION_IDLE_MS) {
        try {
          entry.sock.close();
        } catch {
        }
        this.sessions.delete(sid);
      }
    }
    for (const [sid, entry] of this.punchSessions.entries()) {
      const limit = entry.established ? SESSION_IDLE_MS : PUNCH_UNESTABLISHED_IDLE_MS;
      if (now - entry.lastActive > limit) {
        this.closePunchSession(sid);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.setConnected(false);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Provider stopped');
      } catch {
      }
      this.ws = null;
    }
    for (const entry of this.sessions.values()) {
      try {
        entry.sock.close();
      } catch {
      }
    }
    this.sessions.clear();
    for (const sid of Array.from(this.punchSessions.keys())) {
      this.closePunchSession(sid);
    }
  }
}

export class ConsumerHolePunchBridge implements ConsumerTransportBridge {
  readonly kind: ConsumerTransportKind = 'udp-hole-punch';

  private localSock: dgram.Socket | null = null;
  private extSock: dgram.Socket | null = null;
  private signalWs: WebSocket | null = null;
  private localPort = 0;
  private wgPeerPort: number | null = null;
  private peerIp: string | null = null;
  private peerPort: number | null = null;
  private stopped = false;
  private punchTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private tempRoutes: string[] = [];
  private peerRoutes: string[] = [];

  constructor(
    private readonly apiBase: string,
    private readonly token: string,
    private readonly nodeId: string,
    private readonly bypassInfo: RelayBypassInfo | null
  ) {}

  getLocalPort(): number {
    return this.localPort;
  }

  getPeerEndpoint(): string | null {
    return this.peerIp && this.peerPort ? `${this.peerIp}:${this.peerPort}` : null;
  }

  async start(): Promise<number> {
    this.stopped = false;
    try {
      const stunTargets =
        this.bypassInfo?.stunTargets && this.bypassInfo.stunTargets.length > 0
          ? this.bypassInfo.stunTargets
          : await resolveStunServers();

      const tempIps = [
        ...(this.bypassInfo?.ips ?? []),
        ...stunTargets.map((s) => s.ip),
      ];
      this.tempRoutes = await addBypassRoutesForIps(
        tempIps,
        this.bypassInfo?.gateway ?? null,
        this.bypassInfo?.ifIndex ?? null
      );

      const localSock = dgram.createSocket('udp4');
      this.localSock = localSock;
      await new Promise<void>((resolve, reject) => {
        localSock.once('error', reject);
        localSock.bind(0, '127.0.0.1', () => {
          localSock.removeListener('error', reject);
          localSock.on('error', () => undefined);
          const addr = localSock.address();
          this.localPort = typeof addr === 'object' ? addr.port : 0;
          resolve();
        });
      });

      const extSock = dgram.createSocket('udp4');
      this.extSock = extSock;
      await new Promise<void>((resolve, reject) => {
        extSock.once('error', reject);
        extSock.bind(0, '0.0.0.0', () => {
          extSock.removeListener('error', reject);
          extSock.on('error', () => undefined);
          resolve();
        });
      });

      const myMapped = await discoverStunEndpoint(extSock, stunTargets, 1800);
      if (!myMapped) {
        throw new Error('STUN 공인 주소 확인 실패');
      }

      const punchToken = crypto.randomBytes(8).toString('hex');
      const providerEndpoint = await this.exchangePunchSignal(myMapped.ip, myMapped.port, punchToken);

      if (this.stopped) {
        throw new Error('홀펀칭 중단됨');
      }

      this.peerRoutes = await addBypassRoutesForIps(
        [providerEndpoint.ip],
        this.bypassInfo?.gateway ?? null,
        this.bypassInfo?.ifIndex ?? null
      );

      const confirmed = await this.performUdpPunch(
        extSock,
        providerEndpoint.ip,
        providerEndpoint.port,
        punchToken,
        3200
      );

      if (this.stopped) {
        throw new Error('홀펀칭 중단됨');
      }

      this.peerIp = confirmed.ip;
      this.peerPort = confirmed.port;

      // Signaling server is no longer needed once direct P2P UDP hole is established!
      this.closeSignalWs();

      // Remove temporary relay/STUN routes while keeping the direct provider bypass route.
      const routesToDrop = this.tempRoutes.filter((ip) => !this.peerRoutes.includes(ip));
      this.tempRoutes = [];
      if (routesToDrop.length > 0) {
        await removeHostBypassRoutes(routesToDrop);
      }

      const keepPkt = buildPunchControlPacket(KEEP_PREFIX, punchToken);
      const pongPkt = buildPunchControlPacket(PONG_PREFIX, punchToken);

      localSock.on('message', (msg, rinfo) => {
        this.wgPeerPort = rinfo.port;
        if (this.extSock && this.peerIp && this.peerPort) {
          try {
            this.extSock.send(msg, this.peerPort, this.peerIp);
          } catch {
          }
        }
      });

      extSock.on('message', (msg, rinfo) => {
        const ctrl = parsePunchControlPacket(msg);
        if (ctrl) {
          if (ctrl.token === punchToken && ctrl.kind === 'punch' && this.extSock) {
            try {
              this.extSock.send(pongPkt, rinfo.port, rinfo.address);
            } catch {
            }
          }
          return;
        }
        if (rinfo.address === this.peerIp) {
          this.peerPort = rinfo.port;
        } else {
          return;
        }
        if (this.localSock && this.wgPeerPort) {
          try {
            this.localSock.send(msg, this.wgPeerPort, '127.0.0.1');
          } catch {
          }
        }
      });

      this.keepaliveTimer = setInterval(() => {
        if (this.extSock && this.peerIp && this.peerPort) {
          try {
            this.extSock.send(keepPkt, this.peerPort, this.peerIp);
          } catch {
          }
        }
      }, KEEPALIVE_INTERVAL_MS);

      return this.localPort;
    } catch (err) {
      await this.stop().catch(() => undefined);
      throw err;
    }
  }

  private closeSignalWs(): void {
    if (this.signalWs) {
      try {
        this.signalWs.close(1000, 'Signaling complete');
      } catch {
      }
      this.signalWs = null;
    }
  }

  private exchangePunchSignal(
    myIp: string,
    myPort: number,
    punchToken: string
  ): Promise<{ ip: string; port: number }> {
    return new Promise<{ ip: string; port: number }>((resolve, reject) => {
      const url = buildRelayWsUrl(this.apiBase, 'consumer', this.nodeId, this.token);
      const pinnedIp = this.bypassInfo?.ips?.[0];
      const wsOpts: WebSocket.ClientOptions = {
        handshakeTimeout: 5000,
        family: 4,
        perMessageDeflate: false,
        ...(pinnedIp
          ? {
              lookup: (_hostname: string, options: unknown, callback: unknown) => {
                if (typeof options === 'object' && options && (options as { all?: boolean }).all) {
                  (callback as unknown as (err: null, addrs: Array<{ address: string; family: number }>) => void)(
                    null,
                    [{ address: pinnedIp, family: 4 }]
                  );
                } else {
                  (callback as unknown as (err: null, addr: string, family: number) => void)(null, pinnedIp, 4);
                }
              },
            }
          : {}),
      };

      let settled = false;
      const done = (err: Error | null, res?: { ip: string; port: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(res!);
      };

      const timer = setTimeout(() => done(new Error('홀펀칭 시그널링 시간 초과')), 4500);
      const ws = new WebSocket(url, wsOpts);
      this.signalWs = ws;

      ws.on('open', () => {
        try {
          ws.send(JSON.stringify({ type: 'punch_init', ip: myIp, port: myPort, token: punchToken }));
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = typeof data === 'string' ? data : toBuffer(data)?.toString('utf8');
        if (!text || !text.startsWith('{')) return;
        try {
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.type === 'punch_ready') {
            const ip = typeof msg.ip === 'string' ? msg.ip.trim() : '';
            const port = typeof msg.port === 'number' ? msg.port : 0;
            if (/^\d+\.\d+\.\d+\.\d+$/.test(ip) && port > 0 && port <= 65535) {
              done(null, { ip, port });
            }
          } else if (msg.type === 'punch_error') {
            done(new Error(`제공자 홀펀칭 준비 실패 (${String(msg.reason || 'unknown')})`));
          }
        } catch {
        }
      });

      ws.on('close', () => {
        done(new Error('시그널링 연결 종료'));
      });

      ws.on('error', (err) => {
        done(new Error(`시그널링 오류: ${err.message}`));
      });
    });
  }

  private performUdpPunch(
    extSock: dgram.Socket,
    targetIp: string,
    targetPort: number,
    punchToken: string,
    timeoutMs: number
  ): Promise<{ ip: string; port: number }> {
    return new Promise<{ ip: string; port: number }>((resolve, reject) => {
      const punchPkt = buildPunchControlPacket(PUNCH_PREFIX, punchToken);
      const pongPkt = buildPunchControlPacket(PONG_PREFIX, punchToken);
      let settled = false;

      const cleanup = () => {
        if (this.punchTimer) {
          clearInterval(this.punchTimer);
          this.punchTimer = null;
        }
        extSock.removeListener('message', onMsg);
      };

      const finish = (err: Error | null, res?: { ip: string; port: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        if (err) reject(err);
        else resolve(res!);
      };

      const onMsg = (pkt: Buffer, rinfo: dgram.RemoteInfo) => {
        const ctrl = parsePunchControlPacket(pkt);
        if (!ctrl || ctrl.token !== punchToken) return;
        if (ctrl.kind === 'punch' || ctrl.kind === 'pong') {
          try {
            extSock.send(pongPkt, rinfo.port, rinfo.address);
          } catch {
          }
          finish(null, { ip: rinfo.address, port: rinfo.port });
        }
      };

      const timer = setTimeout(() => finish(new Error('UDP 홀펀칭 응답 없음 (Symmetric NAT 또는 UDP 차단)')), timeoutMs);
      extSock.on('message', onMsg);

      const sendPunch = () => {
        if (settled || this.stopped) return;
        try {
          extSock.send(punchPkt, targetPort, targetIp);
        } catch {
        }
      };
      sendPunch();
      this.punchTimer = setInterval(sendPunch, 150);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.punchTimer) {
      clearInterval(this.punchTimer);
      this.punchTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.closeSignalWs();
    if (this.extSock) {
      try {
        this.extSock.close();
      } catch {
      }
      this.extSock = null;
    }
    if (this.localSock) {
      try {
        this.localSock.close();
      } catch {
      }
      this.localSock = null;
    }
    const allRoutes = Array.from(new Set([...this.tempRoutes, ...this.peerRoutes]));
    this.tempRoutes = [];
    this.peerRoutes = [];
    if (allRoutes.length > 0) {
      await removeHostBypassRoutes(allRoutes);
    }
  }
}

export class ConsumerRelayBridge implements ConsumerTransportBridge {
  readonly kind: ConsumerTransportKind = 'ws-relay';
  private sock: dgram.Socket | null = null;
  private ws: WebSocket | null = null;
  private localPort = 0;
  private wgPeerPort: number | null = null;
  private stopped = false;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private addedRoutes: string[] = [];

  constructor(
    private readonly apiBase: string,
    private readonly token: string,
    private readonly nodeId: string,
    private readonly bypassInfo: RelayBypassInfo | null
  ) {}

  getLocalPort(): number {
    return this.localPort;
  }

  async start(): Promise<number> {
    this.stopped = false;
    this.addedRoutes = await addHostBypassRoutes(this.bypassInfo);

    await new Promise<void>((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.sock = sock;
      sock.once('error', reject);
      sock.on('message', (msg, rinfo) => {
        this.wgPeerPort = rinfo.port;
        if (this.ws && this.ws.readyState === WS_OPEN) {
          if (shouldDropForBackpressure(this.ws, msg)) return;
          try {
            this.ws.send(msg, { binary: true, compress: false });
          } catch {
          }
        }
      });
      sock.bind(0, '127.0.0.1', () => {
        sock.removeListener('error', reject);
        sock.on('error', () => undefined);
        const addr = sock.address();
        this.localPort = typeof addr === 'object' ? addr.port : 0;
        resolve();
      });
    });

    await this.connectWs(true);
    return this.localPort;
  }

  private connectWs(waitForInitialOpen: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.stopped) {
        resolve();
        return;
      }
      const url = buildRelayWsUrl(this.apiBase, 'consumer', this.nodeId, this.token);
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err && waitForInitialOpen) reject(err);
        else resolve();
      };

      const timer = waitForInitialOpen
        ? setTimeout(() => done(new Error('릴레이 서버 연결 시간 초과')), 9000)
        : null;

      try {
        const pinnedIp = this.bypassInfo?.ips?.[0];
        const wsOpts: WebSocket.ClientOptions = {
          handshakeTimeout: 8000,
          family: 4,
          perMessageDeflate: false,
          ...(pinnedIp
            ? {
                lookup: (_hostname: string, options: unknown, callback: unknown) => {
                  if (typeof options === 'object' && options && (options as { all?: boolean }).all) {
                    (callback as unknown as (err: null, addrs: Array<{ address: string; family: number }>) => void)(
                      null,
                      [{ address: pinnedIp, family: 4 }]
                    );
                  } else {
                    (callback as unknown as (err: null, addr: string, family: number) => void)(null, pinnedIp, 4);
                  }
                },
              }
            : {}),
        };
        const ws = new WebSocket(url, wsOpts);
        this.ws = ws;

        ws.on('open', () => {
          if (timer) clearTimeout(timer);
          if (this.stopped) {
            ws.close();
            done();
            return;
          }
          disableNagle(ws);
          if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WS_OPEN) {
              try {
                this.ws.send('ping');
              } catch {
              }
            }
          }, KEEPALIVE_INTERVAL_MS);
          done();
        });

        ws.on('message', (data, isBinary) => {
          if (!isBinary) return;
          const buf = toBuffer(data);
          if (!buf || !this.sock || !this.wgPeerPort) return;
          this.sock.send(buf, this.wgPeerPort, '127.0.0.1');
        });

        ws.on('close', (code, reasonBuf) => {
          if (timer) clearTimeout(timer);
          if (this.keepaliveTimer) {
            clearInterval(this.keepaliveTimer);
            this.keepaliveTimer = null;
          }
          const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
          done(new Error(`릴레이 종료 (${code}${reason ? `: ${reason}` : ''})`));
          if (!this.stopped) {
            this.scheduleReconnect();
          }
        });

        ws.on('error', (err) => {
          if (timer) clearTimeout(timer);
          done(new Error(`릴레이 소켓 오류: ${err.message}`));
        });
      } catch (err) {
        if (timer) clearTimeout(timer);
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectWs(false);
    }, RECONNECT_DELAY_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Consumer disconnected');
      } catch {
      }
      this.ws = null;
    }
    if (this.sock) {
      try {
        this.sock.close();
      } catch {
      }
      this.sock = null;
    }
    if (this.addedRoutes.length > 0) {
      const toRemove = this.addedRoutes;
      this.addedRoutes = [];
      await removeHostBypassRoutes(toRemove);
    }
  }
}
