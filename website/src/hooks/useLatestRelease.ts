import { useEffect, useState } from 'react';

export type DetectedOS = 'windows' | 'macos' | 'android' | 'other';

export interface PlatformDownload {
  id: 'windows' | 'macos' | 'android';
  name: string;
  ext: string;
  subtitle: string;
  requirement: string;
  fileName: string;
  url: string;
  sizeBytes?: number;
}

export interface ReleaseInfo {
  version: string;
  publishedAt: string | null;
  releasePageUrl: string;
  downloads: Record<'windows' | 'macos' | 'android', PlatformDownload>;
  loading: boolean;
}

const REPO = 'kev208dev/3004-dVPN';
const BASE_DOWNLOAD = `https://github.com/${REPO}/releases/latest/download`;

const DEFAULT_DOWNLOADS: Record<'windows' | 'macos' | 'android', PlatformDownload> = {
  windows: {
    id: 'windows',
    name: 'Windows',
    ext: '.exe',
    subtitle: 'Windows 10 / 11 (x64) NSIS 인스톨러',
    requirement: 'WireGuard 드라이버 자동 포함 · UAC 무중단 연결',
    fileName: '3004-VPN-Setup-Windows.exe',
    url: `${BASE_DOWNLOAD}/3004-VPN-Setup-Windows.exe`,
  },
  macos: {
    id: 'macos',
    name: 'macOS',
    ext: '.dmg',
    subtitle: 'Apple Silicon & Intel 통합 앱 번들',
    requirement: 'WireGuard 드라이버 내장 · 별도 설치 없이 바로 연결',
    fileName: '3004-VPN-macOS.dmg',
    url: `${BASE_DOWNLOAD}/3004-VPN-macOS.dmg`,
  },
  android: {
    id: 'android',
    name: 'Android',
    ext: '.apk',
    subtitle: 'Android 8.0 이상 Flutter 네이티브 앱',
    requirement: '원클릭 WireGuard VpnService 터널 지원',
    fileName: '3004-VPN-Android.apk',
    url: `${BASE_DOWNLOAD}/3004-VPN-Android.apk`,
  },
};

export function detectUserOS(): DetectedOS {
  if (typeof navigator === 'undefined') return 'windows';
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('android')) return 'android';
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'macos';
  if (ua.includes('windows') || ua.includes('win64') || ua.includes('win32')) return 'windows';
  return 'other';
}

export function formatFileSize(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatReleaseDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

export function useLatestRelease(): ReleaseInfo {
  const [info, setInfo] = useState<ReleaseInfo>({
    version: 'v2.3.7',
    publishedAt: null,
    releasePageUrl: `https://github.com/${REPO}/releases/latest`,
    downloads: DEFAULT_DOWNLOADS,
    loading: true,
  });

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();

    fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!alive || !data) {
          if (alive) setInfo((prev) => ({ ...prev, loading: false }));
          return;
        }

        const assets: Array<{ name: string; browser_download_url: string; size: number }> =
          Array.isArray(data.assets) ? data.assets : [];

        const nextDownloads: Record<'windows' | 'macos' | 'android', PlatformDownload> = {
          windows: { ...DEFAULT_DOWNLOADS.windows },
          macos: { ...DEFAULT_DOWNLOADS.macos },
          android: { ...DEFAULT_DOWNLOADS.android },
        };

        for (const asset of assets) {
          const lower = asset.name.toLowerCase();
          if (lower.endsWith('.exe')) {
            nextDownloads.windows.url = asset.browser_download_url;
            nextDownloads.windows.sizeBytes = asset.size;
            nextDownloads.windows.fileName = asset.name;
          } else if (lower.endsWith('.dmg')) {
            nextDownloads.macos.url = asset.browser_download_url;
            nextDownloads.macos.sizeBytes = asset.size;
            nextDownloads.macos.fileName = asset.name;
          } else if (lower.endsWith('.apk')) {
            nextDownloads.android.url = asset.browser_download_url;
            nextDownloads.android.sizeBytes = asset.size;
            nextDownloads.android.fileName = asset.name;
          }
        }

        const rawTag = typeof data.tag_name === 'string' ? data.tag_name : '';
        const version =
          rawTag && rawTag !== 'latest'
            ? rawTag.startsWith('v')
              ? rawTag
              : `v${rawTag}`
            : 'v2.3.7';

        setInfo({
          version,
          publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
          releasePageUrl:
            typeof data.html_url === 'string'
              ? data.html_url
              : `https://github.com/${REPO}/releases/latest`,
          downloads: nextDownloads,
          loading: false,
        });
      })
      .catch(() => {
        if (alive) setInfo((prev) => ({ ...prev, loading: false }));
      });

    return () => {
      alive = false;
      controller.abort();
    };
  }, []);

  return info;
}
