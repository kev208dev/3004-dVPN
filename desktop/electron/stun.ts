import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;

export interface StunServerTarget {
  host: string;
  ip: string;
  port: number;
}

export interface StunMappedEndpoint {
  ip: string;
  port: number;
  serverIp: string;
}

export const DEFAULT_STUN_SERVERS: ReadonlyArray<{ host: string; port: number }> = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun1.l.google.com', port: 19302 },
  { host: 'stun.cloudflare.com', port: 3478 },
];

export async function resolveStunServers(
  servers: ReadonlyArray<{ host: string; port: number }> = DEFAULT_STUN_SERVERS
): Promise<StunServerTarget[]> {
  const results = await Promise.all(
    servers.map(async (srv) => {
      try {
        const rec = await dns.promises.lookup(srv.host, { family: 4 });
        if (rec?.address && /^\d+\.\d+\.\d+\.\d+$/.test(rec.address)) {
          return { host: srv.host, ip: rec.address, port: srv.port };
        }
      } catch {
        // ignore unreachable DNS entries
      }
      return null;
    })
  );

  const seen = new Set<string>();
  const resolved: StunServerTarget[] = [];
  for (const item of results) {
    if (!item) continue;
    const key = `${item.ip}:${item.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(item);
  }
  return resolved;
}

function buildStunBindingRequest(txId: Buffer): Buffer {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  buf.writeUInt16BE(0, 2);
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(buf, 8, 0, 12);
  return buf;
}

export function parseStunBindingResponse(
  msg: Buffer,
  expectedTxId: Buffer
): { ip: string; port: number } | null {
  if (msg.length < 20) return null;
  if (msg.readUInt16BE(0) !== STUN_BINDING_SUCCESS) return null;
  if (msg.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (!msg.subarray(8, 20).equals(expectedTxId)) return null;

  const msgLen = msg.readUInt16BE(2);
  const end = Math.min(msg.length, 20 + msgLen);
  let offset = 20;
  let fallbackMapped: { ip: string; port: number } | null = null;

  while (offset + 4 <= end) {
    const attrType = msg.readUInt16BE(offset);
    const attrLen = msg.readUInt16BE(offset + 2);
    const valStart = offset + 4;
    if (valStart + attrLen > end) break;

    if (attrType === STUN_ATTR_XOR_MAPPED_ADDRESS && attrLen >= 8) {
      const family = msg[valStart + 1];
      if (family === 0x01) {
        const port = msg.readUInt16BE(valStart + 2) ^ (STUN_MAGIC_COOKIE >>> 16);
        const rawIp = msg.readUInt32BE(valStart + 4) ^ STUN_MAGIC_COOKIE;
        const ip = [
          (rawIp >>> 24) & 0xff,
          (rawIp >>> 16) & 0xff,
          (rawIp >>> 8) & 0xff,
          rawIp & 0xff,
        ].join('.');
        if (port > 0 && port <= 65535) {
          return { ip, port };
        }
      }
    } else if (attrType === STUN_ATTR_MAPPED_ADDRESS && attrLen >= 8) {
      const family = msg[valStart + 1];
      if (family === 0x01) {
        const port = msg.readUInt16BE(valStart + 2);
        const ip = `${msg[valStart + 4]}.${msg[valStart + 5]}.${msg[valStart + 6]}.${msg[valStart + 7]}`;
        if (port > 0 && port <= 65535) {
          fallbackMapped = { ip, port };
        }
      }
    }

    offset = valStart + ((attrLen + 3) & ~3);
  }

  return fallbackMapped;
}

/**
 * Discovers the external NAT-mapped IPv4:port of an already-bound UDP socket
 * using RFC 5389 STUN Binding Requests.
 */
export async function discoverStunEndpoint(
  sock: dgram.Socket,
  targets?: StunServerTarget[],
  timeoutMs = 1800
): Promise<StunMappedEndpoint | null> {
  const resolved = targets && targets.length > 0 ? targets : await resolveStunServers();
  if (resolved.length === 0) return null;

  const txId = crypto.randomBytes(12);
  const packet = buildStunBindingRequest(txId);

  return new Promise<StunMappedEndpoint | null>((resolve) => {
    let settled = false;
    let resendTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (resendTimer) {
        clearTimeout(resendTimer);
        resendTimer = null;
      }
      sock.removeListener('message', onMessage);
    };

    const finish = (res: StunMappedEndpoint | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(res);
    };

    const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      const parsed = parseStunBindingResponse(msg, txId);
      if (parsed) {
        finish({ ip: parsed.ip, port: parsed.port, serverIp: rinfo.address });
      }
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on('message', onMessage);

    const sendAll = () => {
      if (settled) return;
      for (const srv of resolved) {
        try {
          sock.send(packet, srv.port, srv.ip);
        } catch {
          // ignore send errors on individual targets
        }
      }
    };

    sendAll();
    resendTimer = setTimeout(sendAll, Math.min(450, Math.floor(timeoutMs / 3)));
  });
}
