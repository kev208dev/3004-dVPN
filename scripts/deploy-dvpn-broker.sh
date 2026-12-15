#!/usr/bin/env bash
set -euo pipefail

# 3004 VPN — Private Mysterium NATS Broker & Discovery Server Installer
# Usage: sudo ./scripts/deploy-dvpn-broker.sh

if [[ "${EUID}" -ne 0 ]]; then
  echo "오류: sudo로 실행해 주세요. 예: sudo ./scripts/deploy-dvpn-broker.sh" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${REPO_DIR}/scripts/docker-compose.dvpn.yml"

echo "[1/3] Docker 및 Docker Compose 확인 중..."
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq docker.io docker-compose-plugin curl
  systemctl enable --now docker
fi

echo "[2/3] UFW 방화벽 규칙 적용 (NATS 4222/tcp, Discovery 8050/tcp)..."
if command -v ufw >/dev/null 2>&1; then
  ufw allow from 192.168.45.0/24 to any port 4222 proto tcp >/dev/null || true
  ufw allow from 10.77.0.0/24 to any port 4222 proto tcp >/dev/null || true
  ufw allow from 192.168.45.0/24 to any port 8050 proto tcp >/dev/null || true
  ufw allow from 10.77.0.0/24 to any port 8050 proto tcp >/dev/null || true
fi

echo "[3/3] 프라이빗 NATS 브로커 & Discovery 컨테이너 기동 중..."
if docker compose version >/dev/null 2>&1; then
  docker compose -f "${COMPOSE_FILE}" up -d
else
  docker-compose -f "${COMPOSE_FILE}" up -d
fi

sleep 2
echo ""
echo "=========================================================="
echo " 3004 VPN 프라이빗 dVPN 브로커/디스커버리 배포 완료!"
echo " - NATS Broker:     nats://10.77.0.1:4222"
echo " - Discovery API:   http://10.77.0.1:8050/api/v3"
echo "=========================================================="
