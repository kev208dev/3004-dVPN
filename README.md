<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.png" />
    <img alt="3004 dVPN" src="docs/assets/logo-dark.png" width="450" />
  </picture>
</p>

<p align="center">
  <a href="https://kev208dev.github.io/3004-VPN/">
    <img alt="Official Website" src="https://img.shields.io/badge/website-3004%20VPN-14532d?style=for-the-badge&logo=googlechrome&logoColor=4ade80" />
  </a>&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-dVPN/releases/latest">
    <img alt="Release" src="https://img.shields.io/badge/release-v2.3.7-27272a?style=for-the-badge&logo=github&logoColor=f4f4f5" />
  </a>&nbsp;&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-dVPN/actions">
    <img alt="Build" src="https://img.shields.io/badge/build-passing-18181b?style=for-the-badge&logo=githubactions&logoColor=4ade80" />
  </a>
</p>

<p align="center">
  <b>3004 dVPN은 라즈베리파이 중앙 제어 서버와 순수 WireGuard P2P 노드를 결합한 하이브리드 분산 VPN입니다.<br/>암호화폐 없이 자체 포인트 정산으로 Windows, macOS, Linux, Android, iOS에서 서로의 인터넷 회선을 공유할 수 있습니다.</b>
</p>

&nbsp;

<p align="center">
  <img src="docs/assets/home.png" width="760" alt="3004 dVPN Main Screen" />
</p>

<p align="center">
  <img src="docs/assets/devices.png" width="250" alt="My Devices" />
  <img src="docs/assets/servers.png" width="250" alt="P2P Nodes" />
  <img src="docs/assets/admin.png" width="250" alt="Admin Console" />
</p>

---

## 다운로드

<p align="center">
  <a href="https://github.com/kev208dev/3004-dVPN/releases/latest/download/3004-VPN-Setup-Windows.exe">
    <img alt="Windows Installer" src="https://img.shields.io/badge/Windows%20Installer%20(.exe)-1f2937?style=for-the-badge&logo=windows11&logoColor=ffffff" />
  </a>&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-dVPN/releases/latest/download/3004-VPN-macOS.dmg">
    <img alt="macOS App" src="https://img.shields.io/badge/macOS%20App%20(.dmg)-18181b?style=for-the-badge&logo=apple&logoColor=ffffff" />
  </a>&nbsp;&nbsp;
  <a href="https://github.com/kev208dev/3004-dVPN/releases/latest/download/3004-VPN-Android.apk">
    <img alt="Android APK" src="https://img.shields.io/badge/Android%20(.apk)-14532d?style=for-the-badge&logo=android&logoColor=4ade80" />
  </a>
</p>

## 구조

라즈베리파이 중앙 서버(FastAPI, SQLite)는 로그인 인증, 노드 목록 관리, 포인트 정산만 맡고 실제 트래픽은 이용자(Consumer)와 제공자(Provider) 사이에 WireGuard 종단간 암호화 터널로 직접 오갑니다.

연결은 3단계로 자동 폴백됩니다. 1단계로 단일 공유기 환경에서는 UPnP로 UDP 51821 포트에 직접 연결되며, 4.5초 동안 수신이 없으면 2단계로 STUN 기반 UDP 홀펀칭을 시도해 이중 NAT 환경에서도 서버 중계 없는 직통 P2P를 우선 확보합니다. Symmetric NAT나 학교 방화벽 등으로 홀펀칭까지 막힌 경우에만 3단계 라즈베리파이 WebSocket 릴레이로 자동 전환됩니다. 릴레이를 거쳐도 WireGuard 암호화 패킷 그대로 전달되므로 서버는 내용을 볼 수 없습니다.

초대코드로 가입하면 기본 1,000 P를 받습니다. 제공자 앱이 약 9초마다 WireGuard 실제 전송량을 보고하면 10 MB당 1 P씩 이용자 잔액에서 차감되어 제공자에게 적립됩니다. 잔액이 0 이하가 되면 연결을 끊으며, 같은 계정 기기끼리 연결할 때는 포인트가 변동되지 않습니다.

공유 모드를 켜면 Windows NetNat/ICS 또는 macOS/Linux 방화벽을 통해 NAT를 자동 설정하고, 스팸 메일 포트(25, 465, 587)와 토렌트 포트(6881-6999) 아웃바운드 트래픽을 차단해 제공자를 보호합니다.

## 구성 메뉴

| 메뉴 | 설명 |
| :--- | :--- |
| 연결 | 전원 버튼, P2P 연결(Consumer)과 내 IP 공유(Provider) 전환, 실시간 트래픽 및 IP 비교 |
| P2P 노드 | 30초 내 하트비트가 확인된 온라인 노드 목록과 응답 속도(RTT) 표시 |
| 내 기기 | 등록된 기기별 온라인/오프라인 상태 및 할당 IP 확인 |
| 환경설정 | 자동 실행, 자동 연결, 앱 내 업데이트 확인 |
| 관리 콘솔 | 초대코드 발행, 사용자 권한 및 기기 관리 (관리자 전용) |

## 라즈베리파이 중앙 서버 설치

64-bit(arm64)와 32-bit(armv7l) 라즈베리파이 OS를 자동으로 감지해 FastAPI(:8100)와 외부 접속 터널을 설치합니다.

```bash
git clone https://github.com/kev208dev/3004-dVPN.git && cd 3004-dVPN && sudo ./scripts/install-dvpn-pi.sh
```

---

<p align="center">
  <sub>3004 dVPN · WireGuard, FastAPI, SQLite, Electron, React, Flutter</sub>
</p>
