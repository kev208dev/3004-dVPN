import React, { useCallback, useEffect, useMemo, useState } from 'react';
import AnimatedContent from './components/AnimatedContent';
import InteractivePreview from './components/InteractivePreview';
import ShinyText from './components/ShinyText';
import SpotlightCard from './components/SpotlightCard';
import SpringNav from './components/SpringNav';
import StarBorder from './components/StarBorder';
import {
  detectUserOS,
  formatFileSize,
  formatReleaseDate,
  useLatestRelease,
} from './hooks/useLatestRelease';
import {
  ActivityIcon,
  AndroidIcon,
  AppleIcon,
  BrandShieldLogo,
  ConsoleIcon,
  CpuIcon,
  DevicesIcon,
  DownloadFileIcon,
  GitHubIcon,
  GlobeIcon,
  KeyIcon,
  ShieldCheckIcon,
  WindowsIcon,
  ZapIcon,
} from './icons';

type SectionId = 'overview' | 'download' | 'architecture' | 'features';

const REPO_URL = 'https://github.com/kev208dev/3004-dVPN';
const ACTIONS_URL = `${REPO_URL}/actions`;

const SCREENSHOTS = [
  {
    id: 'home',
    label: '메인 연결',
    src: './assets/home.png',
    caption: 'WebGL2 전류 셰이더 전원 스위치와 실시간 공인 IP · 대역폭 계기판',
  },
  {
    id: 'servers',
    label: '서버 목록',
    src: './assets/servers.png',
    caption: '대한민국 본사 및 북미 · 유럽 · 오세아니아 4대륙 게이트웨이 실시간 RTT',
  },
  {
    id: 'devices',
    label: '내 기기',
    src: './assets/devices.png',
    caption: '내 계정에 등록된 macOS · Windows · Linux · iOS · Android 기기 상태 및 원격 해제',
  },
  {
    id: 'admin',
    label: '관리 콘솔',
    src: './assets/admin.png',
    caption: 'Administrator 전용 1회용 초대코드 발급 · 권한 변경 · 미등록 피어 정리',
  },
] as const;

