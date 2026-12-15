class UserProfile {
  final int id;
  final String username;
  final String role;
  final bool enabled;
  final double points;

  const UserProfile({
    required this.id,
    required this.username,
    required this.role,
    required this.enabled,
    this.points = 1000.0,
  });

  bool get isAdmin => role == 'admin';

  factory UserProfile.fromJson(Map<String, dynamic> json) {
    return UserProfile(
      id: (json['id'] as num).toInt(),
      username: json['username'] as String,
      role: json['role'] as String,
      enabled: json['enabled'] as bool? ?? true,
      points: (json['points'] as num? ?? 1000.0).toDouble(),
    );
  }
}

class PointLedgerItem {
  final int id;
  final String? sessionId;
  final String entryType;
  final double deltaPoints;
  final double balanceAfter;
  final int deltaBytes;
  final String memo;
  final String createdAt;

  const PointLedgerItem({
    required this.id,
    required this.sessionId,
    required this.entryType,
    required this.deltaPoints,
    required this.balanceAfter,
    required this.deltaBytes,
    required this.memo,
    required this.createdAt,
  });

  factory PointLedgerItem.fromJson(Map<String, dynamic> json) {
    return PointLedgerItem(
      id: (json['id'] as num).toInt(),
      sessionId: json['session_id'] as String?,
      entryType: json['entry_type'] as String? ?? 'seed',
      deltaPoints: (json['delta_points'] as num? ?? 0).toDouble(),
      balanceAfter: (json['balance_after'] as num? ?? 0).toDouble(),
      deltaBytes: (json['delta_bytes'] as num? ?? 0).toInt(),
      memo: json['memo'] as String? ?? '',
      createdAt: json['created_at'] as String? ?? '',
    );
  }
}

class PointsSummary {
  final int userId;
  final String username;
  final double points;
  final double pointsPerGb;
  final List<PointLedgerItem> ledger;

  const PointsSummary({
    required this.userId,
    required this.username,
    required this.points,
    required this.pointsPerGb,
    required this.ledger,
  });

  factory PointsSummary.fromJson(Map<String, dynamic> json) {
    final rawLedger = json['ledger'] as List<dynamic>? ?? const [];
    return PointsSummary(
      userId: (json['user_id'] as num? ?? 0).toInt(),
      username: json['username'] as String? ?? '',
      points: (json['points'] as num? ?? 1000.0).toDouble(),
      pointsPerGb: (json['points_per_gb'] as num? ?? 100.0).toDouble(),
      ledger: rawLedger
          .map((e) => PointLedgerItem.fromJson(Map<String, dynamic>.from(e as Map)))
          .toList(),
    );
  }
}

class VpnNode {
  final String id;
  final String name;
  final String region;
  final String countryFlag;
  final String host;
  final int port;
  final String endpoint;
  final String subnet;
  final bool isLocal;
  final String nodeType;
  final String? mystIdentity;
  final double? rttMs;
  final double? bandwidthUpMbps;
  final double? bandwidthDownMbps;
  final double? packetLossPct;
  final bool healthy;

  const VpnNode({
    required this.id,
    required this.name,
    required this.region,
    required this.countryFlag,
    required this.host,
    required this.port,
    required this.endpoint,
    required this.subnet,
    required this.isLocal,
    this.nodeType = 'cloud_gateway',
    this.mystIdentity,
    this.rttMs,
    this.bandwidthUpMbps,
    this.bandwidthDownMbps,
    this.packetLossPct,
    this.healthy = true,
  });

  bool get isP2p => nodeType == 'p2p_provider';

  factory VpnNode.fromJson(Map<String, dynamic> json) {
    return VpnNode(
      id: json['id'] as String,
      name: json['name'] as String,
      region: json['region'] as String,
      countryFlag: json['country_flag'] as String? ?? '🌐',
      host: json['host'] as String,
      port: (json['port'] as num).toInt(),
      endpoint: json['endpoint'] as String,
      subnet: json['subnet'] as String,
      isLocal: json['is_local'] as bool? ?? false,
      nodeType: json['node_type'] as String? ?? 'cloud_gateway',
      mystIdentity: json['myst_identity'] as String?,
      rttMs: (json['rtt_ms'] as num?)?.toDouble(),
      bandwidthUpMbps: (json['bandwidth_up_mbps'] as num?)?.toDouble(),
      bandwidthDownMbps: (json['bandwidth_down_mbps'] as num?)?.toDouble(),
      packetLossPct: (json['packet_loss_pct'] as num?)?.toDouble(),
      healthy: json['healthy'] as bool? ?? true,
    );
  }
}

class ConnectSession {
  final int deviceId;
  final String nodeId;
  final String nodeName;
  final String region;
  final String assignedIp;
  final String dns;
  final String endpoint;
  final String serverPublicKey;
  final String allowedIps;
  final String config;

  const ConnectSession({
    required this.deviceId,
    required this.nodeId,
    required this.nodeName,
    required this.region,
    required this.assignedIp,
    required this.dns,
    required this.endpoint,
    required this.serverPublicKey,
    required this.allowedIps,
    required this.config,
  });

  factory ConnectSession.fromJson(Map<String, dynamic> json) {
    return ConnectSession(
      deviceId: (json['device_id'] as num).toInt(),
      nodeId: json['node_id'] as String,
      nodeName: json['node_name'] as String,
      region: json['region'] as String,
      assignedIp: json['assigned_ip'] as String,
      dns: json['dns'] as String,
      endpoint: json['endpoint'] as String,
      serverPublicKey: json['server_public_key'] as String,
      allowedIps: json['allowed_ips'] as String,
      config: json['config'] as String,
    );
  }

  ConnectSession withLocalPrivateKey(String localPrivateKey) {
    final resolvedConfig = config.replaceAll('<CLIENT_LOCAL_PRIVATE_KEY>', localPrivateKey);
    return ConnectSession(
      deviceId: deviceId,
      nodeId: nodeId,
      nodeName: nodeName,
      region: region,
      assignedIp: assignedIp,
      dns: dns,
      endpoint: endpoint,
      serverPublicKey: serverPublicKey,
      allowedIps: allowedIps,
      config: resolvedConfig,
    );
  }
}
