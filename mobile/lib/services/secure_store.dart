import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

class SecureStore {
  static const _kAuthToken = 'vpn3004_auth_token';
  static const _kWgPrivKey = 'vpn3004_wg_private_key';
  static const _kWgPubKey = 'vpn3004_wg_public_key';

  static const FlutterSecureStorage _storage = FlutterSecureStorage(
    aOptions: AndroidOptions(),
    iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device),
  );

  static Future<String?> readAuthToken(SharedPreferences prefs) async {
    String? token;
    try {
      token = await _storage.read(key: _kAuthToken);
    } catch (_) {
      token = null;
    }
    if (token != null && token.isNotEmpty) {
      if (prefs.containsKey('auth_token')) {
        await prefs.remove('auth_token');
      }
      return token;
    }

    final legacy = prefs.getString('auth_token');
    if (legacy != null && legacy.isNotEmpty) {
      await writeAuthToken(legacy, prefs);
      return legacy;
    }
    return null;
  }

  static Future<void> writeAuthToken(String token, SharedPreferences prefs) async {
    try {
      await _storage.write(key: _kAuthToken, value: token);
      if (prefs.containsKey('auth_token')) {
        await prefs.remove('auth_token');
      }
    } catch (_) {
      await prefs.setString('auth_token', token);
    }
  }

  static Future<void> deleteAuthToken(SharedPreferences prefs) async {
    try {
      await _storage.delete(key: _kAuthToken);
    } catch (_) {}
    if (prefs.containsKey('auth_token')) {
      await prefs.remove('auth_token');
    }
  }

  static Future<void> clearAll(SharedPreferences prefs) async {
    await deleteAuthToken(prefs);
    try {
      await _storage.delete(key: _kWgPrivKey);
      await _storage.delete(key: _kWgPubKey);
    } catch (_) {}
  }

  static Future<({String privateKey, String publicKey})> getOrCreateWireGuardKeypair() async {
    try {
      final existingPriv = await _storage.read(key: _kWgPrivKey);
      final existingPub = await _storage.read(key: _kWgPubKey);
      if (existingPriv != null &&
          existingPriv.length == 44 &&
          existingPub != null &&
          existingPub.length == 44) {
        return (privateKey: existingPriv, publicKey: existingPub);
      }
    } catch (_) {}

    final algorithm = X25519();
    final keyPair = await algorithm.newKeyPair();
    final privBytes = await keyPair.extractPrivateKeyBytes();
    final pubKey = await keyPair.extractPublicKey();

    final privB64 = base64Encode(privBytes);
    final pubB64 = base64Encode(pubKey.bytes);
    try {
      await _storage.write(key: _kWgPrivKey, value: privB64);
      await _storage.write(key: _kWgPubKey, value: pubB64);
    } catch (_) {}
    return (privateKey: privB64, publicKey: pubB64);
  }
}