export default function App() {
  const release = useLatestRelease();
  const userOS = useMemo(() => detectUserOS(), []);
  const [activeSection, setActiveSection] = useState<SectionId>('overview');
  const [activeShot, setActiveShot] = useState<(typeof SCREENSHOTS)[number]['id']>('home');

  const primaryPlatform = useMemo(() => {
    if (userOS === 'macos') return release.downloads.macos;
    if (userOS === 'android') return release.downloads.android;
    return release.downloads.windows;
  }, [userOS, release.downloads]);

  const navItems = useMemo(
    () => [
      { id: 'overview' as SectionId, label: '개요', icon: <ShieldCheckIcon size={14} /> },
      { id: 'download' as SectionId, label: '다운로드', icon: <DownloadFileIcon size={14} /> },
      { id: 'architecture' as SectionId, label: '작동 구조', icon: <CpuIcon size={14} /> },
      { id: 'features' as SectionId, label: '주요 기능', icon: <GlobeIcon size={14} /> },
    ],
    []
  );

  const scrollToSection = useCallback((id: SectionId) => {
    setActiveSection(id);
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, []);

  useEffect(() => {
    const ids: SectionId[] = ['overview', 'download', 'architecture', 'features'];
    const onScroll = () => {
      const offset = window.scrollY + 180;
      let current: SectionId = 'overview';
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el && el.offsetTop <= offset) {
          current = id;
        }
      }
      setActiveSection(current);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const currentShot = SCREENSHOTS.find((s) => s.id === activeShot) || SCREENSHOTS[0];
  const releaseDateText = formatReleaseDate(release.publishedAt);

  return (
    <div className="site-root">
      {/* Top Glassmorphism Titlebar */}
      <header className="site-header">
        <div className="site-header-inner">
          <a
            href="#overview"
            className="header-brand"
            onClick={(e) => {
              e.preventDefault();
              scrollToSection('overview');
            }}
          >
            <BrandShieldLogo size={26} />
            <span className="header-brand-text">3004 VPN</span>
            <span className="status-dot online" title="WireGuard Active" />
          </a>

          <div className="header-nav-wrap">
            <SpringNav
              items={navItems}
              activeId={activeSection}
              onSelect={scrollToSection}
              connected={true}
            />
          </div>

          <div className="header-actions">
            <a
              href={release.releasePageUrl}
              target="_blank"
              rel="noreferrer"
              className="version-pill mono"
              title="최신 GitHub 릴리스 보기"
            >
              <span className="status-dot online" />
              {release.version}
            </a>
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="github-pill"
              aria-label="GitHub 저장소 열기"
            >
              <GitHubIcon size={15} />
              <span className="hide-sm">GitHub</span>
            </a>
          </div>
        </div>
      </header>

      <main>
        {/* HERO SECTION */}
        <section id="overview" className="hero-section">
          <div className="hero-ambient" aria-hidden="true" />
          <div className="container">
            <AnimatedContent delay={0}>
              <div className="hero-copy">
                <div className="hero-pill-badge">
                  <span className="status-dot online" />
                  <ShinyText
                    text={`PRIVATE WIREGUARD CLIENT · ${release.version}`}
                    speed={3.2}
                  />
                </div>

                <h1 className="hero-title">
                  하나의 인터페이스로 연결하는
                  <br />
                  <span className="hero-title-accent">프라이빗 WireGuard 터널</span>
                </h1>

                <p className="hero-subtitle">
                  3004 VPN은 대한민국 본사 게이트웨이와 글로벌 클라우드 노드를 하나로 연결합니다.
                  복잡한 <code className="inline-code">.conf</code> 파일 배포 없이 Windows, macOS,
                  Android, iOS 어디서나 원클릭으로 암호화 터널을 구동하세요.
                </p>

                <div className="hero-cta-row">
                  <StarBorder color="#22c55e" speed="4.5s" innerClassName="star-cta-inner">
                    <a href={primaryPlatform.url} className="cta-primary-link">
                      {primaryPlatform.id === 'windows' && <WindowsIcon size={17} />}
                      {primaryPlatform.id === 'macos' && <AppleIcon size={17} />}
                      {primaryPlatform.id === 'android' && <AndroidIcon size={17} />}
                      <span>
                        {primaryPlatform.name}용 다운로드 ({primaryPlatform.ext})
                      </span>
                    </a>
                  </StarBorder>

                  <button
                    type="button"
                    className="cta-secondary-btn"
                    onClick={() => scrollToSection('download')}
                  >
                    <DownloadFileIcon size={15} />
                    <span>모든 플랫폼 보기</span>
                  </button>
                </div>

                <div className="hero-meta-strip">
                  <span>Windows 10/11 · macOS · Android</span>
                  <span className="meta-sep">·</span>
                  <span>무료 오픈소스</span>
                  {releaseDateText && (
                    <>
                      <span className="meta-sep">·</span>
                      <span className="mono">최신 빌드 {releaseDateText}</span>
                    </>
                  )}
                </div>
              </div>
            </AnimatedContent>

            {/* INTERACTIVE 3004 VPN DESKTOP PREVIEW */}
            <AnimatedContent delay={120}>
              <div className="preview-stage">
                <InteractivePreview />
                <p className="preview-hint">
                  실제 3004 VPN 데스크톱 앱과 동일한 WebGL2 전류 셰이더입니다.{' '}
                  <strong>전원 버튼</strong>을 클릭하거나 <strong>서버 목록</strong> 탭을 눌러
                  체험해 보세요.
                </p>
              </div>
            </AnimatedContent>
          </div>
        </section>

        {/* DOWNLOAD SECTION */}
        <section id="download" className="section-block">
          <div className="container">
            <div className="section-head">
              <span className="section-eyebrow mono">INSTALLATION</span>
              <h2 className="section-title">최신 릴리스 다운로드</h2>
              <p className="section-desc">
                GitHub Actions에서 자동 빌드된 최신 설치 파일을 플랫폼에 맞게 바로 내려받을 수
                있습니다.
              </p>
            </div>

            <div className="download-grid">
              {(['windows', 'macos', 'android'] as const).map((key) => {
                const item = release.downloads[key];
                const isRecommended =
                  (userOS === 'other' && key === 'windows') || userOS === key;
                const sizeText = formatFileSize(item.sizeBytes);

                return (
                  <SpotlightCard
                    key={key}
                    className={`download-card ${isRecommended ? 'recommended' : ''}`}
                    spotlightColor={
                      isRecommended ? 'rgba(34, 197, 94, 0.18)' : 'rgba(173, 109, 255, 0.14)'
                    }
                  >
                    <div className="download-card-top">
                      <div className="platform-icon-box">
                        {key === 'windows' && <WindowsIcon size={22} />}
                        {key === 'macos' && <AppleIcon size={22} />}
                        {key === 'android' && <AndroidIcon size={22} />}
                      </div>
                      <div className="download-badges">
                        {isRecommended && <span className="rec-badge">현재 OS 추천</span>}
                        <span className="ext-badge mono">{item.ext}</span>
                      </div>
                    </div>

                    <h3 className="download-card-title">{item.name}</h3>
                    <p className="download-card-sub">{item.subtitle}</p>
                    <p className="download-card-req">{item.requirement}</p>

                    <div className="download-card-footer">
                      <a href={item.url} className={`dl-btn ${isRecommended ? 'primary' : ''}`}>
                        <DownloadFileIcon size={15} />
                        <span>다운로드</span>
                        {sizeText && <span className="dl-size mono">{sizeText}</span>}
                      </a>
                      <div className="dl-filename mono">{item.fileName}</div>
                    </div>
                  </SpotlightCard>
                );
              })}
            </div>
          </div>
        </section>

        {/* HOW IT WORKS SECTION */}
        <section id="architecture" className="section-block">
          <div className="container">
            <div className="section-head">
              <span className="section-eyebrow mono">HOW IT WORKS</span>
              <h2 className="section-title">작동 구조</h2>
              <p className="section-desc">
                기존 WireGuard의 번거로운 키·설정 파일 관리와 OS 권한 팝업을 근본적으로 해결했습니다.
              </p>
            </div>

            <div className="arch-grid">
              <SpotlightCard className="arch-card" spotlightColor="rgba(34, 197, 94, 0.14)">
                <div className="card-icon-pill green">
                  <KeyIcon size={17} />
                </div>
                <h3>수동 .conf 관리가 필요 없는 구조</h3>
                <p>
                  기기를 추가할 때마다 서버에 SSH로 접속해 키를 만들고 설정 파일을 옮길 필요가
                  없습니다. 중앙 컨트롤 플레인(<code className="inline-code">FastAPI + SQLite</code>
                  )이 기기별 고유 키 생성, 고정 내부 IP 할당, 커널 피어 동기화를 모두 자동 처리합니다.
                </p>
              </SpotlightCard>

              <SpotlightCard className="arch-card" spotlightColor="rgba(173, 109, 255, 0.14)">
                <div className="card-icon-pill purple">
                  <ZapIcon size={17} />
                </div>
                <h3>최초 1회 권한 위임, 무중단 원클릭</h3>
                <p>
                  Windows에서는 서비스 등록 및 예약 작업(<code className="inline-code">HIGHEST</code>
                  )으로 매번 뜨던 UAC 창을 없앴고, macOS에서는 최소 권한 헬퍼(
                  <code className="inline-code">/usr/local/libexec/vpn3004-helper</code>)를 1회만
                  등록해 이후 암호 입력 없이 즉시 연결·해제됩니다.
                </p>
              </SpotlightCard>

              <SpotlightCard className="arch-card" spotlightColor="rgba(34, 197, 94, 0.14)">
                <div className="card-icon-pill green">
                  <ShieldCheckIcon size={17} />
                </div>
                <h3>네트워크 무결성 보호 및 충돌 감지</h3>
                <p>
                  <strong>Cloudflare WARP, Tailscale, OpenVPN</strong> 등 타사 터널이 켜져 있으면
                  실시간 감지 후 연결 시 자동 일시 해제합니다. 연결 해제 시 Wi-Fi DNS와 라우팅
                  테이블을 기본 DHCP 상태로 깨끗하게 복원합니다.
                </p>
              </SpotlightCard>
            </div>
          </div>
        </section>

        {/* FEATURES & SHOWCASE SECTION */}
        <section id="features" className="section-block">
          <div className="container">
            <div className="section-head">
              <span className="section-eyebrow mono">FEATURES &amp; INTERFACE</span>
              <h2 className="section-title">주요 기능</h2>
              <p className="section-desc">
                실시간 상태 피드백부터 멀티 리전 확장, 권한 분리형 관리자 콘솔까지 하나의 클라이언트에
                담았습니다.
              </p>
            </div>

            <div className="features-grid">
              <SpotlightCard className="feature-card" spotlightColor="rgba(34, 197, 94, 0.15)">
                <div className="feature-icon">
                  <ZapIcon size={16} />
                </div>
                <h3>실시간 전류 셰이더 전원 스위치</h3>
                <p>대기, 협상, 암호화 활성 상태를 WebGL2 전류 아크와 오로라 광원으로 직관적으로 표현합니다.</p>
              </SpotlightCard>

              <SpotlightCard className="feature-card" spotlightColor="rgba(34, 197, 94, 0.15)">
                <div className="feature-icon">
                  <ActivityIcon size={16} />
                </div>
                <h3>5초 주기 지연시간(RTT) 및 속도 측정</h3>
                <p>선택된 게이트웨이의 실시간 핑(ms), 외부 공인 IPv4, 송수신 대역폭을 실시간 그래프로 확인합니다.</p>
              </SpotlightCard>

              <SpotlightCard className="feature-card" spotlightColor="rgba(173, 109, 255, 0.15)">
                <div className="feature-icon">
                  <DevicesIcon size={16} />
                </div>
                <h3>내 기기(My Devices) 조회</h3>
                <p>내 계정으로 등록된 macOS, Windows, Linux, iOS, Android 기기의 접속 상태를 확인하고 원격 해제합니다.</p>
              </SpotlightCard>

              <SpotlightCard className="feature-card" spotlightColor="rgba(34, 197, 94, 0.15)">
                <div className="feature-icon">
                  <GlobeIcon size={16} />
                </div>
                <h3>4대륙 멀티 노드 확장</h3>
                <p>대한민국 본사 노드를 중심으로 북미 · 유럽 · 오세아니아 클라우드 노드를 코드 수정 없이 실시간 추가합니다.</p>
              </SpotlightCard>

              <SpotlightCard className="feature-card wide" spotlightColor="rgba(173, 109, 255, 0.15)">
                <div className="feature-icon">
                  <ConsoleIcon size={16} />
                </div>
                <h3>권한 분리형 관리 콘솔</h3>
                <p>
                  지정된 <code className="inline-code">Administrator</code> 계정에만 관리 콘솔을
                  노출하며, 1회용 초대코드 발급 · 사용자 권한 변경 · 미등록 피어 일괄 정리를
                  지원합니다.
                </p>
              </SpotlightCard>
            </div>

            {/* Real App Screenshot Gallery */}
            <div className="showcase-wrap">
              <div className="showcase-tabs" role="tablist" aria-label="앱 화면 미리보기">
                {SCREENSHOTS.map((shot) => (
                  <button
                    key={shot.id}
                    type="button"
                    role="tab"
                    aria-selected={shot.id === activeShot}
                    className={`showcase-tab-btn ${shot.id === activeShot ? 'active' : ''}`}
                    onClick={() => setActiveShot(shot.id)}
                  >
                    {shot.label}
                  </button>
                ))}
              </div>
              <div className="showcase-frame">
                <img
                  src={currentShot.src}
                  alt={`3004 VPN ${currentShot.label} 화면`}
                  className="showcase-img"
                  loading="lazy"
                />
                <div className="showcase-caption">{currentShot.caption}</div>
              </div>
            </div>

            {/* Tunnel Modes Comparison */}
            <div className="modes-wrap">
              <div className="section-head compact">
                <span className="section-eyebrow mono">TUNNEL MODES</span>
                <h3 className="section-title sm">상황에 맞는 라우팅 모드</h3>
              </div>

              <div className="modes-grid">
                <SpotlightCard className="mode-card" spotlightColor="rgba(34, 197, 94, 0.16)">
                  <div className="mode-head">
                    <span className="mode-title">Full-Tunnel</span>
                    <span className="mode-cidr mono">0.0.0.0/0</span>
                  </div>
                  <p>
                    모든 외부 인터넷 통신을 선택한 국가 게이트웨이의 공인 IP로 암호화 우회합니다.
                  </p>
                  <div className="mode-tags mono">
                    <span>전체 트래픽 암호화</span>
                    <span>MTU 1380</span>
                    <span>TCPMSS 자동 클램핑</span>
                  </div>
                </SpotlightCard>

                <SpotlightCard className="mode-card" spotlightColor="rgba(173, 109, 255, 0.16)">
                  <div className="mode-head">
                    <span className="mode-title">Split-Tunnel</span>
                    <span className="mode-cidr mono">10.77.0.0/24</span>
                  </div>
                  <p>
                    일반 웹 트래픽은 로컬 회선을 그대로 유지하면서 본사 및 클라우드 내부망 자원에만
                    보안 접속합니다.
                  </p>
                  <div className="mode-tags mono">
                    <span>내부 서브넷 전용</span>
                    <span>로컬 속도 유지</span>
                    <span>저지연 사내망 접속</span>
                  </div>
                </SpotlightCard>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* FOOTER */}
      <footer className="site-footer">
        <div className="container footer-inner">
          <div className="footer-left">
            <BrandShieldLogo size={22} />
            <div>
              <div className="footer-brand">3004 VPN</div>
              <div className="footer-sub">
                Powered by WireGuard, FastAPI, Electron, WebGL2 &amp; Flutter
              </div>
            </div>
          </div>
          <div className="footer-links">
            <a href={REPO_URL} target="_blank" rel="noreferrer">
              GitHub Repository
            </a>
            <a href={release.releasePageUrl} target="_blank" rel="noreferrer">
              Latest Release ({release.version})
            </a>
            <a href={ACTIONS_URL} target="_blank" rel="noreferrer">
              Build Status
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
