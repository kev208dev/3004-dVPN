import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  nativeImage,
  dialog,
  shell,
  safeStorage,
} from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as net from 'net';
import * as crypto from 'crypto';
import { execFile, spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { autoUpdater } from 'electron-updater';
import { ElectronDvpnController, ProviderStartPayload } from './dvpn';
import {
  captureRelayBypassInfo,
  ConsumerHolePunchBridge,
  ConsumerRelayBridge,
  ConsumerTransportBridge,
  RelayBypassInfo,
} from './relay';

const execFileAsync = promisify(execFile);

type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

interface AppUpdateState {
  status: UpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  progress: number;
  message: string | null;
  manualDownloadUrl: string | null;
}

const MAC_DMG_DOWNLOAD_URL =
  'https://github.com/kev208dev/3004-dVPN/releases/latest/download/3004-VPN-macOS.dmg';
const WIN_CONSUMER_TUNNEL = '3004dVPN';

const updateState: AppUpdateState = {
  status: 'idle',
  currentVersion: app.getVersion(),
  availableVersion: null,
  progress: 0,
  message: null,
  manualDownloadUrl: null,
};
let updateCheckSilent = true;
let updaterInitialized = false;

interface OnboardingRelayState {
  active: boolean;
  starting: boolean;
  url: string | null;
  error: string | null;
  source: 'relay';
}

let relayProc: ChildProcess | null = null;
const relayState: OnboardingRelayState = {
  active: false,
  starting: false,
  url: null,
  error: null,
  source: 'relay',
};

function broadcastRelayState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('relay:state', { ...relayState });
  }
}

function stopOnboardingRelay(): OnboardingRelayState {
  if (relayProc) {
    try {
      relayProc.kill();
    } catch {
    }
    relayProc = null;
  }
  relayState.active = false;
  relayState.starting = false;
  relayState.url = null;
  relayState.error = null;
  broadcastRelayState();
  return { ...relayState };
}

function startOnboardingRelay(): Promise<OnboardingRelayState> {
  if (relayState.active && relayState.url) {
    return Promise.resolve({ ...relayState });
  }
  stopOnboardingRelay();
  relayState.starting = true;
  relayState.error = null;
  broadcastRelayState();

  return new Promise((resolve) => {
    const sshBin =
      process.platform === 'win32'
        ? path.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
        : '/usr/bin/ssh';
    const cmd = fs.existsSync(sshBin) ? sshBin : 'ssh';
    const proc = spawn(
      cmd,
      [
        '-T',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=25',
        '-R',
        '80:10.77.0.1:8000',
        'nokey@localhost.run',
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    relayProc = proc;
    let settled = false;
    let buf = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        stopOnboardingRelay();
        relayState.error = '외부 초대 터널 생성 시간이 초과되었습니다. 먼저 3004 VPN을 연결한 뒤 다시 시도해 주세요.';
        broadcastRelayState();
        resolve({ ...relayState });
      }
    }, 10000);

    const onChunk = (chunk: Buffer) => {
      buf = (buf + chunk.toString('utf-8')).slice(-4096);
      const all = buf.match(/https:\/\/[a-zA-Z0-9.-]+\.lhr\.life/g);
      if (all && all.length > 0) {
        const latestUrl = all[all.length - 1];
        const changed = relayState.url !== latestUrl || !relayState.active;
        relayState.active = true;
        relayState.starting = false;
        relayState.url = latestUrl;
        relayState.error = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          broadcastRelayState();
          resolve({ ...relayState });
        } else if (changed) {
          broadcastRelayState();
        }
      }
    };

    proc.stdout?.on('data', onChunk);
    proc.stderr?.on('data', onChunk);
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        relayProc = null;
        relayState.active = false;
        relayState.starting = false;
        relayState.error = err.message;
        broadcastRelayState();
        resolve({ ...relayState });
      }
    });
    proc.on('close', () => {
      if (relayProc === proc) {
        relayProc = null;
        relayState.active = false;
        relayState.starting = false;
        relayState.url = null;
        broadcastRelayState();
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        relayState.error = '외부 초대 터널이 종료되었습니다.';
        broadcastRelayState();
        resolve({ ...relayState });
      }
    });
  });
}

interface PersistedSettings {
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
  cachedUser?: unknown;
  cachedNodes?: unknown[];
  cachedSessions?: Record<string, unknown>;
}

interface TunnelRuntimeState {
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
  statusMessage: string | null;
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let pollTimer: NodeJS.Timeout | null = null;
let prevRx = 0;
let prevTx = 0;
let prevSampleTs = Date.now();
let activeConfPath: string | null = null;

const state: TunnelRuntimeState = {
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
  statusMessage: null,
};

function getSettingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

function generateClientX25519Keypair(): { clientPrivateKey: string; clientPublicKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const rawPriv = (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer)
    .subarray(-32)
    .toString('base64');
  const rawPub = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer)
    .subarray(-32)
    .toString('base64');
  return { clientPrivateKey: rawPriv, clientPublicKey: rawPub };
}

const SECRET_PREFIX = 'enc:v1:';

function encryptSecret(plain: string | null | undefined): string | null | undefined {
  if (!plain) return plain;
  if (plain.startsWith(SECRET_PREFIX)) return plain;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return SECRET_PREFIX + safeStorage.encryptString(plain).toString('base64');
    }
  } catch {
  }
  return plain;
}

function decryptSecret(stored: string | null | undefined): {
  value: string | null | undefined;
  needsMigration: boolean;
} {
  if (!stored) return { value: stored, needsMigration: false };
  if (stored.startsWith(SECRET_PREFIX)) {
    try {
      const buf = Buffer.from(stored.slice(SECRET_PREFIX.length), 'base64');
      return { value: safeStorage.decryptString(buf), needsMigration: false };
    } catch {
      return { value: null, needsMigration: true };
    }
  }
  let canEncrypt = false;
  try {
    canEncrypt = safeStorage.isEncryptionAvailable();
  } catch {
    canEncrypt = false;
  }
  return { value: stored, needsMigration: canEncrypt };
}

function loadSettings(): PersistedSettings {
  const file = getSettingsPath();
  const defaultUid = `desk-${crypto.randomBytes(6).toString('hex')}`;
  const defaults: PersistedSettings = {
    apiUrl: 'https://dvpn3004.tailbaa1a1.ts.net',
    token: null,
    deviceUid: defaultUid,
    deviceName: os.hostname().slice(0, 28) || '3004-Desktop',
    selectedNodeId: null,
    launchAtStartup: false,
    autoConnect: true,
    tunnelMode: 'full',
  };
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<PersistedSettings>;
      const merged: PersistedSettings = { ...defaults, ...parsed };

      const decToken = decryptSecret(merged.token);
      const decPriv = decryptSecret(merged.clientPrivateKey);
      merged.token = decToken.value ?? null;
      merged.clientPrivateKey = decPriv.value ?? undefined;

      let dirty = decToken.needsMigration || decPriv.needsMigration;
      if (!merged.token && (merged.apiUrl === 'http://10.77.0.1:8000' || merged.apiUrl === 'http://10.77.0.1:8100')) {
        merged.apiUrl = 'https://dvpn3004.tailbaa1a1.ts.net';
        dirty = true;
      }
      if (!merged.clientPrivateKey || !merged.clientPublicKey) {
        const kp = generateClientX25519Keypair();
        merged.clientPrivateKey = kp.clientPrivateKey;
        merged.clientPublicKey = kp.clientPublicKey;
        dirty = true;
      }
      if (dirty) {
        saveSettings(merged);
      }
      return merged;
    }
  } catch {
  }
  const withKeys: PersistedSettings = { ...defaults, ...generateClientX25519Keypair() };
  saveSettings(withKeys);
  return withKeys;
}

function saveSettings(next: PersistedSettings): void {
  const dir = path.dirname(getSettingsPath());
  fs.mkdirSync(dir, { recursive: true });
  const toPersist: PersistedSettings = {
    ...next,
    token: encryptSecret(next.token) ?? null,
    clientPrivateKey: encryptSecret(next.clientPrivateKey) ?? undefined,
  };
  fs.writeFileSync(getSettingsPath(), JSON.stringify(toPersist, null, 2), { mode: 0o600 });
}

let cachedTrayLogo: Electron.NativeImage | null = null;

