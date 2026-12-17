#!/usr/bin/env bash
set -euo pipefail

# 3004 dVPN — Turnkey All-in-One Installer for Raspberry Pi 3 / 4 / Ubuntu
# Installs & starts the full Hybrid dVPN stack with zero Docker overhead:
#   1. Native NATS Broker            (3004-dvpn-nats.service,       port 4222)
#   2. Private Discovery (price=0)   (3004-dvpn-discovery.service,  port 8050)
#   3. FastAPI Control & Points API  (3004-dvpn-api.service,        port 8100)
#   4. External HTTPS Tunnel         (3004-dvpn-tunnel.service,     optional)
#   5. Mysterium P2P Provider Worker (3004-dvpn-provider.service,   myst0 + Firewall Guard)
#
# Usage:
#   sudo ./scripts/install-dvpn-pi.sh
#   sudo ./scripts/install-dvpn-pi.sh --admin-user admin --admin-pass MyPass1234 --node-name "우리집 Pi4 dVPN"

if [[ "${EUID}" -ne 0 ]]; then
  echo "오류: sudo로 실행해 주세요. 예: sudo ./scripts/install-dvpn-pi.sh" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_PORT="8100"
NATS_PORT="4222"
DISCOVERY_PORT="8050"
WITH_TUNNEL="1"
ADMIN_USER=""
ADMIN_PASS=""
NODE_ID="p2p-$(hostname | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
NODE_NAME="대한민국 · 라즈베리파이 dVPN"
REGION="KR"
PROVIDER_IFACE="myst0"
NATS_VERSION="${NATS_VERSION:-v2.15.4}"
MYST_VERSION="${MYST_VERSION:-1.43.0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)           API_PORT="$2"; shift 2 ;;
    --with-tunnel)    WITH_TUNNEL="1"; shift ;;
    --no-tunnel)      WITH_TUNNEL="0"; shift ;;
    --admin-user)     ADMIN_USER="$2"; shift 2 ;;
    --admin-pass)     ADMIN_PASS="$2"; shift 2 ;;
    --node-id)        NODE_ID="$2"; shift 2 ;;
    --node-name)      NODE_NAME="$2"; shift 2 ;;
    --region)         REGION="$2"; shift 2 ;;
    --iface)          PROVIDER_IFACE="$2"; shift 2 ;;
    *) echo "알 수 없는 옵션: $1" >&2; exit 1 ;;
  esac
done

echo "=========================================================="
echo " 3004 dVPN — 라즈베리파이 3/4 원클릭 서비스 설치 시작"
echo "=========================================================="

# 1. Detect CPU architecture (Pi 3/4 64-bit, Pi 3/4 32-bit, x86_64)
RAW_ARCH="$(uname -m)"
case "${RAW_ARCH}" in
  aarch64|arm64)
    NATS_ARCH="arm64"
    MYST_DEB_ARCH="arm64"
    CF_ARCH="arm64"
    ;;
  armv7l|armv7*|armhf)
    NATS_ARCH="arm7"
    MYST_DEB_ARCH="armhf"
    CF_ARCH="armhf"
    ;;
  x86_64|amd64)
    NATS_ARCH="amd64"
    MYST_DEB_ARCH="amd64"
    CF_ARCH="amd64"
    ;;
  *)
    echo "오류: 지원하지 않는 CPU 아키텍처입니다: ${RAW_ARCH}" >&2
    exit 1
    ;;
esac
echo "[1/7] 시스템 감지: CPU=${RAW_ARCH} (NATS=${NATS_ARCH}, myst=${MYST_DEB_ARCH})"

# Auto-add 1 GB swap on low-RAM Raspberry Pi 3 (1 GB RAM) so pip/myst never OOM
MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
SWAP_MB="$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo)"
if [[ "${MEM_MB}" -lt 1500 && "${SWAP_MB}" -lt 512 && ! -f /swapfile-dvpn ]]; then
  echo "  -> 저용량 RAM(${MEM_MB}MB) 감지: 안정적인 설치를 위해 1GB 스왑(/swapfile-dvpn)을 생성합니다..."
  fallocate -l 1G /swapfile-dvpn 2>/dev/null || dd if=/dev/zero of=/swapfile-dvpn bs=1M count=1024 status=none
  chmod 600 /swapfile-dvpn
  mkswap /swapfile-dvpn >/dev/null
  swapon /swapfile-dvpn || true
  grep -q '/swapfile-dvpn' /etc/fstab || echo '/swapfile-dvpn none swap sw 0 0' >> /etc/fstab
