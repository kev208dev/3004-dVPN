import crypto from 'crypto';
import dgram from 'dgram';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { ProviderRelayBridge } from './relay';

const execFileAsync = promisify(execFile);

const PROVIDER_WIN_TUNNEL = '3004dVPNProvider';
const PROVIDER_LINUX_IFACE = 'wg3004p';
const PROVIDER_SUBNET = '10.182.0.0/24';
const PROVIDER_SERVER_IP = '10.182.0.1';
const PROVIDER_DEFAULT_PORT = 51821;
const WIN_NETNAT_NAME = 'VPN3004ProviderNAT';

export interface ProviderRuntimeState {
  active: boolean;
  starting: boolean;
  firewallActive: boolean;
  mystIdentity: string | null;
  publicKey: string | null;
  endpoint: string | null;
  upnpMapped: boolean;
  relayConnected?: boolean;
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
  customEndpoint?: string;
  listenPort?: number;
}

export interface DvpnControllerHooks {
  onProviderStateChange: (state: ProviderRuntimeState) => void;
  getDataDir: () => string;
  ensureWindowsWireGuard: () => Promise<string>;
  findWindowsWgExe: () => string | null;
  enableMacFirewall: (iface: string) => Promise<void>;
  disableMacFirewall: () => Promise<void>;
  startMacProvider?: (configText: string) => Promise<void>;
  stopMacProvider?: () => Promise<void>;
  setMacProviderPeer?: (publicKey: string, allowedIp: string, presharedKey: string) => Promise<void>;
  removeMacProviderPeer?: (publicKey: string) => Promise<void>;
  readMacProviderTransfer?: () => Promise<string>;
  beforeConnectP2P: () => Promise<void>;
  afterDisconnectP2P: () => Promise<void>;
}

interface DesiredPeer {
  device_id: number;
  user_id: number;
  username: string;
  device_name: string;
  public_key: string;
  preshared_key: string;
  assigned_ip: string;
}

interface UpnpControlInfo {
  controlUrl: string;
  serviceType: string;
  localIp: string;
}

function generateX25519Keypair(): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const rawPriv = (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer)
    .subarray(-32)
    .toString('base64');
  const rawPub = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer)
    .subarray(-32)
    .toString('base64');
  return { privateKey: rawPriv, publicKey: rawPub };
}

function getLocalLanIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        return info.address;
      }
    }
  }
  return null;
}