function createCircleIcon(connected: boolean): Electron.NativeImage {
  const size = 18;
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const color = connected ? [129, 185, 16, 255] : [139, 116, 100, 220]; // [B, G, R, A]
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      const idx = (y * size + x) * 4;
      if (dist <= 7.2) {
        buf[idx] = color[0];
        buf[idx + 1] = color[1];
        buf[idx + 2] = color[2];
        buf[idx + 3] = dist > 6.2 ? 150 : color[3];
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function getTrayIcon(connected: boolean): Electron.NativeImage {
  if (!cachedTrayLogo) {
    const candidates = [
      path.join(__dirname, '../resources/icon.png'),
      path.join(__dirname, '../dist/logo.png'),
      path.join(__dirname, '../public/logo.png'),
    ];
    for (const iconPath of candidates) {
      if (fs.existsSync(iconPath)) {
        const loaded = nativeImage.createFromPath(iconPath);
        if (!loaded.isEmpty()) {
          const targetSize = process.platform === 'win32' ? 32 : 18;
          cachedTrayLogo = loaded.resize({
            width: targetSize,
            height: targetSize,
            quality: 'best',
          });
          break;
        }
      }
    }
  }
  return cachedTrayLogo ?? createCircleIcon(connected);
}

function broadcastUpdateState(): void {
  updateTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:state', { ...updateState });
  }
}

async function triggerInstallUpdate(): Promise<void> {
  if (updateState.manualDownloadUrl) {
    await shell.openExternal(updateState.manualDownloadUrl);
    return;
  }
  if (process.platform === 'win32') {
    if (updateState.status === 'downloaded') {
      isQuitting = true;
      await stopWireGuardTunnel(true).catch(() => undefined);
      autoUpdater.quitAndInstall(true, true);
      return;
    }
    if (updateState.status === 'available') {
      await autoUpdater.downloadUpdate();
    }
  }
}

function initAutoUpdater(): void {
  if (updaterInitialized) return;
  updaterInitialized = true;

  autoUpdater.autoDownload = process.platform === 'win32';
  autoUpdater.autoInstallOnAppQuit = process.platform === 'win32';
  autoUpdater.allowPrerelease = false;

  autoUpdater.on('checking-for-update', () => {
    updateState.status = 'checking';
    updateState.message = null;
    broadcastUpdateState();
  });

  autoUpdater.on('update-available', (info) => {
    updateState.status = 'available';
    updateState.availableVersion = info.version;
    updateState.progress = 0;
    updateState.message = null;
    updateState.manualDownloadUrl =
      process.platform === 'darwin' ? MAC_DMG_DOWNLOAD_URL : null;
    broadcastUpdateState();
  });

  autoUpdater.on('update-not-available', () => {
    updateState.status = 'not-available';
    updateState.availableVersion = null;
    updateState.progress = 0;
    updateState.message = null;
    updateState.manualDownloadUrl = null;
    broadcastUpdateState();
  });

  autoUpdater.on('download-progress', (prog) => {
    updateState.status = 'downloading';
    updateState.progress = Math.max(0, Math.min(100, Math.round(prog.percent || 0)));
    updateState.message = null;
    broadcastUpdateState();
  });

  autoUpdater.on('update-downloaded', (info) => {
    updateState.status = 'downloaded';
    updateState.availableVersion = info.version;
    updateState.progress = 100;
    updateState.message = null;
    updateState.manualDownloadUrl = null;
    broadcastUpdateState();
  });

  autoUpdater.on('error', (err) => {
    if (updateCheckSilent) {
      updateState.status = 'idle';
      updateState.message = null;
    } else {
      updateState.status = 'error';
      updateState.message = err instanceof Error ? err.message : String(err);
    }
    broadcastUpdateState();
  });
}

async function checkForAppUpdates(silent = false): Promise<AppUpdateState> {
  updateCheckSilent = silent;
  updateState.currentVersion = app.getVersion();
  if (!app.isPackaged) {
    if (!silent) {
      updateState.status = 'not-available';
      updateState.message = '개발 모드에서는 자동 업데이트 확인을 건너뜁니다.';
      broadcastUpdateState();
    }
    return { ...updateState };
  }
  initAutoUpdater();
  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    if (silent) {
      updateState.status = 'idle';
      updateState.message = null;
    } else {
      updateState.status = 'error';
      updateState.message = err instanceof Error ? err.message : String(err);
    }
    broadcastUpdateState();
  }
  return { ...updateState };
}

function updateTrayMenu(): void {
  if (!tray) return;
  tray.setImage(getTrayIcon(state.connected));
  tray.setToolTip(
    state.connected
      ? `3004 dVPN - 연결됨 (${state.assignedIp ?? ''})`
      : '3004 dVPN - 연결 대기 중'
  );

  const updateItem: Electron.MenuItemConstructorOptions[] =
    updateState.status === 'downloaded' && updateState.availableVersion
      ? [
          {
            label: `★ v${updateState.availableVersion} 재시작하여 업데이트`,
            click: () => void triggerInstallUpdate(),
          },
          { type: 'separator' },
        ]
      : [];

  const menu = Menu.buildFromTemplate([
    ...updateItem,
    {
      label: state.connected
        ? `● 연결됨 (${state.nodeName ?? '3004 dVPN'})`
        : '○ dVPN 연결 끊김',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: state.connected ? 'VPN 연결 해제' : '창 열어서 빠른 연결',
      click: async () => {
        if (state.connected) {
          await stopWireGuardTunnel();
        } else {
          showMainWindow();
          mainWindow?.webContents.send('tray:quick-connect');
        }
      },
    },
    {
      label: '3004 dVPN 창 열기',
      click: () => showMainWindow(),
    },
    { type: 'separator' },
    {
      label: '3004 dVPN 완전 종료',
      click: async () => {
        isQuitting = true;
        await stopWireGuardTunnel().catch(() => undefined);
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function broadcastState(): void {
  updateTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('vpn:state', { ...state, platform: process.platform });
  }
}

const MAC_HELPER_PATH = '/usr/local/libexec/vpn3004-helper';
const MAC_BUNDLED_WG_INSTALL_DIR = '/usr/local/libexec/vpn3004-wg';
const MAC_HELPER_VERSION = 'v9';
const MAC_WARP_CLI = '/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli';
const WIN_WARP_CLI = path.join(
  process.env['ProgramFiles'] || 'C:\\Program Files',
  'Cloudflare',
  'Cloudflare WARP',
  'warp-cli.exe'
);
let tunnelOpInFlight = false;

function normalizeWireGuardConfig(configText: string, allowLocalRelayBypass = false): string {
  const lines = configText.replace(/\r\n/g, '\n').split('\n');
  const hasMtu = lines.some((l) => /^\s*MTU\s*=/i.test(l));
  const targetMtu = allowLocalRelayBypass ? '1280' : '1380';
  const out: string[] = [];
  let inInterface = false;
  let insertedMtu = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[Interface\]$/i.test(trimmed)) {
      inInterface = true;
      out.push(line);
      continue;
    }
    if (/^\[Peer\]$/i.test(trimmed)) {
      if (inInterface && !hasMtu && !insertedMtu) {
        out.push(`MTU = ${targetMtu}`);
        insertedMtu = true;
      }
      inInterface = false;
      out.push(line);
      continue;
    }
    if (/^\s*MTU\s*=/i.test(line)) {
      out.push(`MTU = ${targetMtu}`);
      insertedMtu = true;
      continue;
    }
    if (/^\s*PersistentKeepalive\s*=/i.test(line)) {
      out.push('PersistentKeepalive = 20');
      continue;
    }
    if (
      allowLocalRelayBypass &&
      process.platform === 'win32' &&
      /^\s*AllowedIPs\s*=.*0\.0\.0\.0\/0/i.test(line)
    ) {
      out.push('AllowedIPs = 0.0.0.0/1, 128.0.0.0/1');
      continue;
    }
    out.push(line);
  }
  if (inInterface && !hasMtu && !insertedMtu) {
    out.push('MTU = 1380');
  }
  return out.join('\n') + '\n';
}

function isWarpStatusActive(stdout: string): boolean {
  if (/\bDisconnected\b/i.test(stdout)) return false;
  return /\b(Connected|Connecting)\b/i.test(stdout);
}

async function disconnectConflictingMacWarp(): Promise<boolean> {
  const cli =
    process.platform === 'darwin'
      ? MAC_WARP_CLI
      : process.platform === 'win32'
      ? WIN_WARP_CLI
      : null;
  if (!cli || !fs.existsSync(cli)) return false;
  try {
    const { stdout } = await execFileAsync(cli, ['status'], {
      timeout: 3000,
      windowsHide: true,
    });
    if (isWarpStatusActive(stdout)) {
      await execFileAsync(cli, ['disconnect'], {
        timeout: 5000,
        windowsHide: true,
      }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 900));
      return true;
    }
  } catch {
  }
  return false;
}

async function isMacAssignedIpUp(assignedIp: string | null): Promise<boolean> {
  if (process.platform !== 'darwin' || !assignedIp) return true;
  try {
    const { stdout } = await execFileAsync('/sbin/ifconfig', [], { timeout: 2500 });
    return stdout.includes(`inet ${assignedIp} `);
  } catch {
    return true;
  }
}

async function detectConflictingVpns(): Promise<{ conflicts: string[]; hasWarp: boolean }> {
  const found = new Set<string>();
  let hasWarp = false;

  if (process.platform === 'darwin') {
    if (fs.existsSync(MAC_WARP_CLI)) {
      try {
        const { stdout } = await execFileAsync(MAC_WARP_CLI, ['status'], { timeout: 2500 });
        if (isWarpStatusActive(stdout)) {
          found.add('Cloudflare WARP');
          hasWarp = true;
        }
      } catch {
      }
    }

    try {
      const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--nc', 'list'], { timeout: 2500 });
      for (const line of stdout.split('\n')) {
        if (/\(Connected\)/i.test(line)) {
          const nameMatch = line.match(/"([^"]+)"/);
          const label = nameMatch ? nameMatch[1].trim() : '시스템 VPN';
          if (!/3004|wg3004/i.test(label)) {
            if (/warp|cloudflare/i.test(label)) {
              found.add('Cloudflare WARP');
              hasWarp = true;
            } else {
              found.add(label);
            }
          }
        }
      }
    } catch {
    }

    try {
      const { stdout } = await execFileAsync('/sbin/ifconfig', [], { timeout: 2500 });
      const blocks = stdout.split(/\n(?=[a-zA-Z0-9]+: flags=)/);
      for (const block of blocks) {
        if (!/^utun\d+:/.test(block)) continue;
        const m = block.match(/\binet (\d+\.\d+\.\d+\.\d+)\b/);
        if (!m) continue;
        const ip = m[1];
        if (state.connected && state.assignedIp && ip === state.assignedIp) continue;
        if (ip === '172.16.0.2') {
          found.add('Cloudflare WARP');
          hasWarp = true;
        } else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) {
          found.add('Tailscale');
        } else if (!/^10\.77\.0\./.test(ip)) {
          found.add(`외부 VPN 터널 (${ip})`);
        }
      }
    } catch {
    }
  } else if (process.platform === 'win32') {
    if (fs.existsSync(WIN_WARP_CLI)) {
      try {
        const { stdout } = await execFileAsync(WIN_WARP_CLI, ['status'], {
          windowsHide: true,
          timeout: 2500,
        });
        if (isWarpStatusActive(stdout)) {
          found.add('Cloudflare WARP');
          hasWarp = true;
        }
      } catch {
      }
    }
    try {
      const { stdout } = await execFileAsync('ipconfig.exe', [], {
        windowsHide: true,
        timeout: 3000,
      });
      const lower = stdout.toLowerCase();
      if (lower.includes('cloudflarewarp') && lower.includes('172.16.0.2')) {
        found.add('Cloudflare WARP');
        hasWarp = true;
      }
      if (lower.includes('tailscale')) {
        found.add('Tailscale');
      }
      if (lower.includes('tap-windows') || lower.includes('openvpn')) {
        found.add('OpenVPN');
      }
    } catch {
    }
  }

  return { conflicts: Array.from(found), hasWarp };
}

