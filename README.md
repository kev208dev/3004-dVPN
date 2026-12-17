<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.png" />
    <img alt="3004 VPN" src="docs/assets/logo-dark.png" width="450" />
  </picture>
</p>

<p align="center">
  <a href="https://kev208dev.github.io/3004-VPN/">
    <img alt="Official Website" src="https://img.shields.io/badge/website-3004%20VPN-14532d?style=for-the-badge&logo=googlechrome&logoColor=4ade80" />
  </a>&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-dVPN/releases/latest">
    <img alt="Release" src="https://img.shields.io/badge/release-v2.1.0-27272a?style=for-the-badge&logo=github&logoColor=f4f4f5" />
  </a>&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-dVPN/actions">
    <img alt="Build" src="https://img.shields.io/badge/build-passing-18181b?style=for-the-badge&logo=githubactions&logoColor=4ade80" />
  </a>
</p>

<p align="center">
  <b>3004 VPN은 글로벌 클라우드 게이트웨이와 Mysterium(<code>myst</code>) 기반 탈중앙화 P2P 노드(dVPN)를 하나로 결합한 하이브리드 WireGuard 플랫폼입니다.<br/>암호화폐 결제 없이 자체 기여도 포인트 정산으로 Windows, macOS, Linux, Raspberry Pi, Android, iOS 어디서나 원클릭으로 암호화 터널을 구동합니다.</b>
</p>

&nbsp;

<p align="center">
  <img src="docs/assets/home.png" width="760" alt="3004 VPN Main Screen" />
</p>

<p align="center">
  <img src="docs/assets/devices.png" width="250" alt="My Devices" />
  <img src="docs/assets/servers.png" width="250" alt="Global Gateways & P2P Nodes" />
  <img src="docs/assets/admin.png" width="250" alt="Admin Console" />
</p>

---

&nbsp;

## 라즈베리파이 3 / 4 원클릭 서비스 설치 (Turnkey)

Docker 없이 경량 네이티브 서비스(NATS + Discovery `price=0` + FastAPI `:8100` + HTTPS 터널 + `myst` Provider & 방화벽 가드)를 **명령어 한 줄**로 모두 설치·기동합니다 (32-bit `armv7l` / 64-bit `arm64` 자동 감지, 1GB RAM 자동 스왑 생성).

```bash
git clone https://github.com/kev208dev/3004-dVPN.git && cd 3004-dVPN && sudo ./scripts/install-dvpn-pi.sh
```

---

## 다운로드 (Installation)

최신 릴리스 설치 파일은 아래에서 바로 내려받을 수 있습니다.

<p align="center">
  <a href="https://github.com/kev208dev/3004-VPN/releases/latest/download/3004-VPN-Setup-Windows.exe">
    <img alt="Windows Installer" src="https://img.shields.io/badge/Windows%20Installer%20(.exe)-1f2937?style=for-the-badge&logo=windows11&logoColor=ffffff" />
  </a>&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-VPN/releases/latest/download/3004-VPN-macOS.dmg">
    <img alt="macOS App" src="https://img.shields.io/badge/macOS%20App%20(.dmg)-18181b?style=for-the-badge&logo=apple&logoColor=ffffff" />
  </a>&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-VPN/releases/latest/download/3004-VPN-Android.apk">
    <img alt="Android APK" src="https://img.shields.io/badge/Android%20(.apk)-14532d?style=for-the-badge&logo=android&logoColor=4ade80" />
  </a>
</p>

&nbsp;

## 작동 구조 (Hybrid dVPN Architecture)

**데이터 평면과 제어·정산 평면의 완전 분리**

- **Data Plane (`myst` Sidecar + WireGuard):** 공유기 NAT 홀 펀칭 및 P2P WireGuard 터널 생성은 백그라운드 `myst` 데몬과 로컬 REST API(`Tequilapi`, `127.0.0.1:4050`)가 전담합니다. 서비스 가격은 `0`으로 고정하고 자체 프라이빗 NATS 브로커(`:4222`) 및 Discovery 서버(`:8050`)에 격리 구성해 블록체인 결제를 완전히 배제했습니다.
- **Control & Billing Plane (`FastAPI + SQLite`):** 중앙 서버는 실제 트래픽을 중계하지 않고 사용자 인증, 1회용 초대코드, 기기 관리, 노드 품질 검증, 사용량 기반 포인트 정산 원장(`PointLedger`)만 담당합니다.

**암호화폐 없는 기여도 포인트 정산 및 어뷰징 방지**

초대코드로 가입하면 기본 **`1,000 P`**가 지급됩니다. Provider 워커가 10초마다 세션별 송수신 바이트 증가분(Delta)을 계산해 `POST /api/v1/billing/settle`로 보고하면 DB 트랜잭션(`BEGIN IMMEDIATE`)으로 소비자 포인트를 차감하고 제공자에게 적립합니다.
- 소비자 잔액 부족 시 서버가 `{"action": "STOP"}`을 반환하며 Provider가 즉시 `DELETE /sessions/{id}`로 터널을 차단합니다.
- 동일한 `user_id`에 속한 기기 간 연결(자전거래)은 포인트 변동을 `0 P`로 처리합니다.

