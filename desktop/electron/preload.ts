import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('vpnDesktop', {
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Record<string, unknown>) => ipcRenderer.invoke('settings:update', patch),
  getVpnState: () => ipcRenderer.invoke('vpn:get-state'),
  minimizeWindow: () => ipcRenderer.invoke('win:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('win:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('win:close'),
  connectTunnel: (payload: {
    config: string;
    assignedIp: string;
    nodeName: string;
    nodeId?: string;
    isP2P?: boolean;
    apiUrl?: string;
    token?: string;
  }) => ipcRenderer.invoke('vpn:connect', payload),
  connectCachedTunnel: (payload: { nodeName: string }) =>
    ipcRenderer.invoke('vpn:connect-cached', payload),
  disconnectTunnel: () => ipcRenderer.invoke('vpn:disconnect'),
  saveConfFile: (payload: { filename: string; content: string }) =>
    ipcRenderer.invoke('vpn:save-conf', payload),
  measurePing: (payload: { host: string; apiUrl: string; isLocal: boolean }) =>
    ipcRenderer.invoke('net:ping', payload),
  fetchPublicIp: (apiUrl: string) => ipcRenderer.invoke('net:public-ip', apiUrl),
  checkVpnConflicts: () => ipcRenderer.invoke('net:check-vpn-conflicts'),
  disconnectWarp: () => ipcRenderer.invoke('net:disconnect-warp'),
  repairNetwork: () => ipcRenderer.invoke('net:repair-network'),
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  getRelayState: () => ipcRenderer.invoke('relay:get-state'),
  startRelay: () => ipcRenderer.invoke('relay:start'),
  stopRelay: () => ipcRenderer.invoke('relay:stop'),
  httpRequest: (payload: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }) => ipcRenderer.invoke('api:request', payload),
  getProviderState: () => ipcRenderer.invoke('dvpn:provider-state'),
  startProviderMode: (payload: {
    apiUrl: string;
    token: string;
    nodeId?: string;
    nodeName?: string;
    customEndpoint?: string;
    listenPort?: number;
  }) => ipcRenderer.invoke('dvpn:provider-start', payload),
  stopProviderMode: () => ipcRenderer.invoke('dvpn:provider-stop'),
  connectMystP2P: (payload: {
    providerId: string;
    nodeName: string;
    consumerId?: string;
  }) => ipcRenderer.invoke('dvpn:connect-p2p', payload),
  disconnectMystP2P: () => ipcRenderer.invoke('dvpn:disconnect-p2p'),
  onStateChange: (cb: (state: unknown) => void) => {
    const handler = (_evt: Electron.IpcRendererEvent, s: unknown) => cb(s);
    ipcRenderer.on('vpn:state', handler);
    return () => ipcRenderer.removeListener('vpn:state', handler);
  },
  onUpdateStateChange: (cb: (state: unknown) => void) => {
    const handler = (_evt: Electron.IpcRendererEvent, s: unknown) => cb(s);
    ipcRenderer.on('update:state', handler);
    return () => ipcRenderer.removeListener('update:state', handler);
  },
  onRelayStateChange: (cb: (state: unknown) => void) => {
    const handler = (_evt: Electron.IpcRendererEvent, s: unknown) => cb(s);
    ipcRenderer.on('relay:state', handler);
    return () => ipcRenderer.removeListener('relay:state', handler);
  },
  onProviderStateChange: (cb: (state: unknown) => void) => {
    const handler = (_evt: Electron.IpcRendererEvent, s: unknown) => cb(s);
    ipcRenderer.on('dvpn:provider-state-changed', handler);
    return () => ipcRenderer.removeListener('dvpn:provider-state-changed', handler);
  },
  onTrayQuickConnect: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on('tray:quick-connect', handler);
    return () => ipcRenderer.removeListener('tray:quick-connect', handler);
  },
});