async function isMacHelperReady(): Promise<boolean> {
  if (!fs.existsSync(MAC_HELPER_PATH)) return false;
  try {
    const { stdout } = await execFileAsync('/usr/bin/sudo', ['-n', MAC_HELPER_PATH, 'version']);
    return stdout.trim() === MAC_HELPER_VERSION;
  } catch {
    return false;
  }
}

async function ensureMacPrivilegedHelper(): Promise<void> {
  if (await isMacHelperReady()) return;

  const currentUser = os.userInfo().username;
  if (!/^[a-zA-Z0-9._-]+$/.test(currentUser)) {
    throw new Error('유효하지 않은 macOS 사용자 계정명입니다.');
  }

  const helperScript = [
    '#!/bin/sh',
    'set -e',
    `export PATH="${MAC_BUNDLED_WG_INSTALL_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"`,
    'CONF="/usr/local/etc/wireguard/wg3004.conf"',
    'ORIG_CONF="/usr/local/etc/wireguard/wg3004.orig.conf"',
    'DNS_BAK="/usr/local/etc/wireguard/wifi-dns.bak"',
    'LOCKDIR="/var/run/vpn3004.lock"',
    'mkdir -p /usr/local/etc/wireguard',
    'chmod 700 /usr/local/etc/wireguard',
    '',
    'acquire_lock() {',
    '  i=0',
    '  while ! mkdir "$LOCKDIR" 2>/dev/null; do',
    '    i=$((i + 1))',
    '    if [ "$i" -gt 40 ]; then rm -rf "$LOCKDIR"; break; fi',
    '    sleep 0.15',
    '  done',
    '  trap \'rm -rf "$LOCKDIR"\' EXIT INT TERM',
    '}',
    '',
    'flush_dns() {',
    '  dscacheutil -flushcache >/dev/null 2>&1 || true',
    '  killall -HUP mDNSResponder >/dev/null 2>&1 || true',
    '}',
    '',
    'backup_wifi_dns() {',
    '  if [ -f "$DNS_BAK" ]; then return 0; fi',
    '  cur="$(networksetup -getdnsservers Wi-Fi 2>/dev/null || true)"',
    '  if echo "$cur" | grep -qi "aren\'t any"; then',
    '    echo "Empty" > "$DNS_BAK"',
    '  elif echo "$cur" | grep -qE "^(1\\.1\\.1\\.1|8\\.8\\.8\\.8|9\\.9\\.9\\.9)$"; then',
    '    echo "Empty" > "$DNS_BAK"',
    '  elif [ -n "$cur" ]; then',
    '    echo "$cur" | tr "\\n" " " > "$DNS_BAK"',
    '  else',
    '    echo "Empty" > "$DNS_BAK"',
    '  fi',
    '}',
    '',
    'reset_wifi_dns_for_handshake() {',
    '  target="Empty"',
    '  if [ -f "$DNS_BAK" ]; then',
    '    saved="$(cat "$DNS_BAK" 2>/dev/null || true)"',
    '    if [ -n "$saved" ]; then target="$saved"; fi',
    '  fi',
    '  # shellcheck disable=SC2086',
    '  networksetup -setdnsservers Wi-Fi $target >/dev/null 2>&1 || true',
    '  networksetup -setsearchdomains Wi-Fi Empty >/dev/null 2>&1 || true',
    '  flush_dns',
    '  sleep 0.35',
    '}',
    '',
    'restore_wifi_dns() {',
    '  target="Empty"',
    '  if [ -f "$DNS_BAK" ]; then',
    '    saved="$(cat "$DNS_BAK" 2>/dev/null || true)"',
    '    if [ -n "$saved" ]; then target="$saved"; fi',
    '    rm -f "$DNS_BAK"',
    '  fi',
    '  # shellcheck disable=SC2086',
    '  networksetup -setdnsservers Wi-Fi $target >/dev/null 2>&1 || true',
    '  networksetup -setsearchdomains Wi-Fi Empty >/dev/null 2>&1 || true',
    '}',
    '',
    'cleanup_stale_routes() {',
    '  if [ -f "$CONF" ]; then',
    '    ep_host="$(awk -F= \'/^Endpoint/{gsub(/[[:space:]]/, "", $2); split($2, a, ":"); print a[1]}\' "$CONF" 2>/dev/null || true)"',
    '    if [ -n "$ep_host" ]; then',
    '      case "$ep_host" in',
    '        *[!0-9.]*)',
    '          ep_ip="$(dscacheutil -q host -a name "$ep_host" 2>/dev/null | awk \'/ip_address:/{print $2; exit}\')"',
    '          ;;',
    '        *)',
    '          ep_ip="$ep_host"',
    '          ;;',
    '      esac',
    '      if [ -n "$ep_ip" ]; then',
    '        route -q -n delete -inet "$ep_ip" >/dev/null 2>&1 || true',
    '      fi',
    '    fi',
    '  fi',
    '  if [ ! -e /var/run/wireguard/wg3004.name ]; then',
    '    route -q -n delete -inet 0.0.0.0/1 >/dev/null 2>&1 || true',
    '    route -q -n delete -inet 128.0.0.0/1 >/dev/null 2>&1 || true',
    '    route -q -n delete -inet6 ::/1 >/dev/null 2>&1 || true',
    '    route -q -n delete -inet6 8000::/1 >/dev/null 2>&1 || true',
    '  fi',
    '}',
    '',
    'prepare_and_up() {',
    '  src_file="$1"',
    '  WANT_DNS="$(awk -F= \'/^[[:space:]]*DNS[[:space:]]*=/{gsub(/[,[:space:]]+/, " ", $2); gsub(/^ | $/, "", $2); print $2; exit}\' "$src_file" 2>/dev/null || true)"',
    '  if [ -z "$WANT_DNS" ] && grep -q \'0\\.0\\.0\\.0/0\' "$src_file" 2>/dev/null; then',
    '    WANT_DNS="1.1.1.1 8.8.8.8"',
    '  fi',
    '  EP_RAW="$(awk -F= \'/^[[:space:]]*Endpoint[[:space:]]*=/{gsub(/[[:space:]]/, "", $2); print $2; exit}\' "$src_file" 2>/dev/null || true)"',
    '  EP_HOST="${EP_RAW%:*}"',
    '  EP_PORT="${EP_RAW##*:}"',
    '  EP_IP=""',
    '  if [ -n "$EP_HOST" ]; then',
    '    case "$EP_HOST" in',
    '      *[!0-9.]*)',
    '        EP_IP="$(dscacheutil -q host -a name "$EP_HOST" 2>/dev/null | awk \'/ip_address:/{print $2; exit}\')"',
    '        ;;',
    '      *)',
    '        EP_IP="$EP_HOST"',
    '        ;;',
    '    esac',
    '  fi',
    '  TMP_BUILD="/usr/local/etc/wireguard/wg3004.build"',
    '  # Strip DNS from wg-quick conf so wg-quick monitor_daemon never thrashes mDNSResponder on ARP/route events!',
    '  grep -vi \'^[[:space:]]*DNS[[:space:]]*=\' "$src_file" > "$TMP_BUILD"',
    '  if ! grep -qi \'^[[:space:]]*MTU[[:space:]]*=\' "$TMP_BUILD"; then',
    '    awk \'{print} /^\\[Interface\\]/{print "MTU = 1380"}\' "$TMP_BUILD" > "${TMP_BUILD}.mtu" && mv "${TMP_BUILD}.mtu" "$TMP_BUILD"',
    '  fi',
    '  if [ -n "$EP_IP" ] && [ -n "$EP_PORT" ]; then',
    '    sed -i \'\' "s|^Endpoint.*|Endpoint = ${EP_IP}:${EP_PORT}|" "$TMP_BUILD" 2>/dev/null || true',
    '  fi',
    '  mv "$TMP_BUILD" "$CONF"',
    '  chmod 600 "$CONF"',
    '  if ! wg-quick up "$CONF"; then',
    '    cleanup_stale_routes',
    '    restore_wifi_dns',
    '    flush_dns',
    '    exit 1',
    '  fi',
    '  if [ -n "$WANT_DNS" ]; then',
    '    # shellcheck disable=SC2086',
    '    networksetup -setdnsservers Wi-Fi $WANT_DNS >/dev/null 2>&1 || true',
    '  fi',
    '  flush_dns',
    '}',
    '',
    'case "$1" in',
    '  version)',
    `    echo "${MAC_HELPER_VERSION}"`,
    '    exit 0',
    '    ;;',
    '  check)',
    '    exit 0',
    '    ;;',
    '  up)',
    '    acquire_lock',
    '    backup_wifi_dns',
    '    if [ -f "$CONF" ]; then',
    '      wg-quick down "$CONF" >/dev/null 2>&1 || true',
    '      sleep 0.4',
    '    fi',
    '    cleanup_stale_routes',
    '    reset_wifi_dns_for_handshake',
    '    RAW_TMP="/usr/local/etc/wireguard/wg3004.raw"',
    '    cat > "$RAW_TMP"',
    '    chmod 600 "$RAW_TMP"',
    '    cp "$RAW_TMP" "$ORIG_CONF"',
    '    chmod 600 "$ORIG_CONF"',
    '    prepare_and_up "$RAW_TMP"',
    '    rm -f "$RAW_TMP"',
    '    ;;',
    '  up-cached)',
    '    acquire_lock',
    '    SRC_CONF="$ORIG_CONF"',
    '    if [ ! -f "$SRC_CONF" ]; then SRC_CONF="$CONF"; fi',
    '    if [ ! -f "$SRC_CONF" ]; then exit 3; fi',
    '    CACHED_TMP="/usr/local/etc/wireguard/wg3004.cached.tmp"',
    '    cp "$SRC_CONF" "$CACHED_TMP"',
    '    chmod 600 "$CACHED_TMP"',
    '    backup_wifi_dns',
    '    if [ -f "$CONF" ]; then',
    '      wg-quick down "$CONF" >/dev/null 2>&1 || true',
    '      sleep 0.4',
    '    fi',
    '    cleanup_stale_routes',
    '    reset_wifi_dns_for_handshake',
    '    prepare_and_up "$CACHED_TMP"',
    '    rm -f "$CACHED_TMP"',
    '    awk -F= \'/^[[:space:]]*Address[[:space:]]*=/{gsub(/[[:space:]]/, "", $2); split($2, a, "/"); print a[1]; exit}\' "$CONF"',
    '    ;;',
    '  down)',
    '    acquire_lock',
    '    if [ -f "$CONF" ]; then',
    '      wg-quick down "$CONF" >/dev/null 2>&1 || true',
    '      sleep 0.5',
    '    fi',
    '    cleanup_stale_routes',
    '    restore_wifi_dns',
    '    flush_dns',
    '    ;;',
    '  repair)',
    '    acquire_lock',
    '    if [ -f "$CONF" ]; then',
    '      wg-quick down "$CONF" >/dev/null 2>&1 || true',
    '      sleep 0.5',
    '    fi',
    '    rm -f "$DNS_BAK"',
    '    cleanup_stale_routes',
    '    networksetup -setdnsservers Wi-Fi Empty >/dev/null 2>&1 || true',
    '    networksetup -setsearchdomains Wi-Fi Empty >/dev/null 2>&1 || true',
    '    flush_dns',
    '    ;;',
    '  provider-guard-on)',
    '    acquire_lock',
    '    PF_CONF="/usr/local/etc/wireguard/pf-provider.conf"',
    '    cat > "$PF_CONF" <<\'PFEOF\'',
    'block drop out quick proto tcp from any to any port { 25, 465, 587 }',
    'block drop out quick proto tcp from any to any port 6881:6999',
    'block drop out quick proto udp from any to any port 6881:6999',
    'PFEOF',
    '    chmod 600 "$PF_CONF"',
    '    /sbin/pfctl -a vpn3004_provider -f "$PF_CONF" >/dev/null 2>&1 || true',
    '    /sbin/pfctl -e >/dev/null 2>&1 || true',
    '    ;;',
    '  provider-guard-off)',
    '    acquire_lock',
    '    /sbin/pfctl -a vpn3004_provider -F all >/dev/null 2>&1 || true',
    '    rm -f /usr/local/etc/wireguard/pf-provider.conf',
    '    ;;',
    '  provider-up)',
    '    acquire_lock',
    '    PCONF="/usr/local/etc/wireguard/wg3004p.conf"',
    '    mkdir -p /usr/local/etc/wireguard /var/run/wireguard',
    '    if [ -f "$PCONF" ]; then',
    '      wg-quick down "$PCONF" >/dev/null 2>&1 || true',
    '      sleep 0.3',
    '    fi',
    '    cat > "$PCONF"',
    '    chmod 600 "$PCONF"',
    '    wg-quick up "$PCONF"',
    '    /usr/sbin/sysctl -w net.inet.ip.forwarding=1 >/dev/null 2>&1 || true',
    '    EXT_IF="$(/sbin/route -n get default 2>/dev/null | awk \'/interface:/{print $2; exit}\')"',
    '    if [ -n "$EXT_IF" ]; then',
    '      PF_NAT="/usr/local/etc/wireguard/pf-provider-nat.conf"',
    '      echo "nat on ${EXT_IF} from 10.182.0.0/24 to any -> (${EXT_IF})" > "$PF_NAT"',
    '      chmod 600 "$PF_NAT"',
    '      /sbin/pfctl -a vpn3004_provider_nat -f "$PF_NAT" >/dev/null 2>&1 || true',
    '      /sbin/pfctl -e >/dev/null 2>&1 || true',
    '    fi',
    '    ;;',
    '  provider-down)',
    '    acquire_lock',
    '    PCONF="/usr/local/etc/wireguard/wg3004p.conf"',
    '    if [ -f "$PCONF" ]; then',
    '      wg-quick down "$PCONF" >/dev/null 2>&1 || true',
    '      rm -f "$PCONF"',
    '    fi',
    '    /sbin/pfctl -a vpn3004_provider_nat -F all >/dev/null 2>&1 || true',
    '    rm -f /usr/local/etc/wireguard/pf-provider-nat.conf',
    '    /usr/sbin/sysctl -w net.inet.ip.forwarding=0 >/dev/null 2>&1 || true',
    '    ;;',
    '  provider-peer-set)',
    '    acquire_lock',
    '    IFACE="$(cat /var/run/wireguard/wg3004p.name 2>/dev/null || true)"',
    '    [ -n "$IFACE" ] || exit 1',
    '    PUB="$2"',
    '    ALLOWED="$3"',
    '    PSK_TMP="$(mktemp /tmp/wg3004_psk.XXXXXX)"',
    '    chmod 600 "$PSK_TMP"',
    '    cat > "$PSK_TMP"',
    '    if [ -s "$PSK_TMP" ]; then',
    '      wg set "$IFACE" peer "$PUB" preshared-key "$PSK_TMP" allowed-ips "$ALLOWED"',
    '    else',
    '      wg set "$IFACE" peer "$PUB" allowed-ips "$ALLOWED"',
    '    fi',
    '    rm -f "$PSK_TMP"',
    '    ;;',
    '  provider-peer-remove)',
    '    acquire_lock',
    '    IFACE="$(cat /var/run/wireguard/wg3004p.name 2>/dev/null || true)"',
    '    [ -n "$IFACE" ] || exit 0',
    '    wg set "$IFACE" peer "$2" remove >/dev/null 2>&1 || true',
    '    ;;',
    '  provider-transfer)',
    '    IFACE="$(cat /var/run/wireguard/wg3004p.name 2>/dev/null || true)"',
    '    [ -n "$IFACE" ] || exit 0',
    '    wg show "$IFACE" transfer 2>/dev/null || true',
    '    ;;',
    '  *)',
    '    exit 2',
    '    ;;',
    'esac',
    '',
  ].join('\n');

  const b64Helper = Buffer.from(helperScript, 'utf-8').toString('base64');
  const sudoRule = `${currentUser} ALL=(root) NOPASSWD: ${MAC_HELPER_PATH}\n`;
  const b64Sudo = Buffer.from(sudoRule, 'utf-8').toString('base64');

  const bundledWgDir = getBundledMacWireGuardDir();
  const hasBundledWg = fs.existsSync(path.join(bundledWgDir, 'wg-quick'));
  const escapedBundledDir = bundledWgDir.replace(/'/g, "'\\''");
  const installBundledCmds = hasBundledWg
    ? [
        `rm -rf "${MAC_BUNDLED_WG_INSTALL_DIR}"`,
        `cp -R '${escapedBundledDir}' "${MAC_BUNDLED_WG_INSTALL_DIR}"`,
        `/usr/sbin/chown -R root:wheel "${MAC_BUNDLED_WG_INSTALL_DIR}"`,
        `/bin/chmod -R a+rX,go-w "${MAC_BUNDLED_WG_INSTALL_DIR}"`,
      ]
    : [];

  const installCmd = [
    'mkdir -p /usr/local/libexec /etc/sudoers.d',
    ...installBundledCmds,
    `echo "${b64Helper}" | /usr/bin/base64 -D > "${MAC_HELPER_PATH}"`,
    `/usr/sbin/chown root:wheel "${MAC_HELPER_PATH}"`,
    `/bin/chmod 755 "${MAC_HELPER_PATH}"`,
    `echo "${b64Sudo}" | /usr/bin/base64 -D > /etc/sudoers.d/vpn3004`,
    '/usr/sbin/chown root:wheel /etc/sudoers.d/vpn3004',
    '/bin/chmod 440 /etc/sudoers.d/vpn3004',
    '/usr/sbin/visudo -cf /etc/sudoers.d/vpn3004 >/dev/null',
  ].join(' && ');

  const osa = `do shell script ${JSON.stringify(installCmd)} with administrator privileges`;
  await execFileAsync('/usr/bin/osascript', ['-e', osa]);
}

function invokeMacHelper(
  action:
    | 'up'
    | 'up-cached'
    | 'down'
    | 'repair'
    | 'provider-guard-on'
    | 'provider-guard-off'
    | 'provider-up'
    | 'provider-down'
    | 'provider-peer-set'
    | 'provider-peer-remove'
    | 'provider-transfer',
  configText?: string,
  extraArgs: string[] = []
): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn('/usr/bin/sudo', ['-n', MAC_HELPER_PATH, action, ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => {
      stdout += String(d);
    });
    proc.stderr.on('data', (d) => {
      stderr += String(d);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `WireGuard 헬퍼 실행 실패 (code ${code})`));
    });
    if (configText) {
      proc.stdin.write(configText, 'utf-8');
    }
    proc.stdin.end();
  });
}

function getBundledMacWireGuardDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'wireguard-mac')
    : path.resolve(__dirname, '../resources/wireguard-mac');
}

function findMacBinary(name: string): string | null {
  const candidates = [
    path.join(getBundledMacWireGuardDir(), name),
    `${MAC_BUNDLED_WG_INSTALL_DIR}/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function windowsTunnelServiceExists(): Promise<boolean> {
  try {
    await execFileAsync('sc.exe', ['query', `WireGuardTunnel$${WIN_CONSUMER_TUNNEL}`], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function configureStartupLaunch(enabled: boolean): Promise<void> {
  if (!app.isPackaged) return;
  if (process.platform === 'win32') {
    const exePath = process.execPath;
    if (enabled) {
      await execFileAsync(
        'schtasks.exe',
        [
          '/Create',
          '/TN',
          '3004VPN_AutoStart',
          '/TR',
          `"${exePath}" --minimized`,
          '/SC',
          'ONLOGON',
          '/RL',
          'HIGHEST',
          '/F',
        ],
        { windowsHide: true }
      ).catch(() => undefined);
    } else {
      await execFileAsync('schtasks.exe', ['/Delete', '/TN', '3004VPN_AutoStart', '/F'], {
        windowsHide: true,
      }).catch(() => undefined);
    }
  } else {
    app.setLoginItemSettings({ openAtLogin: enabled });
  }
}

function findWindowsWireGuardExe(): string | null {
  const candidates = [
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'WireGuard', 'wireguard.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WireGuard', 'wireguard.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function findWindowsWgExe(): string | null {
  const candidates = [
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'WireGuard', 'wg.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WireGuard', 'wg.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function resolveLatestWindowsWireGuardMsiUrl(): Promise<string> {
  const baseUrl = 'https://download.wireguard.com/windows-client';
  const fallback = `${baseUrl}/wireguard-amd64-0.5.3.msi`;
  try {
    const res = await fetch(`${baseUrl}/latest.sig`, {
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const text = await res.text();
      const match = text.match(/\b(wireguard-amd64-[\d.]+\.msi)\b/i);
      if (match && match[1]) {
        return `${baseUrl}/${match[1]}`;
      }
    }
  } catch {
  }
  return fallback;
}

async function ensureWindowsWireGuardInstalled(): Promise<string> {
  const existing = findWindowsWireGuardExe();
  if (existing) return existing;

  state.statusMessage = 'WireGuard 드라이버 자동 설치 중...';
  broadcastState();

  let tempMsiPath: string | null = null;
  try {
    const bundledCandidates = [
      path.join(process.resourcesPath, 'wireguard', 'wireguard-amd64.msi'),
      path.join(__dirname, '../resources/wireguard/wireguard-amd64.msi'),
    ];
    let msiPath = bundledCandidates.find((p) => fs.existsSync(p)) ?? null;

    if (!msiPath) {
      state.statusMessage = 'WireGuard 드라이버 다운로드 중...';
      broadcastState();
      const url = await resolveLatestWindowsWireGuardMsiUrl();
      const res = await fetch(url, { signal: AbortSignal.timeout(45000) });
      if (!res.ok) {
        throw new Error(`WireGuard 설치 파일 다운로드 실패 (HTTP ${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 500_000) {
        throw new Error('다운로드된 WireGuard 설치 파일이 올바르지 않습니다.');
      }
      tempMsiPath = path.join(os.tmpdir(), `3004vpn-wireguard-${Date.now()}.msi`);
      fs.writeFileSync(tempMsiPath, buf);
      msiPath = tempMsiPath;
    }

    state.statusMessage = 'WireGuard 드라이버 자동 설치 중...';
    broadcastState();

    const msiArgs = ['/i', msiPath, 'DO_NOT_LAUNCH=1', '/qn', '/norestart'];
    try {
      await execFileAsync('msiexec.exe', msiArgs, {
        windowsHide: true,
        timeout: 120000,
      });
    } catch {
      const escapedArgs = msiArgs.map((a) => `\`"${a.replace(/"/g, '')}\`"`).join(',');
      const psCmd = `Start-Process -FilePath "msiexec.exe" -ArgumentList ${escapedArgs} -Verb RunAs -Wait -WindowStyle Hidden`;
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
        windowsHide: true,
        timeout: 120000,
      });
    }

    for (let i = 0; i < 20; i++) {
      const installed = findWindowsWireGuardExe();
      if (installed) {
        state.toolMissing = false;
        return installed;
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    state.toolMissing = true;
    throw new Error(
      'WireGuard Windows 드라이버 자동 설치에 실패했습니다. 관리자 권한으로 다시 시도하거나 wireguard.com/install 에서 수동 설치해 주세요.'
    );
  } finally {
    state.statusMessage = null;
    if (tempMsiPath) {
      try {
        fs.unlinkSync(tempMsiPath);
      } catch {
      }
    }
  }
}

