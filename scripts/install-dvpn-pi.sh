#!/usr/bin/env bash
set -euo pipefail

# 3004 dVPN (v2.2.0) — Ultra-Lightweight Raspberry Pi Central Server Installer
# Pure WireGuard P2P Architecture (zero Docker, zero myst, zero blockchain):
#   1. FastAPI Control, Peer Sync & Points API  (3004-dvpn-api.service,    port 8100)
#   2. Cloudflare HTTPS Tunnel (HTTP/2 mode)    (3004-dvpn-tunnel.service, optional)
#
# Usage:
#   sudo ./scripts/install-dvpn-pi.sh
#   sudo ./scripts/install-dvpn-pi.sh --admin-user admin --admin-pass MyPass1234

if [[ "${EUID}" -ne 0 ]]; then
  echo "오류: sudo로 실행해 주세요. 예: sudo ./scripts/install-dvpn-pi.sh" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API_PORT="8100"
WITH_TUNNEL="1"
ADMIN_USER=""
ADMIN_PASS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)        API_PORT="$2"; shift 2 ;;
    --with-tunnel) WITH_TUNNEL="1"; shift ;;
    --no-tunnel)   WITH_TUNNEL="0"; shift ;;
    --admin-user)  ADMIN_USER="$2"; shift 2 ;;
    --admin-pass)  ADMIN_PASS="$2"; shift 2 ;;
    *) echo "알 수 없는 옵션: $1" >&2; exit 1 ;;
  esac
done

echo "=========================================================="
echo " 3004 dVPN v2.2.0 — 라즈베리파이 중앙 서버 초경량 설치 시작"
echo "=========================================================="

RAW_ARCH="$(uname -m)"
echo "[1/4] 시스템 감지: CPU=${RAW_ARCH} (Pure WireGuard P2P Central Server)"

# Auto-add 1 GB swap on low-RAM Raspberry Pi (1 GB RAM) so pip never OOMs
MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
SWAP_MB="$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo)"
if [[ "${MEM_MB}" -lt 1500 && "${SWAP_MB}" -lt 512 && ! -f /swapfile-dvpn ]]; then
  echo "  -> 저용량 RAM(${MEM_MB}MB) 감지: 1GB 스왑(/swapfile-dvpn)을 생성합니다..."
  fallocate -l 1G /swapfile-dvpn 2>/dev/null || dd if=/dev/zero of=/swapfile-dvpn bs=1M count=1024 status=none
  chmod 600 /swapfile-dvpn
  mkswap /swapfile-dvpn >/dev/null
  swapon /swapfile-dvpn || true
  grep -q '/swapfile-dvpn' /etc/fstab || echo '/swapfile-dvpn none swap sw 0 0' >> /etc/fstab
fi

# Cleanly stop any legacy v2.1.0 myst/NATS/Discovery sidecar services if present
for legacy_svc in 3004-dvpn-nats 3004-dvpn-discovery 3004-dvpn-provider 3004-dvpn-discovery-tunnel 3004-dvpn-nats-tunnel; do
  if systemctl list-unit-files "${legacy_svc}.service" >/dev/null 2>&1; then
    systemctl disable --now "${legacy_svc}.service" >/dev/null 2>&1 || true
  fi
done

echo "[2/4] 필수 패키지 확인 및 백엔드 API + 외부 HTTPS 터널 배포 (:${API_PORT})..."
apt-get update -qq
apt-get install -y -qq python3-venv python3-pip curl ca-certificates wireguard-tools

TUNNEL_FLAG="--with-tunnel"
if [[ "${WITH_TUNNEL}" != "1" ]]; then
  TUNNEL_FLAG="--no-tunnel"
fi
"${REPO_DIR}/scripts/deploy-dvpn-backend.sh" --port "${API_PORT}" "${TUNNEL_FLAG}"

echo "[3/4] API 헬스체크 대기 및 관리자 계정 확인..."
HEALTH_JSON=""
for _ in $(seq 1 25); do
  if HEALTH_JSON="$(curl -fsS "http://127.0.0.1:${API_PORT}/api/v1/health" 2>/dev/null)"; then
    break
  fi
  sleep 1
done

if [[ -z "${HEALTH_JSON}" ]]; then
  echo "오류: 3004-dvpn-api.service가 응답하지 않습니다. journalctl -u 3004-dvpn-api 로그를 확인해 주세요." >&2
  exit 1
fi

NEEDS_BOOTSTRAP="$(printf '%s' "${HEALTH_JSON}" | python3 -c "import sys,json; print('1' if json.load(sys.stdin).get('bootstrap_required') else '0')" 2>/dev/null || echo '0')"

if [[ "${NEEDS_BOOTSTRAP}" == "1" ]]; then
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

  BOOT_PAYLOAD="$(python3 -c "import json,sys; print(json.dumps({'username': sys.argv[1], 'password': sys.argv[2]}))" "${ADMIN_USER}" "${ADMIN_PASS}")"
  BOOTSTRAP_JSON="$(curl -s -X POST "http://127.0.0.1:${API_PORT}/api/v1/auth/bootstrap" \
    -H "Content-Type: application/json" \
    -d "${BOOT_PAYLOAD}")"
  TOKEN="$(printf '%s' "${BOOTSTRAP_JSON}" | python3 -c "import sys,json; print(json.load(sys.stdin).get('access_token',''))" 2>/dev/null || true)"
  if [[ -z "${TOKEN}" ]]; then
    echo "오류: 초기 관리자 생성에 실패했습니다: ${BOOTSTRAP_JSON}" >&2
    exit 1
  fi
else
  echo "  -> 기존 관리자 계정이 이미 설정되어 있습니다 (DB 유지)."
fi

echo "[4/4] 외부 터널 주소 확인 중..."
sleep 4
LAN_IP="$(hostname -I | awk '{print $1}')"
TUNNEL_URL=""
if [[ "${WITH_TUNNEL}" == "1" ]]; then
  TUNNEL_URL="$(journalctl -u 3004-dvpn-tunnel.service -n 50 --no-pager | grep -oE 'https://[a-zA-Z0-9.-]+\.(trycloudflare\.com|lhr\.life)' | tail -n 1 || true)"
fi

echo ""
echo "=========================================================="
echo " 3004 dVPN v2.2.0 라즈베리파이 중앙 서버 배포 완료!"
echo "=========================================================="
echo " [서비스 상태]"
printf "  - %-24s : %s\n" "3004-dvpn-api" "$(systemctl is-active 3004-dvpn-api || true)"
if [[ "${WITH_TUNNEL}" == "1" ]]; then
  printf "  - %-24s : %s\n" "3004-dvpn-tunnel" "$(systemctl is-active 3004-dvpn-tunnel || true)"
fi
echo ""
echo " [접속 주소]"
echo "  - LAN 컨트롤 API  : http://${LAN_IP}:${API_PORT}"
if [[ -n "${TUNNEL_URL}" ]]; then
  echo "  - 외부 HTTPS 주소 : ${TUNNEL_URL}"
fi
echo "  - 구조            : 순수 WireGuard P2P (NATS/Discovery/myst 불필요)"
echo "=========================================================="
