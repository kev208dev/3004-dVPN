import {
  AdminOverview,
  ConnectSession,
  MyDeviceItem,
  PointsSummary,
  UserProfile,
  VpnNode,
} from './types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function normalizeServerUrl(raw: string): string {
  let s = raw.trim().replace(/\/+$/, '');
  if (!s) return 'https://dvpn3004.tailbaa1a1.ts.net';
  if (!/^https?:\/\//i.test(s)) {
    const isPrivateIp = /^(10\.|192\.168\.|127\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(s);
    s = `${isPrivateIp ? 'http' : 'https'}://${s}`;
  }
  return s;
}

const INTERNAL_GW_URL = 'http://10.77.0.1:8100';
let preferInternalUntil = 0;

export function hintPreferInternalGateway(durationMs = 90_000): void {
  preferInternalUntil = Date.now() + durationMs;
}

export function clearInternalGatewayPreference(): void {
  preferInternalUntil = 0;
}

async function fetchOnce(
  url: string,
  options: RequestInit,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<Response> {
  if (typeof window !== 'undefined' && window.vpnDesktop?.httpRequest) {
    const res = await window.vpnDesktop.httpRequest({
      url,
      method: options.method || 'GET',
      headers,
      body: typeof options.body === 'string' ? options.body : undefined,
      timeoutMs,
    });
    if (res.status === 0) {
      if (res.timeout) {
        throw new DOMException(res.error || 'TimeoutError', 'TimeoutError');
      }
      throw new TypeError(res.error || 'Failed to fetch');
    }
    return new Response(res.text, {
      status: res.status,
      headers: { 'content-type': res.contentType || 'application/json' },
    });
  }
  return fetch(url, {
    ...options,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function isDeadCloudflareResponse(res: Response, baseUrl: string): boolean {
  if (
    res.status === 530 ||
    res.status === 502 ||
    res.status === 503 ||
    res.status === 521 ||
    res.status === 522 ||
    res.status === 523
  ) {
    return true;
  }
  if (baseUrl.includes('.trycloudflare.com') || baseUrl.includes('.lhr.life')) {
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return true;
  }
  return false;
}

async function requestJson<T>(
  baseUrl: string,
  path: string,
  options: RequestInit = {},
  token?: string | null,
  timeoutMs = 7000
): Promise<T> {
  const normalizedBase = normalizeServerUrl(baseUrl);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let res: Response | null = null;
  let primaryErr: unknown = null;

  if (normalizedBase !== INTERNAL_GW_URL && Date.now() < preferInternalUntil) {
    try {
      res = await fetchOnce(`${INTERNAL_GW_URL}${path}`, options, headers, 1600);
      preferInternalUntil = Date.now() + 90_000;
    } catch {
      preferInternalUntil = 0;
      res = null;
    }
  }

  if (!res) {
    try {
      res = await fetchOnce(`${normalizedBase}${path}`, options, headers, timeoutMs);
      if (normalizedBase !== INTERNAL_GW_URL && isDeadCloudflareResponse(res, normalizedBase)) {
        res = null;
      }
    } catch (err) {
      primaryErr = err;
      res = null;
    }
  }

  if (!res && normalizedBase !== INTERNAL_GW_URL) {
    try {
      res = await fetchOnce(`${INTERNAL_GW_URL}${path}`, options, headers, 1400);
      preferInternalUntil = Date.now() + 90_000;
    } catch {
      res = null;
    }
  }

  if (!res) {
    const isInternalAddr = normalizedBase.includes('10.77.0.1');
    if (
      primaryErr instanceof DOMException &&
      (primaryErr.name === 'TimeoutError' || primaryErr.name === 'AbortError')
    ) {
      throw new ApiError(
        isInternalAddr
          ? '응답 시간 초과: 아직 VPN 연결 전이므로 [서버 설정]에 외부 주소(https://...trycloudflare.com)를 입력해 주세요.'
          : `외부 터널(${normalizedBase}) 응답 시간이 초과되었습니다.`,
        0
      );
    }
    throw new ApiError(
      isInternalAddr
        ? '내부 주소(10.77.0.1)에 닿을 수 없습니다. [서버 설정]에 외부 주소(https://...trycloudflare.com)를 입력해 주세요.'
        : `외부 터널(${normalizedBase})이 꺼져 있거나 연결할 수 없습니다.`,
      0
    );
  }

  if (!res.ok) {
    let detail = `서버 오류 (HTTP ${res.status})`;
    try {
      const errBody = await res.json();
      if (typeof errBody?.detail === 'string') {
        detail = errBody.detail;
      } else if (Array.isArray(errBody?.detail) && errBody.detail.length > 0) {
        const firstErr = errBody.detail[0];
        const firstMsg = firstErr?.msg;
        const loc = Array.isArray(firstErr?.loc) ? String(firstErr.loc[firstErr.loc.length - 1] || '') : '';
        if (typeof firstMsg === 'string') {
          const cleaned = firstMsg.replace(/^Value error,\s*/i, '');
          if (/String should match pattern/i.test(cleaned) && loc === 'username') {
            detail = '아이디는 영문, 숫자, 밑줄(_), 하이픈(-)만 사용할 수 있습니다.';
          } else if (/String should have at least/i.test(cleaned) && loc === 'username') {
            detail = '아이디는 3~32자로 입력해 주세요.';
          } else if (/String should have at least/i.test(cleaned) && loc === 'invite_code') {
            detail = '관리자에게 받은 초대코드를 정확히 입력해 주세요.';
          } else if (/String should match pattern/i.test(cleaned)) {
            detail = '입력 형식이 올바르지 않습니다. 영문과 숫자로 다시 입력해 주세요.';
          } else {
            detail = cleaned;
          }
        }
      }
    } catch {
    }
    throw new ApiError(detail, res.status);
  }
  return (await res.json()) as T;
}

export const apiClient = {
  checkHealth: async (baseUrl: string) => {
    const t0 = performance.now();
    let data: { status: string; bootstrap_required: boolean };
    try {
      data = await requestJson<{ status: string; bootstrap_required: boolean }>(
        baseUrl,
        '/api/v1/health',
        {},
        null,
        7500
      );
    } catch (firstErr) {
      if (firstErr instanceof ApiError && firstErr.status === 0) {
        await new Promise((r) => setTimeout(r, 700));
        data = await requestJson<{ status: string; bootstrap_required: boolean }>(
          baseUrl,
          '/api/v1/health',
          {},
          null,
          7500
        );
      } else {
        throw firstErr;
      }
    }
    const rttMs = Math.max(1, Math.round(performance.now() - t0));
    return { ...data, rttMs, normalizedUrl: normalizeServerUrl(baseUrl) };
  },

  bootstrap: (baseUrl: string, username: string, password: string) =>
    requestJson<{ access_token: string; user: UserProfile }>(
      baseUrl,
      '/api/v1/auth/bootstrap',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      null,
      7000
    ),

  register: (baseUrl: string, username: string, password: string, inviteCode: string) =>
    requestJson<{ access_token: string; user: UserProfile }>(
      baseUrl,
      '/api/v1/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ username, password, invite_code: inviteCode }),
      },
      null,
      7000
    ),

  login: (baseUrl: string, username: string, password: string) =>
    requestJson<{ access_token: string; user: UserProfile }>(
      baseUrl,
      '/api/v1/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      null,
      7000
    ),

  changePassword: (
    baseUrl: string,
    token: string,
    currentPassword: string,
    newPassword: string
  ) =>
    requestJson<{ ok: boolean; access_token?: string }>(
      baseUrl,
      '/api/v1/auth/change-password',
      {
        method: 'POST',
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      },
      token
    ),

  getMe: (baseUrl: string, token: string) =>
    requestJson<{ user: UserProfile; devices?: MyDeviceItem[] }>(baseUrl, '/api/v1/me', {}, token, 6000),

  getPointsSummary: (baseUrl: string, token: string, limit = 30) =>
    requestJson<PointsSummary>(baseUrl, `/api/v1/points/me?limit=${limit}`, {}, token, 6000),

  listMyDevices: async (baseUrl: string, token: string): Promise<MyDeviceItem[]> => {
    try {
      return await requestJson<MyDeviceItem[]>(baseUrl, '/api/v1/my-devices', {}, token, 6000);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        const me = await requestJson<{ user: UserProfile; devices?: MyDeviceItem[] }>(
          baseUrl,
          '/api/v1/me',
          {},
          token,
          6000
        );
        return (me.devices || []).map((d) => ({
          ...d,
          enabled: Boolean(d.enabled),
          online: Boolean(d.online),
          rx_bytes: d.rx_bytes ?? 0,
          tx_bytes: d.tx_bytes ?? 0,
        }));
      }
      throw err;
    }
  },

  deleteMyDevice: (baseUrl: string, token: string, deviceId: number) =>
    requestJson<{ id: number; deleted: boolean }>(
      baseUrl,
      `/api/v1/my-devices/${deviceId}`,
      { method: 'DELETE' },
      token
    ),

  updateUserRole: (baseUrl: string, token: string, userId: number, role: 'admin' | 'member') =>
    requestJson<{ id: number; username: string; role: 'admin' | 'member' }>(
      baseUrl,
      `/api/v1/admin/users/${userId}/role`,
      { method: 'POST', body: JSON.stringify({ role }) },
      token
    ),

  updateUserPoints: (
    baseUrl: string,
    token: string,
    userId: number,
    mode: 'set' | 'adjust',
    amount: number,
    reason = ''
  ) =>
    requestJson<{
      id: number;
      username: string;
      old_points: number;
      points: number;
      delta: number;
      mode: 'set' | 'adjust';
      reason: string;
    }>(
      baseUrl,
      `/api/v1/admin/users/${userId}/points`,
      { method: 'POST', body: JSON.stringify({ mode, amount, reason }) },
      token
    ),

  listNodes: (baseUrl: string, token: string) =>
    requestJson<VpnNode[]>(baseUrl, '/api/v1/nodes', {}, token),

  connect: (
    baseUrl: string,
    token: string,
    payload: {
      node_id: string;
      device_uid: string;
      device_name: string;
      platform: 'windows' | 'macos' | 'linux' | 'other';
      mode: 'full' | 'split';
      client_public_key?: string;
    },
    timeoutMs = 8000
  ) =>
    requestJson<ConnectSession>(
      baseUrl,
      '/api/v1/connect',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
      timeoutMs
    ),

  getAdminOverview: (baseUrl: string, token: string) =>
    requestJson<AdminOverview>(baseUrl, '/api/v1/admin/overview', {}, token),

  createInvite: (baseUrl: string, token: string, memo: string, maxUses = 1) =>
    requestJson<{ code: string }>(
      baseUrl,
      '/api/v1/admin/invites',
      { method: 'POST', body: JSON.stringify({ memo, max_uses: maxUses }) },
      token
    ),

  toggleDevice: (baseUrl: string, token: string, deviceId: number) =>
    requestJson<{ id: number; enabled: boolean }>(
      baseUrl,
      `/api/v1/admin/devices/${deviceId}/toggle`,
      { method: 'POST' },
      token
    ),

  deleteDevice: (baseUrl: string, token: string, deviceId: number) =>
    requestJson<{ id: number; deleted: boolean }>(
      baseUrl,
      `/api/v1/admin/devices/${deviceId}`,
      { method: 'DELETE' },
      token
    ),

  addNode: (baseUrl: string, token: string, payload: Record<string, unknown>) =>
    requestJson<{ id: string }>(
      baseUrl,
      '/api/v1/admin/nodes',
      { method: 'POST', body: JSON.stringify(payload) },
      token
    ),

  reconcilePeers: (baseUrl: string, token: string) =>
    requestJson<{ managed_count: number; removed_conf_peers: number; removed_live_peers: number }>(
      baseUrl,
      '/api/v1/admin/reconcile',
      { method: 'POST' },
      token
    ),

  restartOnboardingTunnel: (baseUrl: string, token: string) =>
    requestJson<{ active: boolean; url: string | null }>(
      baseUrl,
      '/api/v1/admin/tunnel/restart',
      { method: 'POST' },
      token,
      12000
    ),
};