async function runWindowsWireGuardElevated(args: string[], autoInstall = false): Promise<void> {
  const wgExe = autoInstall ? await ensureWindowsWireGuardInstalled() : findWindowsWireGuardExe();
  if (!wgExe) {
    state.toolMissing = true;
    throw new Error('WireGuard Windows 드라이버가 설치되어 있지 않습니다. wireguard.com/install 에서 먼저 설치해 주세요.');
  }
  try {
    await execFileAsync(wgExe, args, { windowsHide: true });
  } catch {
    const escapedArgs = args.map((a) => `\`"${a.replace(/"/g, '')}\`"`).join(',');
    const psCmd = `Start-Process -FilePath "${wgExe}" -ArgumentList ${escapedArgs} -Verb RunAs -Wait -WindowStyle Hidden`;
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psCmd], { windowsHide: true });
  }
}

let activeConsumerRelay: ConsumerTransportBridge | null = null;
let relayFallbackGeneration = 0;

interface TunnelRelayOptions {
  nodeId?: string;
  isP2P?: boolean;
  apiUrl?: string;
  token?: string;
}

async function stopConsumerRelay(): Promise<void> {
  relayFallbackGeneration += 1;
  if (activeConsumerRelay) {
    const relay = activeConsumerRelay;
    activeConsumerRelay = null;
    await relay.stop().catch(() => undefined);
  }
}

