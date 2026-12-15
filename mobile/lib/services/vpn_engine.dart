import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:wireguard_flutter/wireguard_flutter.dart';

import '../models/vpn_models.dart';

/// Optional bridge for native Mysterium (`myst`) mobile SDK.
/// When not bundled, [MobileVpnEngine] falls back to standard WireGuard tunnel profiles.
abstract class MystMobileBridge {
  bool get isSupported;
  Future<void> connectP2P({required String providerIdentity});
  Future<void> disconnectP2P();
}

class _FallbackMystMobileBridge implements MystMobileBridge {
  const _FallbackMystMobileBridge();

  @override
  bool get isSupported => false;

  @override
  Future<void> connectP2P({required String providerIdentity}) async {
    throw UnsupportedError('모바일 네이티브 myst SDK가 아직 탑재되지 않았습니다.');
  }

  @override
  Future<void> disconnectP2P() async {}
}

class MobileVpnEngine {
  static const String _ifaceName = 'wg3004';
  static const String _iosProviderBundle = 'dev.kev208.vpn3004.vpn3004_mobile.WGExtension';

  final MystMobileBridge mystBridge;
  bool _initialized = false;
  bool _usingMystBridge = false;

  MobileVpnEngine({this.mystBridge = const _FallbackMystMobileBridge()});

  Stream<VpnStage> get stageStream {
    if (kIsWeb) return const Stream.empty();
    try {
      return WireGuardFlutter.instance.vpnStageSnapshot;
    } catch (_) {
      return const Stream.empty();
    }
  }

  Future<void> ensureInitialized() async {
    if (_initialized || kIsWeb) return;
    await WireGuardFlutter.instance.initialize(interfaceName: _ifaceName);
    _initialized = true;
  }

  static String normalizeWireGuardConfig(String configText) {
    final lines = configText.replaceAll('\r\n', '\n').split('\n');
    final hasMtu = lines.any((l) => RegExp(r'^\s*MTU\s*=', caseSensitive: false).hasMatch(l));
    final out = <String>[];
    var inInterface = false;
    var insertedMtu = false;
    for (final line in lines) {
      final trimmed = line.trim();
      if (RegExp(r'^\[Interface\]$', caseSensitive: false).hasMatch(trimmed)) {
        inInterface = true;
        out.add(line);
        continue;
      }
      if (RegExp(r'^\[Peer\]$', caseSensitive: false).hasMatch(trimmed)) {
        if (inInterface && !hasMtu && !insertedMtu) {
          out.add('MTU = 1380');
          insertedMtu = true;
        }
        inInterface = false;
        out.add(line);
        continue;
      }
      if (RegExp(r'^\s*MTU\s*=', caseSensitive: false).hasMatch(line)) {
        out.add('MTU = 1380');
        insertedMtu = true;
        continue;
      }
      if (RegExp(r'^\s*PersistentKeepalive\s*=', caseSensitive: false).hasMatch(line)) {
        out.add('PersistentKeepalive = 20');
        continue;
      }
      out.add(line);
    }
    if (inInterface && !hasMtu && !insertedMtu) {
      out.add('MTU = 1380');
    }
    return '${out.join('\n')}\n';
  }

  Future<void> startTunnel(ConnectSession session) async {
    _usingMystBridge = false;
    await ensureInitialized();
    await WireGuardFlutter.instance.startVpn(
      serverAddress: session.endpoint,
      wgQuickConfig: normalizeWireGuardConfig(session.config),
      providerBundleIdentifier: _iosProviderBundle,
    );
  }

  /// Connects to a P2P node via native `myst` SDK when available,
  /// otherwise falls back to the WireGuard tunnel session.
  Future<void> startNodeTunnel({
    required VpnNode node,
    ConnectSession? fallbackSession,
  }) async {
    if (node.isP2p && node.mystIdentity != null && mystBridge.isSupported) {
      _usingMystBridge = true;
      await mystBridge.connectP2P(providerIdentity: node.mystIdentity!);
      return;
    }
    if (fallbackSession == null) {
      throw StateError('WireGuard 터널 세션 정보가 없습니다.');
    }
    await startTunnel(fallbackSession);
  }

  Future<void> stopTunnel() async {
    if (_usingMystBridge && mystBridge.isSupported) {
      _usingMystBridge = false;
      await mystBridge.disconnectP2P();
      return;
    }
    await ensureInitialized();
    await WireGuardFlutter.instance.stopVpn();
  }

  Future<bool> checkConnected() async {
    try {
      await ensureInitialized();
      return await WireGuardFlutter.instance.isConnected();
    } catch (_) {
      return false;
    }
  }

  /// Shares a ready-to-import `.conf` file (ideal fallback on iOS without a paid NetworkExtension profile).
  Future<void> exportProfileFile(ConnectSession session) async {
    final dir = await getTemporaryDirectory();
    final safeRegion = session.region.toLowerCase();
    final file = File('${dir.path}/3004-VPN-$safeRegion.conf');
    await file.writeAsString(session.config, flush: true);
    await SharePlus.instance.share(
      ShareParams(
        files: [XFile(file.path, mimeType: 'application/octet-stream')],
        subject: '삼천포(3004) VPN 프로필',
        text: 'WireGuard 앱으로 열기를 선택하면 즉시 연결됩니다.',
      ),
    );
  }
}
