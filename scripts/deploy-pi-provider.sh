#!/usr/bin/env bash
set -euo pipefail

# 3004 VPN — Raspberry Pi / Ubuntu P2P Provider Node One-Click Installer
# Auto-detects ARM64/AMD64, installs `myst` with price=0 + private NATS/Discovery,
# applies VPN3004_PROVIDER_GUARD firewall rules, and registers vpn3004-provider.service.
#
# Usage:
#   sudo ./scripts/deploy-pi-provider.sh \
#     --api-url http://10.77.0.1:8000 \
#     --token <JWT_TOKEN> \
#     --node-id p2p-kr-pi-1 \
#     --region KR \
#     --broker nats://10.77.0.1:4222 \
#     --discovery http://10.77.0.1:8050/api/v3

if [[ "${EUID}" -ne 0 ]]; then
  echo "오류: sudo로 실행해 주세요." >&2
  exit 1
fi

API_URL="http://127.0.0.1:8100"
TOKEN=""
NODE_ID="p2p-$(hostname | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
NODE_NAME="대한민국 · P2P 노드"
REGION="KR"
BROKER_URL="nats://127.0.0.1:4222"
DISCOVERY_URL="http://127.0.0.1:8050/api/v3"
PROVIDER_IFACE="myst0"
MYST_VERSION="${MYST_VERSION:-1.43.0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --api-url)    API_URL="$2"; shift 2 ;;
    --token)      TOKEN="$2"; shift 2 ;;
    --node-id)    NODE_ID="$2"; shift 2 ;;
    --name)       NODE_NAME="$2"; shift 2 ;;
    --region)     REGION="$2"; shift 2 ;;
    --broker)     BROKER_URL="$2"; shift 2 ;;
    --discovery)  DISCOVERY_URL="$2"; shift 2 ;;
    --iface)      PROVIDER_IFACE="$2"; shift 2 ;;
    *) echo "알 수 없는 옵션: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "${TOKEN}" ]]; then
  echo "오류: --token <JWT_TOKEN> 인자가 필요합니다." >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="/opt/3004-dvpn-provider"
ENV_DIR="/etc/3004-dvpn"
mkdir -p "${INSTALL_DIR}" "${ENV_DIR}"
chmod 700 "${ENV_DIR}"

echo "[1/4] CPU 아키텍처 감지 및 myst 바이너리 설치 확인..."
RAW_ARCH="$(uname -m)"
case "${RAW_ARCH}" in
  aarch64|arm64)       MYST_ARCH="arm64" ;;
  armv7l|armv7*|armhf) MYST_ARCH="armhf" ;;
  x86_64|amd64)        MYST_ARCH="amd64" ;;
  *) echo "지원하지 않는 아키텍처입니다: ${RAW_ARCH}" >&2; exit 1 ;;
esac

if ! command -v myst >/dev/null 2>&1; then
  TMP_DIR="$(mktemp -d)"
  TMP_DEB="${TMP_DIR}/myst_${MYST_ARCH}.deb"
  DEB_URL="https://github.com/mysteriumnetwork/node/releases/download/${MYST_VERSION}/myst_linux_${MYST_ARCH}.deb"
  echo "  -> 다운로드: ${DEB_URL}"
  curl -fsSL "${DEB_URL}" -o "${TMP_DEB}"
  dpkg-deb -x "${TMP_DEB}" "${TMP_DIR}/extracted"
  MYST_BIN_FOUND="$(find "${TMP_DIR}/extracted" -type f -name myst | head -n 1)"
  if [[ -z "${MYST_BIN_FOUND}" ]]; then
    echo "오류: 다운로드한 패키지에서 myst 바이너리를 찾지 못했습니다." >&2
    rm -rf "${TMP_DIR}"
    exit 1
  fi
  install -m 0755 "${MYST_BIN_FOUND}" /usr/local/bin/myst
  rm -rf "${TMP_DIR}"
fi

echo "[2/4] 3004-VPN Python 라이브러리 및 환경 설정 배포..."
rm -rf "${INSTALL_DIR}/src"
cp -r "${REPO_DIR}/src" "${INSTALL_DIR}/src"

