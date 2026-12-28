// GENERATED CODE — DO NOT MODIFY BY HAND
// Generator: blocks-codegen
// Source: test v1.0.0
// Requires blocks_runtime 1.0.0 or later.
// ignore_for_file: constant_identifier_names
// dart format width=80

import 'package:blocks_runtime/blocks_runtime.dart';
export 'package:blocks_runtime/blocks_runtime.dart'
    show
        ApiException,
        BlocksClient,
        BlocksException,
        ClientClosedException,
        InMemorySessionStore,
        SessionStore,
        TransportException,
        isBlocksError;
export 'package:blocks_runtime/blocks_runtime.dart'
    show
        RealtimeChannel,
        FileDownloadHandle,
        FileUploadHandle,
        FileTransferException,
        RealtimeException,
        RealtimeChannelClosedException,
        RealtimeConnectionException,
        RealtimeSubscriptionEndedException,
        TransferableException,
        InvalidDescriptorException;
export 'package:blocks_runtime/blocks_runtime.dart'
    show
        OidcClient,
        OidcAuthState,
        OidcSignedIn,
        OidcSignedOut,
        OidcLoading,
        OidcUser,
        TokenStore,
        InMemoryTokenStore,
        AuthProvider,
        BrowserLauncher,
        ProviderConfig;
export 'package:blocks_runtime/blocks_runtime.dart'
    show TypedOidcClient, OidcProvider;

// --- Models ---

sealed class ItemMode {
  static const v10 = ItemModeKnown.v10;
  static const $169 = ItemModeKnown.$169;
  static const C = ItemModeKnown.C;
  static const C$ = ItemModeKnown.C$;
  static const $18 = ItemModeKnown.$18;
  static const $1Week = ItemModeKnown.$1Week;
  static const aBCDEF = ItemModeKnown.aBCDEF;
  static const values = ItemModeKnown.values;

  String toJson();
  static ItemMode fromJson(String json) =>
      ItemModeKnown._jsonMap[json] ?? ItemModeUnknown(json);
}

enum ItemModeKnown implements ItemMode {
  v10,
  $169,
  C,
  C$,
  $18,
  $1Week,
  aBCDEF;

  static const _jsonMap = <String, ItemModeKnown>{
    'v1.0': v10,
    '16:9': $169,
    'C#': C,
    'C++': C$,
    '18+': $18,
    '1 week': $1Week,
    'a.b:c#d+e f': aBCDEF,
  };
  static const _toJsonMap = <ItemModeKnown, String>{
    v10: 'v1.0',
    $169: '16:9',
    C: 'C#',
    C$: 'C++',
    $18: '18+',
    $1Week: '1 week',
    aBCDEF: 'a.b:c#d+e f',
  };
  @override
  String toJson() => _toJsonMap[this]!;
}

final class ItemModeUnknown implements ItemMode {
  final String value;

  const ItemModeUnknown(this.value);

  @override
  String toJson() => value;

  @override
  bool operator ==(Object other) =>
      other is ItemModeUnknown && value == other.value;

  @override
  int get hashCode => value.hashCode;

  @override
  String toString() =>
      'ItemModeUnknown'
      '($value)';
}

// --- API Namespaces ---

sealed class Format {
  static const v10 = FormatKnown.v10;
  static const $169 = FormatKnown.$169;
  static const C = FormatKnown.C;
  static const C$ = FormatKnown.C$;
  static const $18 = FormatKnown.$18;
  static const $1Week = FormatKnown.$1Week;
  static const aBCDEF = FormatKnown.aBCDEF;
  static const values = FormatKnown.values;

  String toJson();
  static Format fromJson(String json) =>
      FormatKnown._jsonMap[json] ?? FormatUnknown(json);
}

enum FormatKnown implements Format {
  v10,
  $169,
  C,
  C$,
  $18,
  $1Week,
  aBCDEF;

  static const _jsonMap = <String, FormatKnown>{
    'v1.0': v10,
    '16:9': $169,
    'C#': C,
    'C++': C$,
    '18+': $18,
    '1 week': $1Week,
    'a.b:c#d+e f': aBCDEF,
  };
  static const _toJsonMap = <FormatKnown, String>{
    v10: 'v1.0',
    $169: '16:9',
    C: 'C#',
    C$: 'C++',
    $18: '18+',
    $1Week: '1 week',
    aBCDEF: 'a.b:c#d+e f',
  };
  @override
  String toJson() => _toJsonMap[this]!;
}

final class FormatUnknown implements Format {
  final String value;

  const FormatUnknown(this.value);

  @override
  String toJson() => value;

  @override
  bool operator ==(Object other) =>
      other is FormatUnknown && value == other.value;