**제공자 보호 방화벽 가드 & 네트워크 무결성 보호**

Provider 공유 모드를 켜면 OS별 방화벽 가드(Linux `iptables` `VPN3004_PROVIDER_GUARD` 체인, macOS `vpn3004-helper`/`pfctl` 앵커, Windows `netsh`)가 자동 적용되어 스팸 메일 포트(`TCP 25, 465, 587`)와 BitTorrent/DHT 트래픽(`6881-6999` 및 패킷 시그니처)을 차단하고, 공유 종료 시 깨끗하게 원복합니다.  
또한 **Cloudflare WARP, Tailscale, OpenVPN** 충돌 감지·자동 일시 해제와 연결 해제 시 Wi-Fi DNS/라우팅 복원 훅이 Cloud Gateway와 P2P 터널 모두에 동일하게 동작합니다.

&nbsp;

## 주요 기능 (Features)

- **실시간 전류 셰이더 전원 스위치** — 대기, 협상, 암호화 활성 상태를 WebGL2 전류 아크와 오로라 광원으로 표현
- **기여도 포인트 & 정산 원장** — 데스크톱 헤더·모바일 상단에서 실시간 보유 포인트(`P`)와 최근 적립·차감 내역(MB, 시각) 확인
- **Provider 공유 모드 ON/OFF (데스크톱)** — 기본값 `OFF` 수동 스위치로 내 PC를 P2P 노드로 공유하며, 활성 소비자 수·공유 트래픽(MB)·적립 포인트·방화벽 가드 상태를 실시간 표시
- **품질 자동 필터링 노드 목록** — Provider 노드가 보고하는 RTT(`≤ 200ms`), 업/다운로드 대역폭(`Mbps`), 패킷 손실률, 최근 30초 하트비트 기준으로 불안정 노드를 자동 제외하고 `P2P Node` / `Cloud Gateway` 배지로 구분 표시
- **모바일 소비자 전용 최적화 (Flutter)** — 배터리와 네트워크 안정성을 위해 모바일은 Consumer 연결 및 포인트·원장 조회 전용으로 경량화
- **최초 1회 권한 위임 & 관리 콘솔** — Windows 예약 작업(`HIGHEST`) 및 macOS 최소 권한 헬퍼(`/usr/local/libexec/vpn3004-helper`)로 암호 재입력 없는 연결 지원, `Administrator` 전용 초대코드·기기·노드 관리 콘솔 제공

&nbsp;

## 라우팅 및 동작 모드 (Modes)

| 모드 | 대상 | 설명 |
| :--- | :--- | :--- |
| **Cloud Gateway (Full / Split)** | Desktop · Mobile | 전체 트래픽 우회(`0.0.0.0/0`, `MTU 1380`·`TCPMSS` 클램핑) 또는 내부 서브넷 분할 라우팅(`10.77.0.0/24`) |
| **P2P Consumer (`myst`)** | Desktop · Mobile | 품질 필터링이 완료된 커뮤니티 `P2P Node`로 직접 연결하며 사용량(GB)만큼 포인트가 정산됩니다. |
| **P2P Provider (공유 모드)** | Desktop · Raspberry Pi | 유휴 회선을 P2P 출구 노드로 공유해 포인트를 적립합니다. SMTP·토렌트 아웃바운드 방화벽 가드가 자동 적용됩니다. |

&nbsp;

## 서버 배포 및 노드 확장 (Deployment)

**1. 중앙 컨트롤 플레인 & 프라이빗 NATS/Discovery 브로커 구동**

```bash
git clone https://github.com/kev208dev/3004-VPN.git && cd 3004-VPN
sudo ./scripts/deploy-backend.sh --with-tunnel
sudo ./scripts/deploy-dvpn-broker.sh
```

**2. 라즈베리파이 / Ubuntu P2P Provider 노드 원클릭 등록 (ARM64 · AMD64 자동 감지)**

```bash
git clone https://github.com/kev208dev/3004-VPN.git && cd 3004-VPN
sudo ./scripts/deploy-pi-provider.sh \
  --api-url "http://127.0.0.1:8000" \
  --token "<JWT_ACCESS_TOKEN>" \
  --broker "nats://127.0.0.1:4222" \
  --discovery "http://127.0.0.1:8050/api/v3" \
  --node-id "pi-home-01" \
  --name "라즈베리파이 홈 P2P"
```

**3. 글로벌 클라우드 원격 게이트웨이 추가 (Ubuntu 22.04 / 24.04)**

```bash
git clone https://github.com/kev208dev/3004-VPN.git && cd 3004-VPN
sudo ./scripts/deploy-oracle-node.sh --node-id us-west-1 --region US --name "미국 · 서부" --subnet 10.79.0.0/24
```

---

<p align="center">
  <sub>3004 VPN · Powered by WireGuard, Mysterium (myst), NATS, FastAPI, Electron, WebGL2 &amp; Flutter</sub>
</p>