async function discoverUpnpControl(): Promise<UpnpControlInfo | null> {
  const localIp = getLocalLanIpv4();
  if (!localIp) return null;

  const location = await new Promise<string | null>((resolve) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), 1800);
    sock.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    sock.on('message', (msg) => {
      const text = msg.toString('utf-8');
      const m = text.match(/^LOCATION:\s*(.+)$/im);
      if (m && m[1]) {
        clearTimeout(timer);
        finish(m[1].trim());
      }
    });

    const query = [
      'M-SEARCH * HTTP/1.1',
      'HOST: 239.255.255.250:1900',
      'MAN: "ssdp:discover"',
      'MX: 1',
      'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1',
      '',
      '',
    ].join('\r\n');

    sock.bind(0, () => {
      sock.send(Buffer.from(query, 'utf-8'), 1900, '239.255.255.250', (err) => {
        if (err) {
          clearTimeout(timer);
          finish(null);
        }
      });
    });
  });

  if (!location) return null;

  try {
    const res = await fetch(location, { signal: AbortSignal.timeout(2200) });
    if (!res.ok) return null;
    const xml = await res.text();
    const serviceRegex = /<service>([\s\S]*?)<\/service>/gi;
    let match: RegExpExecArray | null;
    while ((match = serviceRegex.exec(xml)) !== null) {
      const block = match[1];
      const typeMatch = block.match(/<serviceType>([^<]+)<\/serviceType>/i);
      const ctrlMatch = block.match(/<controlURL>([^<]+)<\/controlURL>/i);
      if (!typeMatch || !ctrlMatch) continue;
      const st = typeMatch[1].trim();
      if (
        st.includes('WANIPConnection') ||
        st.includes('WANPPPConnection')
      ) {
        const resolvedUrl = new URL(ctrlMatch[1].trim(), location).toString();
        return { controlUrl: resolvedUrl, serviceType: st, localIp };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function tryUpnpAddUdpMapping(
  ctrl: UpnpControlInfo,
  port: number
): Promise<boolean> {
  const soap =
    `<?xml version="1.0"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body>` +
    `<u:AddPortMapping xmlns:u="${ctrl.serviceType}">` +
    `<NewRemoteHost></NewRemoteHost>` +
    `<NewExternalPort>${port}</NewExternalPort>` +
    `<NewProtocol>UDP</NewProtocol>` +
    `<NewInternalPort>${port}</NewInternalPort>` +
    `<NewInternalClient>${ctrl.localIp}</NewInternalClient>` +
    `<NewEnabled>1</NewEnabled>` +
    `<NewPortMappingDescription>3004 dVPN WireGuard Provider</NewPortMappingDescription>` +
    `<NewLeaseDuration>3600</NewLeaseDuration>` +
    `</u:AddPortMapping>` +
    `</s:Body></s:Envelope>`;
  try {
    const res = await fetch(ctrl.controlUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPAction: `"${ctrl.serviceType}#AddPortMapping"`,
      },
      body: soap,
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function tryUpnpDeleteUdpMapping(
  ctrl: UpnpControlInfo,
  port: number
): Promise<void> {
  const soap =
    `<?xml version="1.0"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body>` +
    `<u:DeletePortMapping xmlns:u="${ctrl.serviceType}">` +
    `<NewRemoteHost></NewRemoteHost>` +
    `<NewExternalPort>${port}</NewExternalPort>` +
    `<NewProtocol>UDP</NewProtocol>` +
    `</u:DeletePortMapping>` +
    `</s:Body></s:Envelope>`;
  try {
    await fetch(ctrl.controlUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPAction: `"${ctrl.serviceType}#DeletePortMapping"`,
      },
      body: soap,
      signal: AbortSignal.timeout(2000),
    });
  } catch {
  }
}

async function detectPublicIpv4(apiBase: string): Promise<string | null> {
  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const data = (await res.json()) as { ip?: string };
      if (data.ip && /^\d+\.\d+\.\d+\.\d+$/.test(data.ip.trim())) {
        return data.ip.trim();
      }
    }
  } catch {
  }
  try {
    const res = await fetch('https://checkip.amazonaws.com', { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const txt = (await res.text()).trim();
      if (/^\d+\.\d+\.\d+\.\d+$/.test(txt)) return txt;
    }
  } catch {
  }
  try {
    const res = await fetch(`${apiBase}/api/v1/my-ip`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const data = (await res.json()) as { ip?: string };
      if (data.ip && /^\d+\.\d+\.\d+\.\d+$/.test(data.ip.trim())) {
        return data.ip.trim();
      }
    }
  } catch {
  }
  return null;
}

export class ElectronDvpnController {
  private readonly hooks: DvpnControllerHooks;

  private workerTimer: NodeJS.Timeout | null = null;
  private tickCount = 0;
  private tickInFlight = false;
  private activeApiBase: string | null = null;
  private activeToken: string | null = null;
  private activeNodeId: string | null = null;
  private activeNodeName: string | null = null;
  private activeListenPort: number = PROVIDER_DEFAULT_PORT;
  private activeUpnpCtrl: UpnpControlInfo | null = null;
  private relayBridge: ProviderRelayBridge | null = null;
  private providerKeypair: { privateKey: string; publicKey: string } | null = null;
  private appliedPeers = new Map<string, DesiredPeer>();
  private prevPeerTransfer = new Map<string, { rx: number; tx: number }>();

  private providerState: ProviderRuntimeState = {
    active: false,
    starting: false,
    firewallActive: false,
    mystIdentity: null,
    publicKey: null,
    endpoint: null,
    upnpMapped: false,
    relayConnected: false,
    activeSessions: 0,
    sharedBytes: 0,
    earnedPoints: 0,
    lastError: null,
  };

  constructor(hooks: DvpnControllerHooks) {
    this.hooks = hooks;
  }

  getProviderState(): ProviderRuntimeState {
    return { ...this.providerState };
  }

  isP2PConnected(): boolean {
    return false;
  }

  private emitProviderState(patch?: Partial<ProviderRuntimeState>): ProviderRuntimeState {
    if (patch) {
      this.providerState = { ...this.providerState, ...patch };
    }
    const snapshot = { ...this.providerState };
    this.hooks.onProviderStateChange(snapshot);
    return snapshot;
  }

  private getOrCreateProviderKeys(): { privateKey: string; publicKey: string } {
    if (this.providerKeypair) return this.providerKeypair;
    const keyFile = path.join(this.hooks.getDataDir(), 'provider_key.json');
    try {
      if (fs.existsSync(keyFile)) {
        const parsed = JSON.parse(fs.readFileSync(keyFile, 'utf-8')) as {
          privateKey?: string;
          publicKey?: string;
        };
        if (parsed.privateKey && parsed.publicKey) {
          this.providerKeypair = {
            privateKey: parsed.privateKey,
            publicKey: parsed.publicKey,
          };
          return this.providerKeypair;
        }
      }
    } catch {
    }
    const kp = generateX25519Keypair();
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, JSON.stringify(kp, null, 2), { mode: 0o600 });
    this.providerKeypair = kp;
    return kp;
  }

  private async windowsProviderServiceExists(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(
        'sc.exe',
        ['query', `WireGuardTunnel$${PROVIDER_WIN_TUNNEL}`],
        { windowsHide: true, timeout: 4000 }
      );
      return stdout.includes('SERVICE_NAME');
    } catch {
      return false;
    }
  }

  private async startWireGuardProviderInterface(
    privateKey: string,
    listenPort: number
  ): Promise<void> {
    const tunnelDir = path.join(this.hooks.getDataDir(), 'tunnels');
    fs.mkdirSync(tunnelDir, { recursive: true });

    const confContent = [
      '[Interface]',
      `PrivateKey = ${privateKey}`,
      `Address = ${PROVIDER_SERVER_IP}/24`,
      `ListenPort = ${listenPort}`,
      '',
    ].join('\n');

    if (process.platform === 'win32') {
      const wgExe = await this.hooks.ensureWindowsWireGuard();
      const confPath = path.join(tunnelDir, `${PROVIDER_WIN_TUNNEL}.conf`);
      fs.writeFileSync(confPath, confContent, { encoding: 'ascii', mode: 0o600 });

      if (await this.windowsProviderServiceExists()) {
        await execFileAsync(wgExe, ['/uninstalltunnelservice', PROVIDER_WIN_TUNNEL], {
          windowsHide: true,
          timeout: 15000,
        }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 800));
      }

      await execFileAsync(wgExe, ['/installtunnelservice', confPath], {
        windowsHide: true,
        timeout: 20000,
      });

      const wgCli = this.hooks.findWindowsWgExe();
      for (let i = 0; i < 16; i++) {
        if (wgCli) {
          try {
            await execFileAsync(wgCli, ['show', PROVIDER_WIN_TUNNEL], {
              windowsHide: true,
              timeout: 2500,
            });
            break;
          } catch {
          }
        }
        await new Promise((r) => setTimeout(r, 400));
      }

      const psScript = [
        `$ErrorActionPreference = 'Stop'`,
        `$prov = Get-NetIPInterface -InterfaceAlias '${PROVIDER_WIN_TUNNEL}' -AddressFamily IPv4 -ErrorAction SilentlyContinue`,
        `if ($prov) { Set-NetIPInterface -InterfaceIndex $prov.InterfaceIndex -AddressFamily IPv4 -Forwarding Enabled -ErrorAction SilentlyContinue }`,
        `Set-NetConnectionProfile -InterfaceAlias '${PROVIDER_WIN_TUNNEL}' -NetworkCategory Private -ErrorAction SilentlyContinue`,
        `$defRoute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1`,
        `$defIdx = if ($defRoute) { $defRoute.InterfaceIndex } else { $null }`,
        `if ($defIdx) { Set-NetIPInterface -InterfaceIndex $defIdx -AddressFamily IPv4 -Forwarding Enabled -ErrorAction SilentlyContinue }`,
        `$natReady = $false`,
        `try {`,
        `  $existing = Get-NetNat -Name '${WIN_NETNAT_NAME}' -ErrorAction SilentlyContinue`,
        `  if ($existing) { Remove-NetNat -Name '${WIN_NETNAT_NAME}' -Confirm:$false -ErrorAction SilentlyContinue }`,
        `  $anyNat = Get-NetNat -ErrorAction SilentlyContinue`,
        `  if (-not $anyNat) { New-NetNat -Name '${WIN_NETNAT_NAME}' -InternalIPInterfaceAddressPrefix '${PROVIDER_SUBNET}' -ErrorAction Stop | Out-Null }`,
        `  $natReady = $true`,
        `} catch {`,
        `  $natReady = $false`,
        `}`,
        `if (-not $natReady) {`,
        `  $pubAdapter = if ($defIdx) { (Get-NetAdapter -InterfaceIndex $defIdx -ErrorAction SilentlyContinue).Name } else { $null }`,
        `  if (-not $pubAdapter) { throw '활성 인터넷 네트워크 어댑터를 찾을 수 없습니다.' }`,
        `  $regPath = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters'`,
        `  if (Test-Path $regPath) {`,
        `    Set-ItemProperty -Path $regPath -Name 'ScopeAddress' -Value '${PROVIDER_SERVER_IP}' -ErrorAction SilentlyContinue`,
        `    Set-ItemProperty -Path $regPath -Name 'ScopeAddressBackup' -Value '${PROVIDER_SERVER_IP}' -ErrorAction SilentlyContinue`,
        `    Set-ItemProperty -Path $regPath -Name 'StandaloneDhcpAddress' -Value '${PROVIDER_SERVER_IP}' -ErrorAction SilentlyContinue`,
        `  }`,
        `  Set-Service -Name SharedAccess -StartupType Manual -ErrorAction SilentlyContinue`,
        `  Restart-Service -Name SharedAccess -Force -ErrorAction SilentlyContinue`,
        `  Start-Sleep -Milliseconds 600`,
        `  $netShare = New-Object -ComObject HNetCfg.HNetShare`,
        `  $pubConn = $null; $privConn = $null`,
        `  foreach ($c in $netShare.EnumEveryConnection) {`,
        `    $cfg = $netShare.INetSharingConfigurationForINetConnection($c)`,
        `    if ($cfg.SharingEnabled) { try { $cfg.DisableSharing() } catch {} }`,
        `    $props = $netShare.NetConnectionProps($c)`,
        `    if ($props.Name -eq $pubAdapter) { $pubConn = $c }`,
        `    if ($props.Name -eq '${PROVIDER_WIN_TUNNEL}') { $privConn = $c }`,
        `  }`,
        `  if (-not $pubConn -or -not $privConn) { throw "Windows 인터넷 연결 공유(ICS) 대상을 찾지 못했습니다 (pub=$pubAdapter, priv=${PROVIDER_WIN_TUNNEL})" }`,
        `  $netShare.INetSharingConfigurationForINetConnection($pubConn).EnableSharing(0)`,
        `  $netShare.INetSharingConfigurationForINetConnection($privConn).EnableSharing(1)`,
        `  $curIp = Get-NetIPAddress -InterfaceAlias '${PROVIDER_WIN_TUNNEL}' -AddressFamily IPv4 -ErrorAction SilentlyContinue`,
        `  if (-not ($curIp | Where-Object { $_.IPAddress -eq '${PROVIDER_SERVER_IP}' })) {`,
        `    $curIp | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue`,
        `    New-NetIPAddress -InterfaceAlias '${PROVIDER_WIN_TUNNEL}' -IPAddress '${PROVIDER_SERVER_IP}' -PrefixLength 24 -ErrorAction SilentlyContinue | Out-Null`,
        `  }`,
        `}`,
      ].join('\n');
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        windowsHide: true,
        timeout: 25000,
      });
      return;
    }

    if (process.platform === 'linux') {
      const confPath = path.join(tunnelDir, `${PROVIDER_LINUX_IFACE}.conf`);
      fs.writeFileSync(confPath, confContent, { encoding: 'utf-8', mode: 0o600 });
      await execFileAsync('wg-quick', ['down', confPath]).catch(() => undefined);
      await execFileAsync('wg-quick', ['up', confPath]);
      await execFileAsync('sysctl', ['-w', 'net.ipv4.ip_forward=1']).catch(() => undefined);
      await execFileAsync('iptables', [
        '-t',
        'nat',
        '-C',
        'POSTROUTING',
        '-s',
        PROVIDER_SUBNET,
        '-j',
        'MASQUERADE',
      ]).catch(async () => {
        await execFileAsync('iptables', [
          '-t',
          'nat',
          '-A',
          'POSTROUTING',
          '-s',
          PROVIDER_SUBNET,
          '-j',
          'MASQUERADE',
        ]);
      });
      return;
    }

    if (process.platform === 'darwin') {
      if (!this.hooks.startMacProvider) {
        throw new Error('macOS Provider 헬퍼가 초기화되지 않았습니다.');
      }
      await this.hooks.startMacProvider(confContent);
      return;
    }

    throw new Error(
      `현재 플랫폼(${process.platform})에서는 WireGuard Provider 공유 모드를 아직 지원하지 않습니다.`
    );
  }

  private async stopWireGuardProviderInterface(): Promise<void> {
    if (process.platform === 'win32') {
      const psCleanup = [
        `Get-NetNat -Name '${WIN_NETNAT_NAME}' -ErrorAction SilentlyContinue | Remove-NetNat -Confirm:$false -ErrorAction SilentlyContinue`,
        `try {`,
        `  $netShare = New-Object -ComObject HNetCfg.HNetShare`,
        `  foreach ($c in $netShare.EnumEveryConnection) {`,
        `    $cfg = $netShare.INetSharingConfigurationForINetConnection($c)`,
        `    if ($cfg.SharingEnabled) { try { $cfg.DisableSharing() } catch {} }`,
        `  }`,
        `} catch {}`,
      ].join('\n');
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psCleanup], {
        windowsHide: true,
        timeout: 12000,
      }).catch(() => undefined);

      if (await this.windowsProviderServiceExists()) {
        const wgExe = path.join(
          process.env['ProgramFiles'] || 'C:\\Program Files',
          'WireGuard',
          'wireguard.exe'
        );
        if (fs.existsSync(wgExe)) {
          await execFileAsync(wgExe, ['/uninstalltunnelservice', PROVIDER_WIN_TUNNEL], {
            windowsHide: true,
            timeout: 15000,
          }).catch(() => undefined);
        }
      }
      return;
    }

    if (process.platform === 'darwin') {
      await this.hooks.stopMacProvider?.().catch(() => undefined);
      return;
    }

    if (process.platform === 'linux') {
      const confPath = path.join(this.hooks.getDataDir(), 'tunnels', `${PROVIDER_LINUX_IFACE}.conf`);
      await execFileAsync('iptables', [
        '-t',
        'nat',
        '-D',
        'POSTROUTING',
        '-s',
        PROVIDER_SUBNET,
        '-j',
        'MASQUERADE',
      ]).catch(() => undefined);
      await execFileAsync('wg-quick', ['down', confPath]).catch(() => undefined);
    }
  }

  private async enableFirewallGuard(listenPort: number): Promise<void> {
    if (process.platform === 'darwin') {
      await this.hooks.enableMacFirewall(PROVIDER_LINUX_IFACE);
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
        ['iptables', '-I', 'FORWARD', '1', '-i', PROVIDER_LINUX_IFACE, '-j', chain],
      ];
      for (const cmd of cmds) {
        await execFileAsync(cmd[0], cmd.slice(1)).catch(() => undefined);
      }
      return;
    }
    if (process.platform === 'win32') {
      await this.disableFirewallGuard();
      const rules = [
        [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          'name=VPN3004-Provider-WG-In',
          'dir=in',
          'action=allow',
          'protocol=UDP',
          `localport=${listenPort}`,
        ],
        [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          'name=VPN3004-Provider-Subnet-In',
          'dir=in',
          'action=allow',
          `remoteip=${PROVIDER_SUBNET}`,
        ],
        [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          'name=VPN3004-Provider-Guard-SMTP',
          'dir=out',
          'action=block',
          'protocol=TCP',
          'remoteport=25,465,587',
        ],
        [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          'name=VPN3004-Provider-Guard-BT-TCP',
          'dir=out',
          'action=block',
          'protocol=TCP',
          'remoteport=6881-6999',
        ],
        [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          'name=VPN3004-Provider-Guard-BT-UDP',
          'dir=out',
          'action=block',
          'protocol=UDP',
          'remoteport=6881-6999',
        ],
      ];
      for (const args of rules) {
        await execFileAsync('netsh', args, { windowsHide: true }).catch(() => undefined);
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
        ['iptables', '-D', 'FORWARD', '-i', PROVIDER_LINUX_IFACE, '-j', chain],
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
        'VPN3004-Provider-WG-In',
        'VPN3004-Provider-Subnet-In',
        'VPN3004-Provider-Guard-SMTP',
        'VPN3004-Provider-Guard-BT-TCP',
        'VPN3004-Provider-Guard-BT-UDP',
      ]) {
        await execFileAsync(
          'netsh',
          ['advfirewall', 'firewall', 'delete', 'rule', `name=${name}`],
          { windowsHide: true }
        ).catch(() => undefined);
      }
    }
  }

  private getWgCliCommand(): { bin: string; iface: string } {
    if (process.platform === 'win32') {
      const found =
        this.hooks.findWindowsWgExe() ||
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'WireGuard', 'wg.exe');
      return { bin: found, iface: PROVIDER_WIN_TUNNEL };
    }
    return { bin: 'wg', iface: PROVIDER_LINUX_IFACE };
  }

  private async applyPeerToWireGuard(peer: DesiredPeer): Promise<void> {
    if (process.platform === 'darwin' && this.hooks.setMacProviderPeer) {
      await this.hooks.setMacProviderPeer(
        peer.public_key,
        `${peer.assigned_ip}/32`,
        peer.preshared_key || ''
      );
      return;
    }
    const { bin, iface } = this.getWgCliCommand();
    const args = ['set', iface, 'peer', peer.public_key];
    let pskTmp: string | null = null;
    try {
      if (peer.preshared_key) {
        pskTmp = path.join(os.tmpdir(), `wg3004_psk_${crypto.randomBytes(6).toString('hex')}`);
        fs.writeFileSync(pskTmp, `${peer.preshared_key}\n`, { encoding: 'ascii', mode: 0o600 });
        args.push('preshared-key', pskTmp);
      }
      args.push('allowed-ips', `${peer.assigned_ip}/32`);
      await execFileAsync(bin, args, { windowsHide: true, timeout: 6000 });
    } finally {
      if (pskTmp) {
        try {
          fs.unlinkSync(pskTmp);
        } catch {
        }
      }
    }
  }

  private async removePeerFromWireGuard(publicKey: string): Promise<void> {
    if (process.platform === 'darwin' && this.hooks.removeMacProviderPeer) {
      await this.hooks.removeMacProviderPeer(publicKey);
      return;
    }
    const { bin, iface } = this.getWgCliCommand();
    await execFileAsync(bin, ['set', iface, 'peer', publicKey, 'remove'], {
      windowsHide: true,
      timeout: 5000,
    }).catch(() => undefined);
  }

  private async readWireGuardTransferStats(): Promise<Map<string, { rx: number; tx: number }>> {
    const result = new Map<string, { rx: number; tx: number }>();
    try {
      let stdout = '';
      if (process.platform === 'darwin' && this.hooks.readMacProviderTransfer) {
        stdout = await this.hooks.readMacProviderTransfer();
      } else {
        const { bin, iface } = this.getWgCliCommand();
        const out = await execFileAsync(bin, ['show', iface, 'transfer'], {
          windowsHide: true,
          timeout: 4000,
        });
        stdout = out.stdout;
      }
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const cols = line.split(/\s+/);
        if (cols.length >= 3) {
          result.set(cols[0], {
            rx: Number(cols[1]) || 0,
            tx: Number(cols[2]) || 0,
          });
        }
      }
    } catch {
    }
    return result;
  }

  async startProvider(payload: ProviderStartPayload): Promise<ProviderRuntimeState> {
    if (this.providerState.active || this.providerState.starting) {
      return this.getProviderState();
    }

    this.emitProviderState({ starting: true, lastError: null });
    let firewallEnabled = false;
    let wgStarted = false;

    try {
      const apiBase = payload.apiUrl.replace(/\/+$/, '');
      const listenPort = payload.listenPort || PROVIDER_DEFAULT_PORT;
      const kp = this.getOrCreateProviderKeys();

      let endpoint = (payload.customEndpoint || '').trim();
      let upnpMapped = false;
      this.activeUpnpCtrl = null;

      if (!endpoint) {
        const [upnpCtrl, publicIp] = await Promise.all([
          discoverUpnpControl().catch(() => null),
          detectPublicIpv4(apiBase).catch(() => null),
        ]);
        if (upnpCtrl) {
          upnpMapped = await tryUpnpAddUdpMapping(upnpCtrl, listenPort);
          if (upnpMapped) {
            this.activeUpnpCtrl = upnpCtrl;
          }
        }
        const host = publicIp || getLocalLanIpv4();
        if (!host) {
          throw new Error('외부 공인 IP를 확인할 수 없습니다. 네트워크 연결 상태를 확인하거나 외부 주소를 직접 입력해 주세요.');
        }
        endpoint = `${host}:${listenPort}`;
      } else if (!endpoint.includes(':')) {
        endpoint = `${endpoint}:${listenPort}`;
      }

      await this.enableFirewallGuard(listenPort);
      firewallEnabled = true;

      await this.startWireGuardProviderInterface(kp.privateKey, listenPort);
      wgStarted = true;

      const nodeId =
        payload.nodeId ||
        `p2p-${os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'node'}`;
      const nodeName = payload.nodeName || `${os.hostname()} (P2P)`;

      this.activeApiBase = apiBase;
      this.activeToken = payload.token;
      this.activeNodeId = nodeId;
      this.activeNodeName = nodeName;
      this.activeListenPort = listenPort;
      this.appliedPeers.clear();
      this.prevPeerTransfer.clear();
      this.tickCount = 0;

      this.emitProviderState({
        active: true,
        starting: false,
        firewallActive: true,
        mystIdentity: kp.publicKey,
        publicKey: kp.publicKey,
        endpoint,
        upnpMapped,
        relayConnected: false,
        activeSessions: 0,
        sharedBytes: 0,
        earnedPoints: 0,
        lastError: null,
      });

      if (this.relayBridge) {
        this.relayBridge.stop();
        this.relayBridge = null;
      }
      this.relayBridge = new ProviderRelayBridge(
        apiBase,
        payload.token,
        nodeId,
        listenPort,
        (relayConnected) => {
          if (this.providerState.active) {
            this.emitProviderState({ relayConnected });
          }
        }
      );
      this.relayBridge.start();

      const runTick = async () => {
        if (!this.providerState.active || this.tickInFlight) return;
        this.tickInFlight = true;
        try {
          await this.runProviderTick();
        } catch (err) {
          this.emitProviderState({
            lastError: err instanceof Error ? err.message : String(err),
          });
        } finally {
          this.tickInFlight = false;
        }
      };

      void runTick();
      this.workerTimer = setInterval(() => {
        void runTick();
      }, 3000);

      return this.getProviderState();
    } catch (err) {
      if (this.relayBridge) {
        this.relayBridge.stop();
        this.relayBridge = null;
      }
      if (wgStarted) {
        await this.stopWireGuardProviderInterface().catch(() => undefined);
      }
      if (firewallEnabled) {
        await this.disableFirewallGuard().catch(() => undefined);
      }
      if (this.activeUpnpCtrl) {
        await tryUpnpDeleteUdpMapping(this.activeUpnpCtrl, this.activeListenPort).catch(() => undefined);
        this.activeUpnpCtrl = null;
      }
      return this.emitProviderState({
        active: false,
        starting: false,
        firewallActive: false,
        endpoint: null,
        upnpMapped: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async runProviderTick(): Promise<void> {
    if (
      !this.activeApiBase ||
      !this.activeToken ||
      !this.activeNodeId ||
      !this.activeNodeName ||
      !this.providerKeypair ||
      !this.providerState.endpoint
    ) {
      return;
    }

    this.tickCount += 1;

    const t0 = Date.now();
    let rttMs = 20;
    try {
      await fetch(`${this.activeApiBase}/api/v1/ping`, { signal: AbortSignal.timeout(3000) });
      rttMs = Math.max(1, Date.now() - t0);
    } catch {
      rttMs = 150;
    }

    const hbRes = await fetch(`${this.activeApiBase}/api/v1/nodes/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.activeToken}`,
      },
      body: JSON.stringify({
        node_id: this.activeNodeId,
        name: this.activeNodeName,
        region: 'KR',
        country_flag: '🇰🇷',
        public_key: this.providerKeypair.publicKey,
        myst_identity: this.providerKeypair.publicKey,
        endpoint: this.providerState.endpoint,
        subnet: PROVIDER_SUBNET,
        server_ip: PROVIDER_SERVER_IP,
        rtt_ms: rttMs,
        bandwidth_up_mbps: 100.0,
        bandwidth_down_mbps: 100.0,
        packet_loss_pct: 0.0,
        active_sessions: this.appliedPeers.size,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!hbRes.ok) {
      throw new Error(`중앙 서버 하트비트 오류 (${hbRes.status})`);
    }

    const hbBody = (await hbRes.json()) as { desired_peers?: DesiredPeer[] };
    const desiredList = Array.isArray(hbBody.desired_peers) ? hbBody.desired_peers : [];
    const desiredMap = new Map<string, DesiredPeer>();
    for (const peer of desiredList) {
      if (peer.public_key) {
        desiredMap.set(peer.public_key, peer);
      }
    }

    for (const [pubKey, peer] of desiredMap.entries()) {
      const prev = this.appliedPeers.get(pubKey);
      if (
        !prev ||
        prev.assigned_ip !== peer.assigned_ip ||
        prev.preshared_key !== peer.preshared_key
      ) {
        await this.applyPeerToWireGuard(peer);
        this.appliedPeers.set(pubKey, peer);
      }
    }
    for (const existingKey of Array.from(this.appliedPeers.keys())) {
      if (!desiredMap.has(existingKey)) {
        await this.removePeerFromWireGuard(existingKey);
        this.appliedPeers.delete(existingKey);
        this.prevPeerTransfer.delete(existingKey);
      }
    }

    let tickDeltaBytes = 0;
    let tickEarned = 0;
    if (this.tickCount % 3 === 0 && this.appliedPeers.size > 0) {
      const transfers = await this.readWireGuardTransferStats();
      for (const [pubKey, peer] of this.appliedPeers.entries()) {
        const cur = transfers.get(pubKey);
        if (!cur) continue;
        const prev = this.prevPeerTransfer.get(pubKey) || { rx: 0, tx: 0 };
        const rxDelta = cur.rx >= prev.rx ? cur.rx - prev.rx : cur.rx;
        const txDelta = cur.tx >= prev.tx ? cur.tx - prev.tx : cur.tx;
        this.prevPeerTransfer.set(pubKey, cur);

        const totalDelta = rxDelta + txDelta;
        if (totalDelta <= 0) continue;

        tickDeltaBytes += totalDelta;
        const settleRes = await fetch(`${this.activeApiBase}/api/v1/billing/settle`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.activeToken}`,
          },
          body: JSON.stringify({
            session_id: `wg-${this.activeNodeId}-${peer.device_id}`,
            consumer_user_id: peer.user_id,
            node_id: this.activeNodeId,
            bytes_sent_delta: txDelta,
            bytes_received_delta: rxDelta,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (settleRes.ok) {
          const settleBody = (await settleRes.json()) as {
            action?: string;
            points_transferred?: number;
          };
          if (typeof settleBody.points_transferred === 'number') {
            tickEarned += settleBody.points_transferred;
          }
          if (settleBody.action === 'STOP') {
            await this.removePeerFromWireGuard(pubKey);
            this.appliedPeers.delete(pubKey);
            this.prevPeerTransfer.delete(pubKey);
          }
        }
      }
    }

    this.emitProviderState({
      activeSessions: this.appliedPeers.size,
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
    if (this.relayBridge) {
      this.relayBridge.stop();
      this.relayBridge = null;
    }

    const apiBase = this.activeApiBase;
    const token = this.activeToken;
    const nodeId = this.activeNodeId;

    try {
      if (apiBase && token && nodeId) {
        await fetch(`${apiBase}/api/v1/nodes/${encodeURIComponent(nodeId)}/offline`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(3000),
        }).catch(() => undefined);
      }
      await this.stopWireGuardProviderInterface().catch(() => undefined);
      if (this.activeUpnpCtrl) {
        await tryUpnpDeleteUdpMapping(this.activeUpnpCtrl, this.activeListenPort).catch(() => undefined);
        this.activeUpnpCtrl = null;
      }
    } finally {
      await this.disableFirewallGuard().catch(() => undefined);
      this.appliedPeers.clear();
      this.prevPeerTransfer.clear();
      this.activeApiBase = null;
      this.activeToken = null;
      this.activeNodeId = null;
      this.activeNodeName = null;
    }

    return this.emitProviderState({
      active: false,
      starting: false,
      firewallActive: false,
      endpoint: null,
      upnpMapped: false,
      relayConnected: false,
      activeSessions: 0,
      lastError: null,
    });
  }

  async connectP2P(_payload?: unknown): Promise<{ connected: boolean; nodeName: string }> {
    throw new Error('P2P 노드는 이제 표준 WireGuard 터널로 직접 연결됩니다.');
  }

  async disconnectP2P(): Promise<void> {
    await this.hooks.afterDisconnectP2P().catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    if (this.providerState.active || this.providerState.firewallActive) {
      await this.stopProvider();
    }
  }
}