fi

echo "[2/7] 필수 시스템 패키지 및 커널 포워딩 설정..."
apt-get update -qq
apt-get install -y -qq python3-venv python3-pip curl ca-certificates iptables wireguard-tools
sysctl -w net.ipv4.ip_forward=1 >/dev/null || true
grep -q '^net.ipv4.ip_forward=1' /etc/sysctl.conf 2>/dev/null || echo 'net.ipv4.ip_forward=1' >> /etc/sysctl.conf

echo "[3/7] 초경량 네이티브 NATS 브로커 설치 (3004-dvpn-nats.service, :${NATS_PORT})..."
if ! command -v nats-server >/dev/null 2>&1; then
  TMP_NATS="$(mktemp -d)"
  NATS_URL="https://github.com/nats-io/nats-server/releases/download/${NATS_VERSION}/nats-server-${NATS_VERSION}-linux-${NATS_ARCH}.tar.gz"
  echo "  -> 다운로드: ${NATS_URL}"
  curl -fsSL "${NATS_URL}" -o "${TMP_NATS}/nats.tar.gz"
  tar -xzf "${TMP_NATS}/nats.tar.gz" -C "${TMP_NATS}"
  NATS_BIN="$(find "${TMP_NATS}" -type f -name nats-server | head -n 1)"
  install -m 0755 "${NATS_BIN}" /usr/local/bin/nats-server
  rm -rf "${TMP_NATS}"
fi

cat >/etc/systemd/system/3004-dvpn-nats.service <<EOF
[Unit]
Description=3004 dVPN Private NATS Broker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/nats-server -p ${NATS_PORT} -m 127.0.0.1:8222 --name 3004-dvpn-broker
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

echo "[4/7] 프라이빗 Discovery 서버 배포 (3004-dvpn-discovery.service, :${DISCOVERY_PORT}, price=0)..."
mkdir -p /opt/3004-dvpn/backend/app
cp "${REPO_DIR}/backend/app/discovery_server.py" /opt/3004-dvpn/backend/app/discovery_server.py

cat >/etc/systemd/system/3004-dvpn-discovery.service <<EOF
[Unit]
Description=3004 dVPN Private Discovery Server (Zero-Price Mysterium v3/v4)
After=network-online.target 3004-dvpn-nats.service
Wants=network-online.target

[Service]
Type=simple
Environment=DVPN_DISCOVERY_HOST=0.0.0.0
Environment=DVPN_DISCOVERY_PORT=${DISCOVERY_PORT}
Environment=DVPN_DISCOVERY_TTL=180
ExecStart=/usr/bin/python3 /opt/3004-dvpn/backend/app/discovery_server.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

if command -v ufw >/dev/null 2>&1; then
  ufw allow "${NATS_PORT}/tcp" >/dev/null || true
  ufw allow "${DISCOVERY_PORT}/tcp" >/dev/null || true
  ufw allow "${API_PORT}/tcp" >/dev/null || true
fi

systemctl daemon-reload
systemctl enable --now 3004-dvpn-nats.service 3004-dvpn-discovery.service

echo "[5/7] 3004-dVPN 백엔드 API 및 외부 터널 배포 (:${API_PORT})..."
TUNNEL_FLAG="--with-tunnel"
if [[ "${WITH_TUNNEL}" != "1" ]]; then
  TUNNEL_FLAG="--no-tunnel"
fi
"${REPO_DIR}/scripts/deploy-dvpn-backend.sh" --port "${API_PORT}" "${TUNNEL_FLAG}"

# Wait for API health
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${API_PORT}/api/v1/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "[6/7] 관리자 계정 초기화 및 Provider(myst) 노드 등록..."
if [[ -z "${ADMIN_USER}" ]]; then
  read -r -p "3004-dVPN 관리자 아이디 (기본값: admin): " ADMIN_USER
  ADMIN_USER="${ADMIN_USER:-admin}"