function extractPeerPublicKey(configText: string): string | null {
  const m = configText.match(/^\s*PublicKey\s*=\s*([^\s#]+)/m);
  return m ? m[1].trim() : null;
}

async function switchTunnelEndpointToLocalRelay(peerPublicKey: string, localPort: number): Promise<void> {
  const endpoint = `127.0.0.1:${localPort}`;
  if (process.platform === 'win32') {
    const wgBin =
      findWindowsWgExe() ||
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'WireGuard', 'wg.exe');
    await execFileAsync(wgBin, ['set', WIN_CONSUMER_TUNNEL, 'peer', peerPublicKey, 'endpoint', endpoint], {
      windowsHide: true,
      timeout: 5000,
    });
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('wg', ['set', 'wg3004', 'peer', peerPublicKey, 'endpoint', endpoint], {
      timeout: 5000,
    });
    return;
  }
  throw new Error('이 플랫폼에서는 자동 릴레이 엔드포인트 전환이 아직 지원되지 않습니다.');
}

async function waitForTunnelRx(gen: number, checks: number, intervalMs = 500): Promise<boolean> {
  for (let i = 0; i < checks; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    if (gen !== relayFallbackGeneration || !state.connected) return false;
    const sample = await sampleTransferBytes();
    if (sample && sample.alive && sample.rx > 0) {
      return true;
    }
  }
  return false;
}

async function runP2PRelayFallbackWatch(
  gen: number,
  relayOpts: Required<Pick<TunnelRelayOptions, 'nodeId' | 'apiUrl' | 'token'>>,
  peerPublicKey: string,
  bypassInfo: RelayBypassInfo | null
): Promise<void> {
  // Stage 1: Direct P2P (UPnP / direct WireGuard endpoint)
  if (await waitForTunnelRx(gen, 9, 500)) {
    return;
  }
  if (gen !== relayFallbackGeneration || !state.connected) return;

  // Stage 2: UDP Hole Punching (STUN + Raspberry Pi signaling)
  state.statusMessage = '직접 P2P 차단 감지 - UDP 홀펀칭(STUN) 시도 중...';
  broadcastState();

  const punchBridge = new ConsumerHolePunchBridge(
    relayOpts.apiUrl,
    relayOpts.token,
    relayOpts.nodeId,
    bypassInfo
  );
  try {
    const punchLocalPort = await punchBridge.start();
    if (gen !== relayFallbackGeneration || !state.connected) {
      await punchBridge.stop().catch(() => undefined);
      return;
    }
    activeConsumerRelay = punchBridge;
    await switchTunnelEndpointToLocalRelay(peerPublicKey, punchLocalPort);
    if (gen !== relayFallbackGeneration || !state.connected) {
      await stopConsumerRelay();
      return;
    }
    if (await waitForTunnelRx(gen, 6, 500)) {
      state.statusMessage = 'UDP 홀펀칭 직통 P2P 연결됨 (이중 NAT 통과)';
      broadcastState();
      return;
    }
    // Punched socket opened but WireGuard handshake did not complete; clean up and fall through
    if (activeConsumerRelay === punchBridge) {
      activeConsumerRelay = null;
    }
    await punchBridge.stop().catch(() => undefined);
  } catch {
    if (activeConsumerRelay === punchBridge) {
      activeConsumerRelay = null;
    }
    await punchBridge.stop().catch(() => undefined);
  }

  if (gen !== relayFallbackGeneration || !state.connected) return;

  // Future Stage 2.5 slot: Cloud UDP Relay (e.g., Seoul Oracle Cloud Go UDP relay)
  // Plug a ConsumerTransportBridge with kind = 'cloud-udp-relay' here once deployed.

  // Stage 3: WebSocket Relay (ultimate fallback for Symmetric NAT / UDP-blocked networks)
  state.statusMessage = 'UDP 홀펀칭 실패 - WebSocket 릴레이 우회로 전환 중...';
  broadcastState();

  const wsBridge = new ConsumerRelayBridge(relayOpts.apiUrl, relayOpts.token, relayOpts.nodeId, bypassInfo);
  try {
    const localPort = await wsBridge.start();
    if (gen !== relayFallbackGeneration || !state.connected) {
      await wsBridge.stop();
      return;
    }
    activeConsumerRelay = wsBridge;
    await switchTunnelEndpointToLocalRelay(peerPublicKey, localPort);
    if (gen !== relayFallbackGeneration || !state.connected) {
      await stopConsumerRelay();
      return;
    }
    state.statusMessage = 'WebSocket 릴레이 우회 연결됨 (방화벽 자동 통과)';
    broadcastState();
  } catch (err) {
    await wsBridge.stop().catch(() => undefined);
    if (gen === relayFallbackGeneration && state.connected) {
      const msg = err instanceof Error ? err.message : String(err);
      state.statusMessage = `직접 P2P · 홀펀칭 · 릴레이 우회 실패: ${msg}`;
      broadcastState();
    }
  }
}

async function startWireGuardTunnel(
  configText: string,
  assignedIp: string,
  nodeName: string,
  relayOpts?: TunnelRelayOptions
): Promise<TunnelRuntimeState> {
  if (dvpnController?.getProviderState().active || dvpnController?.getProviderState().starting) {
    throw new Error('Provider 공유 모드가 켜져 있어 VPN에 연결할 수 없습니다. 먼저 공유 모드를 꺼주세요.');
  }
  if (tunnelOpInFlight) {
    return { ...state };
  }
  tunnelOpInFlight = true;
  await stopConsumerRelay();
  const currentGen = relayFallbackGeneration;
  state.connecting = true;
  state.lastError = null;
  state.statusMessage = null;
  state.toolMissing = false;
  broadcastState();

  const tunnelDir = path.join(app.getPath('userData'), 'tunnels');
  fs.mkdirSync(tunnelDir, { recursive: true });

  const canRelayFallback = Boolean(
    relayOpts?.isP2P && relayOpts.nodeId && relayOpts.apiUrl && relayOpts.token
  );
  const normalizedConfig = normalizeWireGuardConfig(configText, canRelayFallback);
  const peerPublicKey = canRelayFallback ? extractPeerPublicKey(normalizedConfig) : null;
  const bypassInfo =
    canRelayFallback && relayOpts?.apiUrl
      ? await captureRelayBypassInfo(relayOpts.apiUrl).catch(() => null)
      : null;

  try {
    if (process.platform === 'win32') {
      await disconnectConflictingMacWarp();
      const confPath = path.join(tunnelDir, `${WIN_CONSUMER_TUNNEL}.conf`);
      fs.writeFileSync(confPath, normalizedConfig, { encoding: 'ascii', mode: 0o600 });
      activeConfPath = confPath;
      if (await windowsTunnelServiceExists()) {
        await runWindowsWireGuardElevated(['/uninstalltunnelservice', WIN_CONSUMER_TUNNEL], false).catch(() => undefined);
      }
      await runWindowsWireGuardElevated(['/installtunnelservice', confPath], true);
    } else if (process.platform === 'darwin') {
      const wgQuick = findMacBinary('wg-quick');
      if (!wgQuick) {
        state.toolMissing = true;
        throw new Error(
          'macOS WireGuard CLI(wireguard-tools)가 아직 설치되지 않았습니다. 터미널에서 brew install wireguard-tools 를 설치해 주세요.'
        );
      }
      const localCachePath = path.join(tunnelDir, 'wg3004.conf');
      fs.writeFileSync(localCachePath, normalizedConfig, { encoding: 'utf-8', mode: 0o600 });
      await disconnectConflictingMacWarp();
      await ensureMacPrivilegedHelper();
      await invokeMacHelper('up', normalizedConfig);
    } else {
      const confPath = path.join(tunnelDir, 'wg3004.conf');
      fs.writeFileSync(confPath, normalizedConfig, { encoding: 'utf-8', mode: 0o600 });
      activeConfPath = confPath;
      await execFileAsync('pkexec', ['wg-quick', 'up', confPath]);
    }

    prevRx = 0;
    prevTx = 0;
    prevSampleTs = Date.now();
    state.connected = true;
    state.connecting = false;
    state.assignedIp = assignedIp;
    state.nodeName = nodeName;
    state.connectedAt = Date.now();
    startStatsPolling();
    broadcastState();
    if (canRelayFallback && peerPublicKey && relayOpts?.nodeId && relayOpts.apiUrl && relayOpts.token) {
      void runP2PRelayFallbackWatch(
        currentGen,
        { nodeId: relayOpts.nodeId, apiUrl: relayOpts.apiUrl, token: relayOpts.token },
        peerPublicKey,
        bypassInfo
      );
    }
    return { ...state };
  } catch (err) {
    state.connected = false;
    state.connecting = false;
    state.statusMessage = null;
    state.lastError = err instanceof Error ? err.message : String(err);
    broadcastState();
    throw err;
  } finally {
    tunnelOpInFlight = false;
  }
}

async function stopWireGuardTunnel(silent = false): Promise<TunnelRuntimeState> {
  if (tunnelOpInFlight && !silent) {
    return { ...state };
  }
  tunnelOpInFlight = true;
  if (!silent) {
    state.connecting = true;
    broadcastState();
  }
  stopStatsPolling();
  await stopConsumerRelay();

  try {
    if (process.platform === 'win32') {
      if (await windowsTunnelServiceExists()) {
        await runWindowsWireGuardElevated(['/uninstalltunnelservice', WIN_CONSUMER_TUNNEL]).catch(() => undefined);
      }
    } else if (process.platform === 'darwin') {
      if (await isMacHelperReady()) {
        await invokeMacHelper('down').catch(() => undefined);
      } else if (fs.existsSync(MAC_HELPER_PATH)) {
        await invokeMacHelper('down').catch(() => undefined);
      }
    }
  } finally {
    tunnelOpInFlight = false;
    if (!silent) {
      state.connected = false;
      state.connecting = false;
      state.connectedAt = null;
      state.rxSpeedBps = 0;
      state.txSpeedBps = 0;
      broadcastState();
    }
  }
  return { ...state };
}

async function repairNetworkState(): Promise<boolean> {
  stopStatsPolling();
  await stopConsumerRelay();
  if (process.platform === 'darwin') {
    await ensureMacPrivilegedHelper();
    await invokeMacHelper('repair');
  } else if (process.platform === 'win32') {
    if (await windowsTunnelServiceExists()) {
      await runWindowsWireGuardElevated(['/uninstalltunnelservice', WIN_CONSUMER_TUNNEL]).catch(() => undefined);
    }
    await execFileAsync('ipconfig.exe', ['/flushdns'], { windowsHide: true }).catch(() => undefined);
  }
  state.connected = false;
  state.connecting = false;
  state.connectedAt = null;
  state.rxSpeedBps = 0;
  state.txSpeedBps = 0;
  broadcastState();
  return true;
}

async function sampleTransferBytes(): Promise<{ alive: boolean; rx: number; tx: number } | null> {
  try {
    if (process.platform === 'win32') {
      const wgBin = findWindowsWgExe() || path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'WireGuard', 'wg.exe');
      const { stdout } = await execFileAsync(wgBin, ['show', WIN_CONSUMER_TUNNEL, 'transfer'], { windowsHide: true });
      const parts = stdout.trim().split(/\s+/);
      if (parts.length >= 3) {
        return { alive: true, rx: Number(parts[1]) || 0, tx: Number(parts[2]) || 0 };
      }
      return { alive: stdout.trim().length > 0, rx: 0, tx: 0 };
    } else if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('/usr/sbin/netstat', ['-ibn'], { timeout: 2000 });
      let foundIface = false;
      let bestRx = 0;
      let bestTx = 0;
      for (const line of stdout.split('\n')) {
        if (line.startsWith('utun') && state.assignedIp && line.includes(state.assignedIp)) {
          foundIface = true;
          const cols = line.trim().split(/\s+/);
          if (cols.length >= 10) {
            bestRx = Number(cols[6]) || 0;
            bestTx = Number(cols[9]) || 0;
          }
        }
      }
      return { alive: foundIface, rx: bestRx, tx: bestTx };
    }
  } catch {
  }
  return null;
}

