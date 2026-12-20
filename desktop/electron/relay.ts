/**
 * WebSocket-over-HTTPS UDP Relay bridges for 3004 dVPN.
 *
 * Allows Provider and Consumer nodes behind Double-NAT, CGNAT, or strict UDP-blocking
 * firewalls to establish end-to-end encrypted WireGuard tunnels through the central
 * FastAPI control plane (including Cloudflare Quick/Named HTTPS tunnels) with zero
 * router port-forwarding.
 */
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);

const WS_OPEN = WebSocket.OPEN;
const KEEPALIVE_INTERVAL_MS = 20_000;
const RECONNECT_DELAY_MS = 3_000;
const SESSION_IDLE_MS = 5 * 60_000;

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
    const [records, routeInfo] = await Promise.all([
      dns.promises.lookup(hostname, { all: true, family: 4 }).catch(() => []),
      detectDefaultIpv4Route(),
    ]);
    const ips = Array.from(new Set(records.map((r) => r.address))).filter(
      (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !ip.startsWith('127.')
    );
    return { hostname, ips, gateway: routeInfo.gateway, ifIndex: routeInfo.ifIndex };
  } catch {
    return null;
  }
}

async function addHostBypassRoutes(info: RelayBypassInfo | null): Promise<string[]> {
  if (!info || !info.gateway || info.ips.length === 0) return [];
  const added: string[] = [];
  for (const ip of info.ips) {
    try {
      if (process.platform === 'win32') {
        await execFileAsync('route.exe', ['DELETE', ip], { windowsHide: true, timeout: 3000 }).catch(() => undefined);
        const args = ['ADD', ip, 'MASK', '255.255.255.255', info.gateway, 'METRIC', '5'];
        if (info.ifIndex) {
          args.push('IF', String(info.ifIndex));
        }
        await execFileAsync('route.exe', args, {
          windowsHide: true,
          timeout: 3000,
        });
      } else if (process.platform === 'darwin') {
        await execFileAsync('/sbin/route', ['-n', 'delete', '-host', ip], { timeout: 3000 }).catch(() => undefined);
        await execFileAsync('/sbin/route', ['-n', 'add', '-host', ip, info.gateway], { timeout: 3000 });
      } else {
        await execFileAsync('ip', ['route', 'replace', `${ip}/32`, 'via', info.gateway], { timeout: 3000 });
      }
      added.push(ip);
    } catch {
      // ignore individual route failure
    }
  }
  return added;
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
      // ignore
    }
  }
}

/**
 * Runs on the Provider side: keeps a persistent WebSocket to the central server and
 * demultiplexes incoming [4B sessionId][WG payload] frames to per-session local UDP
 * sockets aimed at 127.0.0.1:<localWgPort>.
 */
export class ProviderRelayBridge {
  private ws: WebSocket | null = null;
  private stopped = false;
  private connected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private gcTimer: NodeJS.Timeout | null = null;
  private sessions = new Map<number, { sock: dgram.Socket; ready: boolean; queue: Buffer[]; lastActive: number }>();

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
      const ws = new WebSocket(url, { handshakeTimeout: 8000, family: 4 });
      this.ws = ws;

      ws.on('open', () => {
        if (this.stopped) {
          ws.close();
          return;
        }
        this.setConnected(true);
        if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WS_OPEN) {
            try {
              this.ws.send('ping');
            } catch {
              // ignore
            }
          }
        }, KEEPALIVE_INTERVAL_MS);
      });

      ws.on('message', (data, isBinary) => {
        if (!isBinary) return;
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
        // close event handles reconnect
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
          const frame = Buffer.allocUnsafe(4 + msg.length);
          frame.writeUInt32BE(sessionId, 0);
          msg.copy(frame, 4);
          try {
            this.ws.send(frame);
          } catch {
            // ignore transient send error
          }
        }
      });
      sock.on('error', () => {
        try {
          sock.close();
        } catch {
          // ignore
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

  private cleanupIdleSessions(): void {
    const now = Date.now();
    for (const [sid, entry] of this.sessions.entries()) {
      if (now - entry.lastActive > SESSION_IDLE_MS) {
        try {
          entry.sock.close();
        } catch {
          // ignore
        }
        this.sessions.delete(sid);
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
        // ignore
      }
      this.ws = null;
    }
    for (const entry of this.sessions.values()) {
      try {
        entry.sock.close();
      } catch {
        // ignore
      }
    }
    this.sessions.clear();
  }
}

/**
 * Runs on the Consumer side when direct P2P UDP fails:
 * 1) Installs /32 host bypass routes for the control-plane relay host so WebSocket
 *    traffic never loops back into the WireGuard 0.0.0.0/0 tunnel.
 * 2) Binds a local UDP socket (127.0.0.1:<localPort>) and bridges raw WireGuard
 *    datagrams over WSS to /api/v1/relay/consumer/<nodeId>.
 */
export class ConsumerRelayBridge {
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

    // 1. Bind local UDP listener on 127.0.0.1
    await new Promise<void>((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.sock = sock;
      sock.once('error', reject);
      sock.on('message', (msg, rinfo) => {
        this.wgPeerPort = rinfo.port;
        if (this.ws && this.ws.readyState === WS_OPEN) {
          try {
            this.ws.send(msg);
          } catch {
            // ignore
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

    // 2. Connect initial WebSocket and wait up to 5s for open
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
          if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WS_OPEN) {
              try {
                this.ws.send('ping');
              } catch {
                // ignore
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
        // ignore
      }
      this.ws = null;
    }
    if (this.sock) {
      try {
        this.sock.close();
      } catch {
        // ignore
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