fi
if [[ -z "${ADMIN_PASS}" ]]; then
  while true; do
    read -r -s -p "3004-dVPN 관리자 비밀번호 (10자 이상, 영문+숫자 포함): " ADMIN_PASS
    echo ""
    if [[ ${#ADMIN_PASS} -ge 10 && "${ADMIN_PASS}" =~ [A-Za-z] && "${ADMIN_PASS}" =~ [0-9] ]]; then
      break
    fi
    echo "  -> 비밀번호는 10자 이상이며 영문과 숫자를 모두 포함해야 합니다."
  done
fi

BOOTSTRAP_JSON="$(curl -s -X POST "http://127.0.0.1:${API_PORT}/api/v1/auth/bootstrap" \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"${ADMIN_USER}\",\"password\":\"${ADMIN_PASS}\"}")"
TOKEN="$(printf '%s' "${BOOTSTRAP_JSON}" | python3 -c "import sys,json; print(json.load(sys.stdin).get('access_token',''))" 2>/dev/null || true)"

if [[ -z "${TOKEN}" ]]; then
  LOGIN_JSON="$(curl -s -X POST "http://127.0.0.1:${API_PORT}/api/v1/auth/login" \
    -H "Content-Type: application/json" \
    -d "{\"username\":\"${ADMIN_USER}\",\"password\":\"${ADMIN_PASS}\"}")"
  TOKEN="$(printf '%s' "${LOGIN_JSON}" | python3 -c "import sys,json; print(json.load(sys.stdin).get('access_token',''))" 2>/dev/null || true)"
fi

if [[ -z "${TOKEN}" ]]; then
  echo "오류: 관리자 로그인/초기화 토큰 발급에 실패했습니다. 아이디·비밀번호를 확인해 주세요." >&2
  exit 1
fi

"${REPO_DIR}/scripts/deploy-pi-provider.sh" \
  --api-url "http://127.0.0.1:${API_PORT}" \
  --token "${TOKEN}" \
  --broker "nats://127.0.0.1:${NATS_PORT}" \
  --discovery "http://127.0.0.1:${DISCOVERY_PORT}/api/v3" \
  --iface "${PROVIDER_IFACE}" \
  --node-id "${NODE_ID}" \
  --name "${NODE_NAME}" \
  --region "${REGION}"

echo "[7/7] 전체 서비스 헬스체크 대기 중 (8초)..."
sleep 8

LAN_IP="$(hostname -I | awk '{print $1}')"
TUNNEL_URL=""
if [[ "${WITH_TUNNEL}" == "1" ]]; then
  TUNNEL_URL="$(journalctl -u 3004-dvpn-tunnel.service -n 40 --no-pager | grep -oE 'https://[a-zA-Z0-9.-]+\.(trycloudflare\.com|lhr\.life)' | tail -n 1 || true)"
fi

echo ""
echo "=========================================================="
echo " 3004 dVPN 라즈베리파이 서비스 설치 완료! (v2.1.0)"
echo "=========================================================="
echo " [서비스 상태]"
for svc in 3004-dvpn-nats 3004-dvpn-discovery 3004-dvpn-api 3004-dvpn-provider; do
  printf "  - %-24s : %s\n" "${svc}" "$(systemctl is-active "${svc}" || true)"
done
if [[ "${WITH_TUNNEL}" == "1" ]]; then
  printf "  - %-24s : %s\n" "3004-dvpn-tunnel" "$(systemctl is-active 3004-dvpn-tunnel || true)"
fi
echo ""
echo " [접속 주소]"
echo "  - LAN 컨트롤 API  : http://${LAN_IP}:${API_PORT}"
if [[ -n "${TUNNEL_URL}" ]]; then
  echo "  - 외부 HTTPS 주소 : ${TUNNEL_URL}"
fi
echo "  - NATS 브로커     : nats://${LAN_IP}:${NATS_PORT}"
echo "  - Discovery API   : http://${LAN_IP}:${DISCOVERY_PORT}/api/v3"
echo "  - 관리자 계정     : ${ADMIN_USER} (초기 포인트 1,000 P 지급됨)"
echo "=========================================================="