function startStatsPolling(): void {
  stopStatsPolling();
  let missingCount = 0;
  let pollingBusy = false;
  pollTimer = setInterval(async () => {
    if (!state.connected || pollingBusy) return;
    pollingBusy = true;
    try {
      const sample = await sampleTransferBytes();
      if (!sample) return;
      if (process.platform === 'darwin' && state.assignedIp) {
        if (!sample.alive) {
          missingCount += 1;
          if (missingCount >= 3) {
            stopStatsPolling();
            state.connected = false;
            state.connectedAt = null;
            state.rxSpeedBps = 0;
            state.txSpeedBps = 0;
            state.lastError = '터널 인터페이스가 외부 요인(다른 VPN 또는 네트워크 전환)으로 해제되었습니다.';
            broadcastState();
            return;
          }
        } else {
          missingCount = 0;
        }
      }
      if (sample.rx > 0 || sample.tx > 0) {
        const now = Date.now();
        const dtSec = Math.max(0.5, (now - prevSampleTs) / 1000);
        if (prevRx > 0 || prevTx > 0) {
          state.rxSpeedBps = Math.max(0, (sample.rx - prevRx) / dtSec);
          state.txSpeedBps = Math.max(0, (sample.tx - prevTx) / dtSec);
        }
        prevRx = sample.rx;
        prevTx = sample.tx;
        prevSampleTs = now;
        state.rxBytes = sample.rx;
        state.txBytes = sample.tx;
        broadcastState();
      }
    } finally {
      pollingBusy = false;
    }
  }, 2500);
}

function stopStatsPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function measureTcpLatencyMs(host: string, port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (val: number | null) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(val);
      }
    };
    socket.setTimeout(2200);
    socket.once('connect', () => finish(Date.now() - start));
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
    socket.connect(port, host);
  });
}

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function measureIcmpPingMs(targetHost: string): Promise<number | null> {
  if (!/^[a-zA-Z0-9.-]+$/.test(targetHost)) return null;
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('ping.exe', ['-n', '1', '-w', '1200', targetHost], {
        windowsHide: true,
      });
      const m = stdout.match(/[=<](\d+)\s*ms/i);
      return m ? Math.max(1, Number(m[1])) : null;
    } else {
      const { stdout } = await execFileAsync('/sbin/ping', ['-c', '1', '-W', '1200', targetHost]);
      const m = stdout.match(/time[=<]([\d.]+)\s*ms/i);
      return m ? Math.max(1, Math.round(Number(m[1]))) : null;
    }
  } catch {
    return null;
  }
}

function createWindow(): void {
  const startHidden = process.argv.includes('--minimized');
  const iconCandidate = path.join(__dirname, '../resources/icon.png');
  mainWindow = new BrowserWindow({
    width: 920,
    height: 670,
    minWidth: 840,
    minHeight: 640,
    show: !startHidden,
    title: '3004 dVPN',
    icon: fs.existsSync(iconCandidate) ? iconCandidate : undefined,
    backgroundColor: '#09090B',
    frame: process.platform === 'darwin',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 18 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (!devUrl) {
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http: https:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          ],
        },
      });
    });
  }
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });
}

let dvpnController: ElectronDvpnController | null = null;

function getDvpnController(): ElectronDvpnController {
  if (!dvpnController) {
    dvpnController = new ElectronDvpnController({
      onProviderStateChange: (pState) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('dvpn:provider-state-changed', pState);
        }
      },
      getDataDir: () => app.getPath('userData'),
      ensureWindowsWireGuard: () => ensureWindowsWireGuardInstalled(),
      findWindowsWgExe: () => findWindowsWgExe(),
      enableMacFirewall: async (iface: string) => {
        if (process.platform === 'darwin') {
          if (!(await isMacHelperReady())) {
            await ensureMacPrivilegedHelper();
          }
          await invokeMacHelper('provider-guard-on', undefined, [iface]);
        }
      },
      disableMacFirewall: async () => {
        if (process.platform === 'darwin' && (await isMacHelperReady())) {
          await invokeMacHelper('provider-guard-off');
        }
      },
      startMacProvider: async (configText: string) => {
        if (process.platform !== 'darwin') return;
        const wgQuick = findMacBinary('wg-quick');
        if (!wgQuick) {
          throw new Error(
            'macOS WireGuard CLI(wireguard-tools)가 설치되지 않았습니다. 터미널에서 brew install wireguard-tools 를 실행해 주세요.'
          );
        }
        await ensureMacPrivilegedHelper();
        await invokeMacHelper('provider-up', configText);
      },
      stopMacProvider: async () => {
        if (process.platform === 'darwin' && (await isMacHelperReady())) {
          await invokeMacHelper('provider-down').catch(() => undefined);
        }
      },
      setMacProviderPeer: async (publicKey: string, allowedIp: string, presharedKey: string) => {
        if (process.platform !== 'darwin') return;
        await invokeMacHelper('provider-peer-set', presharedKey ? `${presharedKey}\n` : '', [
          publicKey,
          allowedIp,
        ]);
      },
      removeMacProviderPeer: async (publicKey: string) => {
        if (process.platform !== 'darwin') return;
        await invokeMacHelper('provider-peer-remove', undefined, [publicKey]).catch(() => undefined);
      },
      readMacProviderTransfer: async () => {
        if (process.platform !== 'darwin' || !(await isMacHelperReady())) return '';
        return invokeMacHelper('provider-transfer').catch(() => '');
      },
      beforeConnectP2P: async () => {
        const check = await detectConflictingVpns().catch(() => ({ conflicts: [], hasWarp: false }));
        if (check.hasWarp) {
          await disconnectConflictingMacWarp().catch(() => false);
        }
      },
      afterDisconnectP2P: async () => {
        await repairNetworkState().catch(() => false);
      },
    });
  }
  return dvpnController;
}

app.on('before-quit', () => {
  isQuitting = true;
  stopOnboardingRelay();
  void stopConsumerRelay();
  if (dvpnController) {
    void dvpnController.shutdown();
  }
});

async function adoptExistingTunnelOnBoot(): Promise<void> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/sbin/ifconfig', [], { timeout: 2500 });
      const blocks = stdout.split(/\n(?=[a-zA-Z0-9]+: flags=)/);
      for (const block of blocks) {
        if (!/^utun\d+:/.test(block)) continue;
        const m = block.match(/\binet (10\.77\.0\.\d+)\b/);
        if (m) {
          state.connected = true;
          state.connecting = false;
          state.assignedIp = m[1];
          state.nodeName = '대한민국 · 3004 본사';
          state.connectedAt = Date.now();
          startStatsPolling();
          return;
        }
      }
    } catch {
    }
  }
}