cat >"${ENV_DIR}/provider.env" <<EOF
VPN3004_API_URL=${API_URL}
VPN3004_TOKEN=${TOKEN}
VPN3004_NODE_ID=${NODE_ID}
VPN3004_NODE_NAME=${NODE_NAME}
VPN3004_REGION=${REGION}
VPN3004_NATS_BROKER_URL=${BROKER_URL}
VPN3004_DISCOVERY_URL=${DISCOVERY_URL}
VPN3004_PROVIDER_IFACE=${PROVIDER_IFACE}
VPN3004_MYST_BIN=$(command -v myst)
EOF
chmod 600 "${ENV_DIR}/provider.env"

echo "[3/4] Provider 런너 스크립트 생성 (${INSTALL_DIR}/run_provider.py)..."
cat >"${INSTALL_DIR}/run_provider.py" <<'PYEOF'
import os, signal, sys, time
sys.path.insert(0, "/opt/3004-dvpn-provider/src")
from vpn3004 import MystConfig, MystSidecarClient, ProviderFirewallGuard, ProviderWorker, ProviderWorkerConfig

iface = os.environ.get("VPN3004_PROVIDER_IFACE", "myst0")
guard = ProviderFirewallGuard(os_name="linux", interface=iface)
myst = MystSidecarClient(
    config=MystConfig(
        myst_bin=os.environ["VPN3004_MYST_BIN"],
        broker_address=os.environ["VPN3004_NATS_BROKER_URL"],
        discovery_address=os.environ["VPN3004_DISCOVERY_URL"],
        price_per_gib=0.0,
        price_per_hour=0.0,
    ),
    firewall_guard=guard,
    provider_interface=iface,
)
myst.start_daemon(wait_ready_sec=45.0)
identity = os.environ.get("VPN3004_MYST_IDENTITY") or ""
if not identity:
    try:
        identity = myst.ensure_identity()
    except Exception as exc:
        print(f"[warn] myst.ensure_identity failed ({exc}), falling back to NODE_ID", flush=True)
        identity = os.environ["VPN3004_NODE_ID"]

svc_id = ""
try:
    svc = myst.start_wireguard_service(provider_id=identity)
    svc_id = str(svc.get("id", ""))
except Exception as exc:
    print(f"[warn] start_wireguard_service failed ({exc}); keeping firewall guard + worker active", flush=True)
    guard.enable()

worker = ProviderWorker(
    config=ProviderWorkerConfig(
        api_url=os.environ["VPN3004_API_URL"],
        token=os.environ["VPN3004_TOKEN"],
        node_id=os.environ["VPN3004_NODE_ID"],
        node_name=os.environ["VPN3004_NODE_NAME"],
        region=os.environ["VPN3004_REGION"],
        myst_identity=identity,
    ),
    myst_client=myst,
    firewall_guard=guard,
)
worker.start()

def _shutdown(*_args):
    worker.stop()
    if svc_id:
        try:
            myst.stop_wireguard_service(svc_id)
        except Exception:
            pass
    myst.stop_daemon()
    sys.exit(0)

signal.signal(signal.SIGTERM, _shutdown)
signal.signal(signal.SIGINT, _shutdown)
while True:
    time.sleep(1)
PYEOF

echo "[4/4] systemd 서비스 등록 및 기동 (3004-dvpn-provider.service)..."
cat >/etc/systemd/system/3004-dvpn-provider.service <<EOF
[Unit]
Description=3004 dVPN P2P Provider Worker & Myst Sidecar (${NODE_ID})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Environment="HOME=/root"
EnvironmentFile=${ENV_DIR}/provider.env
ExecStart=/usr/bin/python3 ${INSTALL_DIR}/run_provider.py
ExecStopPost=-/bin/sh -c 'iptables -D FORWARD -i ${PROVIDER_IFACE} -j VPN3004_PROVIDER_GUARD 2>/dev/null || true; iptables -F VPN3004_PROVIDER_GUARD 2>/dev/null || true; iptables -X VPN3004_PROVIDER_GUARD 2>/dev/null || true'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now 3004-dvpn-provider.service
systemctl restart 3004-dvpn-provider.service

echo ""
echo "=========================================================="
echo " 3004-dVPN P2P Provider 노드 배포 완료! (${MYST_ARCH})"
echo " - Node ID:   ${NODE_ID} (${REGION})"
echo " - Interface: ${PROVIDER_IFACE} (기존 wg0 무영향)"
echo " - API URL:   ${API_URL}"
echo " - Broker:    ${BROKER_URL}"
echo " - Discovery: ${DISCOVERY_URL}"
echo " - Service:   systemctl status 3004-dvpn-provider.service"
echo "=========================================================="