  @override
  int get hashCode => value.hashCode;

  @override
  String toString() =>
      'FormatUnknown'
      '($value)';
}

class Item {
  final String fileName;
  final String? nsKey;
  final String? c;
  final int? aB;
  final bool? withSpace;
  final Format format;
  final ItemMode? mode;

  const Item({
    required this.fileName,
    this.nsKey,
    this.c,
    this.aB,
    this.withSpace,
    required this.format,
    this.mode,
  });

  factory Item.fromJson(Map<String, dynamic> json) {
    return Item(
      fileName: json['file.name'] as String,
      nsKey: json['ns:key'] as String?,
      c: json['c#'] as String?,
      aB: (json['a+b'] as num?)?.toInt(),
      withSpace: json['with space'] as bool?,
      format: Format.fromJson(json['format'] as String),
      mode: json['mode'] != null
          ? ItemMode.fromJson(json['mode'] as String)
          : null,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'file.name': fileName,
      if (nsKey != null) 'ns:key': nsKey,
      if (c != null) 'c#': c,
      if (aB != null) 'a+b': aB,
      if (withSpace != null) 'with space': withSpace,
      'format': format.toJson(),
      if (mode != null) 'mode': mode?.toJson(),
    };
  }

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is Item &&
          fileName == other.fileName &&
          nsKey == other.nsKey &&
          c == other.c &&
          aB == other.aB &&
          withSpace == other.withSpace &&
          format == other.format &&
          mode == other.mode;

  @override
  int get hashCode =>
      Object.hash(fileName, nsKey, c, aB, withSpace, format, mode);

  @override
  String toString() =>
      'Item(fileName: $fileName, nsKey: $nsKey, c: $c, aB: $aB, withSpace: $withSpace, format: $format, mode: $mode)';
}

enum CatalogGetItemMode {
  v10,
  $169,
  C,
  C$,
  $18,
  $1Week,
  aBCDEF;

  static const _jsonMap = <String, CatalogGetItemMode>{
    'v1.0': v10,
    '16:9': $169,
    'C#': C,
    'C++': C$,
    '18+': $18,
    '1 week': $1Week,
    'a.b:c#d+e f': aBCDEF,
  };
  static const _toJsonMap = <CatalogGetItemMode, String>{
    v10: 'v1.0',
    $169: '16:9',
    C: 'C#',
    C$: 'C++',
    $18: '18+',
    $1Week: '1 week',
    aBCDEF: 'a.b:c#d+e f',
  };
  String toJson() => _toJsonMap[this]!;
  static CatalogGetItemMode fromJson(String json) => _jsonMap[json]!;
}

class CatalogApi {
  final BlocksClient _client;
  CatalogApi(this._client);

  Future<Item> getItem({
    required Format format,
    required CatalogGetItemMode mode,
  }) async {
    final params = <dynamic>[format.toJson(), mode.toJson()];
    final result = await _client.call('catalog.getItem', params);
    return Item.fromJson(result as Map<String, dynamic>);
  }
}

/// The providers `auth.getClient` signs in with.
enum AuthApiGetClientProvider implements OidcProvider {
  loginGov('login.gov'),
  acmeSso('acme:sso'),
  c('c#'),
  c$('c++'),
  mySso('my sso');

  const AuthApiGetClientProvider(this.providerName);

  @override
  final String providerName;

  /// The provider whose `providerName` is [name], or null if no provider has that name.
  static AuthApiGetClientProvider? fromProviderName(String name) {
    for (final provider in values) {
      if (provider.providerName == name) return provider;
    }
    return null;
  }
}

class AuthApi {
  final BlocksClient _client;
  AuthApi(this._client);

  Future<TypedOidcClient<AuthApiGetClientProvider>> getClient() async {
    final result = await _client.call('auth.getClient', const <dynamic>[]);
    return TypedOidcClient<AuthApiGetClientProvider>(
      OidcClient.fromJson(
        result as Map<String, dynamic>,
        baseUrl: _client.baseUrl,
        tokenStore: _client.tokenStore,
        sessionStore: _client.sessionStore,
      ),
    );
  }
}

// --- CDK Blocks Client ---

class Blocks {
  late final CatalogApi catalog;
  late final AuthApi auth;
  late final BlocksClient _client;

  Blocks({required String baseUrl, SessionStore? sessionStore}) {
    final client = BlocksClient(baseUrl: baseUrl, sessionStore: sessionStore);
    _client = client;
    catalog = CatalogApi(client);
    auth = AuthApi(client);
  }

  /// Closes the client. A call after this throws a [ClientClosedException],
  /// and so does an `OidcClient` one of its calls returned. Closing twice
  /// does nothing more.
  void close() => _client.close();
}