app.whenReady().then(async () => {
  const initialSettings = loadSettings();
  void configureStartupLaunch(initialSettings.launchAtStartup);
  await adoptExistingTunnelOnBoot();

  tray = new Tray(getTrayIcon(state.connected));
  tray.on('click', () => showMainWindow());
  updateTrayMenu();
  createWindow();

  ipcMain.handle('settings:get', () => loadSettings());

  ipcMain.handle('settings:update', async (_evt, patch: Partial<PersistedSettings>) => {
    const next = { ...loadSettings(), ...patch };
    saveSettings(next);
    if (typeof patch.launchAtStartup === 'boolean') {
      await configureStartupLaunch(patch.launchAtStartup);
    }
    return next;
  });

  ipcMain.handle('vpn:get-state', () => ({ ...state, platform: process.platform }));

  ipcMain.handle('win:minimize', () => mainWindow?.minimize());
  ipcMain.handle('win:toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('win:close', () => mainWindow?.hide());

  ipcMain.handle(
    'vpn:connect',
    async (
      _evt,
      payload: {
        config: string;
        assignedIp: string;
        nodeName: string;
        nodeId?: string;
        isP2P?: boolean;
        apiUrl?: string;
        token?: string;
      }
    ) => {
      return startWireGuardTunnel(payload.config, payload.assignedIp, payload.nodeName, {
        nodeId: payload.nodeId,
        isP2P: payload.isP2P,
        apiUrl: payload.apiUrl,
        token: payload.token,
      });
    }
  );

  ipcMain.handle('vpn:connect-cached', async (_evt, payload: { nodeName: string }) => {
    if (tunnelOpInFlight) {
      return { ...state };
    }
    const tunnelDir = path.join(app.getPath('userData'), 'tunnels');
    if (process.platform === 'win32') {
      const confPath = path.join(tunnelDir, `${WIN_CONSUMER_TUNNEL}.conf`);
      if (!fs.existsSync(confPath)) {
        throw new Error('저장된 로컬 터널 프로필이 없습니다. 외부 터널 주소를 갱신해 주세요.');
      }
      const text = fs.readFileSync(confPath, 'utf-8');
      const m = text.match(/^\s*Address\s*=\s*([0-9.]+)/m);
      return startWireGuardTunnel(text, m ? m[1] : '10.77.0.2', payload.nodeName);
    }
    if (process.platform === 'darwin') {
      const wgQuick = findMacBinary('wg-quick');
      if (!wgQuick) {
        state.toolMissing = true;
        broadcastState();
        throw new Error(
          'macOS WireGuard CLI(wireguard-tools)가 아직 설치되지 않았습니다. 터미널에서 brew install wireguard-tools 를 설치해 주세요.'
        );
      }
      tunnelOpInFlight = true;
      state.connecting = true;
      state.lastError = null;
      state.toolMissing = false;
      broadcastState();
      try {
        await disconnectConflictingMacWarp();
        await ensureMacPrivilegedHelper();
        try {
          const ipOut = await invokeMacHelper('up-cached');
          prevRx = 0;
          prevTx = 0;
          prevSampleTs = Date.now();
          state.connected = true;
          state.connecting = false;
          state.assignedIp = ipOut || '10.77.0.8';
          state.nodeName = payload.nodeName;
          state.connectedAt = Date.now();
          startStatsPolling();
          broadcastState();
          return { ...state };
        } catch (helperErr) {
          const userCache = path.join(tunnelDir, 'wg3004.conf');
          if (fs.existsSync(userCache)) {
            const text = normalizeWireGuardConfig(fs.readFileSync(userCache, 'utf-8'));
            const m = text.match(/^\s*Address\s*=\s*([0-9.]+)/m);
            await invokeMacHelper('up', text);
            prevRx = 0;
            prevTx = 0;
            prevSampleTs = Date.now();
            state.connected = true;
            state.connecting = false;
            state.assignedIp = m ? m[1] : '10.77.0.8';
            state.nodeName = payload.nodeName;
            state.connectedAt = Date.now();
            startStatsPolling();
            broadcastState();
            return { ...state };
          }
          throw helperErr;
        }
      } catch (err) {
        state.connected = false;
        state.connecting = false;
        state.lastError = err instanceof Error ? err.message : String(err);
        broadcastState();
        throw err;
      } finally {
        tunnelOpInFlight = false;
      }
    }
    throw new Error('지원되지 않는 플랫폼입니다.');
  });

  ipcMain.handle('vpn:disconnect', async () => stopWireGuardTunnel(false));

  ipcMain.handle('vpn:save-conf', async (_evt, payload: { filename: string; content: string }) => {
    if (!mainWindow) return false;
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'WireGuard 설정 파일(.conf) 저장',
      defaultPath: payload.filename,
      filters: [{ name: 'WireGuard Config', extensions: ['conf'] }],
    });
    if (res.canceled || !res.filePath) return false;
    fs.writeFileSync(res.filePath, payload.content, { encoding: 'ascii', mode: 0o600 });
    shell.showItemInFolder(res.filePath);
    return true;
  });

  ipcMain.handle('net:ping', async (_evt, payload: { host: string; apiUrl: string; isLocal: boolean }) => {
    if (state.connected && payload.isLocal) {
      const tunnelMs = await measureIcmpPingMs('10.77.0.1');
      if (tunnelMs !== null) return tunnelMs;
      try {
        const t0 = performance.now();
        const res = await fetch('http://10.77.0.1:8000/api/v1/ping', {
          signal: AbortSignal.timeout(1800),
        });
        if (res.ok) return Math.max(1, Math.round(performance.now() - t0));
      } catch {
      }
    }

    const directIcmp = await measureIcmpPingMs(payload.host);
    if (directIcmp !== null) return directIcmp;

    const tcpMs = await measureTcpLatencyMs(payload.host, 443);
    if (tcpMs !== null) return tcpMs;

    if (payload.isLocal) {
      try {
        const clean = payload.apiUrl.replace(/\/+$/, '');
        await fetch(`${clean}/api/v1/ping`, { signal: AbortSignal.timeout(2500) });
        const t1 = performance.now();
        const res = await fetch(`${clean}/api/v1/ping`, { signal: AbortSignal.timeout(2500) });
        if (res.ok) return Math.max(1, Math.round(performance.now() - t1));
      } catch {
      }
    }
    return null;
  });

  ipcMain.handle('net:public-ip', async (_evt, apiUrl: string) => {
    try {
      const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(3500) });
      if (res.ok) {
        const j = (await res.json()) as { ip: string };
        return j.ip;
      }
    } catch {
    }
    try {
      const res = await fetch('https://checkip.amazonaws.com', { signal: AbortSignal.timeout(3500) });
      if (res.ok) {
        const txt = (await res.text()).trim();
        if (/^\d+\.\d+\.\d+\.\d+$/.test(txt)) return txt;
      }
    } catch {
    }
    try {
      const clean = apiUrl.replace(/\/+$/, '');
      const res = await fetch(`${clean}/api/v1/my-ip`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const j = (await res.json()) as { ip: string };
        return j.ip;
      }
    } catch {
    }
    return '조회 실패';
  });

  ipcMain.handle('net:check-vpn-conflicts', async () => detectConflictingVpns());

  ipcMain.handle('net:disconnect-warp', async () => disconnectConflictingMacWarp());

  ipcMain.handle('net:repair-network', async () => repairNetworkState());

  ipcMain.handle('update:get-state', () => ({ ...updateState, currentVersion: app.getVersion() }));
  ipcMain.handle('update:check', async () => checkForAppUpdates(false));
  ipcMain.handle('update:install', async () => triggerInstallUpdate());

  ipcMain.handle('relay:get-state', () => ({ ...relayState }));
  ipcMain.handle('relay:start', async () => startOnboardingRelay());
  ipcMain.handle('relay:stop', () => stopOnboardingRelay());

  ipcMain.handle(
    'api:request',
    async (
      _evt,
      payload: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number;
      }
    ) => {
      try {
        const res = await fetch(payload.url, {
          method: payload.method || 'GET',
          headers: payload.headers,
          body: payload.body,
          signal: AbortSignal.timeout(payload.timeoutMs ?? 7000),
        });
        const text = await res.text();
        return {
          ok: res.ok,
          status: res.status,
          contentType: res.headers.get('content-type') || '',
          text,
        };
      } catch (err) {
        const isTimeout =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        return {
          ok: false,
          status: 0,
          contentType: '',
          text: '',
          timeout: isTimeout,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );

  ipcMain.handle('dvpn:provider-state', () => getDvpnController().getProviderState());
  ipcMain.handle('dvpn:provider-start', async (_evt, payload: ProviderStartPayload) => {
    if (state.connected || state.connecting) {
      return {
        ...getDvpnController().getProviderState(),
        lastError: 'VPN에 연결된 상태에서는 공유 모드를 켤 수 없습니다. 먼저 VPN 연결을 해제해 주세요.',
      };
    }
    return getDvpnController().startProvider(payload);
  });
  ipcMain.handle('dvpn:provider-stop', async () => getDvpnController().stopProvider());
  ipcMain.handle(
    'dvpn:connect-p2p',
    async (_evt, payload: { providerId: string; nodeName: string; consumerId?: string }) => {
      state.connecting = true;
      state.lastError = null;
      state.statusMessage = 'P2P 터널 협상 중...';
      broadcastState();
      try {
        await getDvpnController().connectP2P(payload);
        state.connected = true;
        state.connecting = false;
        state.nodeName = payload.nodeName;
        state.assignedIp = 'P2P (myst)';
        state.connectedAt = Date.now();
        state.statusMessage = null;
        broadcastState();
        return { ...state, platform: process.platform };
      } catch (err) {
        state.connected = false;
        state.connecting = false;
        state.statusMessage = null;
        state.lastError = err instanceof Error ? err.message : String(err);
        broadcastState();
        throw err;
      }
    }
  );
  ipcMain.handle('dvpn:disconnect-p2p', async () => {
    await getDvpnController().disconnectP2P();
    state.connected = false;
    state.connecting = false;
    state.assignedIp = null;
    state.connectedAt = null;
    state.statusMessage = null;
    broadcastState();
    return { ...state, platform: process.platform };
  });

  if (app.isPackaged) {
    initAutoUpdater();
    setTimeout(() => void checkForAppUpdates(true), 4000);
    setInterval(() => void checkForAppUpdates(true), 4 * 60 * 60 * 1000);
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  } else {
    showMainWindow();
  }
});
