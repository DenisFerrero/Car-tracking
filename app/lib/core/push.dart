import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:pointycastle/export.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'api.dart';
import 'models.dart';
import 'session.dart';

export 'push_web.dart' if (dart.library.io) 'push_io.dart' show platformPushDevice;

/// A push notification: text written by the server in the language of the device, channel
/// ('car_alarm', 'alarm', 'alert', 'info') and page of the app to open
class PushMessage {
  const PushMessage({
    required this.id,
    required this.channel,
    required this.title,
    required this.body,
    required this.route,
    this.kind = '',
    this.deviceId,
    this.call = false,
    this.at,
    this.incident,
    this.ids = const [],
  });

  factory PushMessage.fromJson(Map<String, dynamic> json) => PushMessage(
        id: json['id'] as int,
        channel: json['channel'] as String? ?? 'info',
        title: json['title'] as String? ?? '',
        body: json['body'] as String? ?? '',
        route: json['route'] as String? ?? '/notifications',
        kind: json['kind'] as String? ?? '',
        deviceId: json['deviceId'] as int?,
        call: json['call'] == true,
        at: DateTime.tryParse(json['at'] as String? ?? ''),
        incident: json['incident'] as int?,
        ids: [for (final id in json['ids'] as List? ?? const []) id as int],
      );

  final int id;
  final String channel;
  final String title;
  final String body;
  final String route;
  final String kind;

  /// Car alarm: its device (the end replaces the alarm and stops the siren), a call on the
  /// phones of the owner
  final int? deviceId;
  final bool call;

  /// When it happened: a phone turned off gets its messages hours later. Null: an older server
  final DateTime? at;

  /// Alarm that waits for a "seen it" (POST /api/alarms/:id/seen)
  final int? incident;

  /// alarm_dismiss: the notifications of an alarm somebody has seen, to take away
  final List<int> ids;

  /// A car alarm older than this doesn't ring any more, as on the server
  static const ringsFor = Duration(minutes: 10);

  /// As it must sound now: the start of a car alarm that is old, or whose end already arrived
  /// (ended: when the last one did), stays as a normal notification, without siren and call
  PushMessage heard({DateTime? ended, DateTime? now}) {
    final at = this.at;
    if (kind != 'car_alarm' || channel != 'car_alarm' || at == null) return this;
    final old = (now ?? DateTime.now()).difference(at) >= ringsFor;
    final over = ended != null && !ended.isBefore(at);
    if (!old && !over) return this;
    return PushMessage(id: id, channel: 'alarm', title: title, body: body, route: route, kind: kind, deviceId: deviceId, at: at, incident: incident);
  }

  /// The call of a car alarm, null for every other notification
  CarAlarmCall? get carAlarmCall =>
      call && kind == 'car_alarm' && deviceId != null
          ? CarAlarmCall(deviceId: deviceId!, title: title, body: body, route: route, incident: incident)
          : null;
}

/// Car alarm of a vehicle of the user: the alarm screen, over the lock of the app, with the
/// siren of its notification
class CarAlarmCall {
  const CarAlarmCall({required this.deviceId, required this.title, required this.body, required this.route, this.incident});

  static const prefix = 'call:';

  /// From the payload of its notification, null for the other notifications
  static CarAlarmCall? fromPayload(String payload) {
    if (!payload.startsWith(prefix)) return null;
    try {
      final json = jsonDecode(payload.substring(prefix.length)) as Map<String, dynamic>;
      return CarAlarmCall(
        deviceId: json['deviceId'] as int,
        title: json['title'] as String,
        body: json['body'] as String,
        route: json['route'] as String,
        incident: json['incident'] as int?,
      );
    } catch (_) {
      return null;
    }
  }

  final int deviceId;
  final String title;
  final String body;
  final String route;

  /// Null: the server is older, or the alarm was seen already
  final int? incident;

  String get payload =>
      '$prefix${jsonEncode({'deviceId': deviceId, 'title': title, 'body': body, 'route': route, if (incident != null) 'incident': incident})}';
}

/// Android: the content travels through Google encrypted with the key of this phone
/// (AES-256-GCM: IV of 12 bytes, ciphertext, tag of 16 bytes, in base64)
PushMessage openPhoneMessage(String sealed, Uint8List key) {
  final data = base64.decode(sealed);
  final cipher = GCMBlockCipher(AESEngine())
    ..init(false, AEADParameters(KeyParameter(key), 128, Uint8List.sublistView(data, 0, 12), Uint8List(0)));
  final plain = cipher.process(Uint8List.sublistView(data, 12));
  return PushMessage.fromJson(jsonDecode(utf8.decode(plain)) as Map<String, dynamic>);
}

/// Where the push notifications arrive: the Android phone (Firebase Cloud Messaging) or the
/// browser (Web Push). Elsewhere (tests, desktop) nothing.
abstract class PushDevice {
  /// Android: on unless turned off; web: off until turned on (the browser asks the permission
  /// only after a click)
  bool get onByDefault;

  /// The server and the platform support it
  bool supported(ServerConfig config);

  /// Permission (asked by the system the first time) and subscription: the body of
  /// PUT /api/account/push, null when the user refused
  Future<Map<String, dynamic>?> subscribe(ServerConfig config, String language);

  Future<void> unsubscribe();

  /// Notifications tapped: the page to open
  Stream<String> get opened;

  /// The address of the device changed (new token of Firebase): to register again
  Stream<void> get changed;

  /// Car alarms of the owner opened full screen (or tapped): the alarm screen
  Stream<CarAlarmCall> get calls;

  /// Stops the siren of a car alarm, its notification stays
  Future<void> silenceCarAlarm(CarAlarmCall call);

  /// The alarm screen over the lock screen of the phone, only while it's open
  Future<void> overLockScreen(bool on);

  /// The phone can open the car alarms full screen (Android): the permission can be taken
  /// away by the system, allowFullScreen leads to it
  bool get fullScreenAlarms;
  Future<void> allowFullScreen();
}

/// Push notifications of this device: registered at every start of the session and when the
/// language changes, so the server always has the current address and language. The choice
/// of the user stays on the device.
class PushNotifications {
  PushNotifications(this.api, this.device);

  static const _choiceKey = 'push.on';

  final ApiClient api;
  final PushDevice device;
  String? _registered;
  bool _released = false;
  StreamSubscription<void>? _changes;
  Future<void> _last = Future.value();

  /// One change at a time, in order: a registration on its way must not turn on again what the
  /// user is turning off
  Future<T> _inOrder<T>(Future<T> Function() work) {
    final result = _last.then((_) => work());
    _last = result.then<void>((_) {}, onError: (_) {});
    return result;
  }

  /// On for this device: the choice of the user, or the default of the platform
  Future<bool> wanted() async => (await SharedPreferences.getInstance()).getBool(_choiceKey) ?? device.onByDefault;

  /// Follows the session: registers after every login (the registration on the server belongs to
  /// the session, a new one replaces it to confirm an action) and when the language changes
  void attach(Session session) {
    void update() {
      final config = session.config;
      final key = session.loggedIn && config != null ? '${session.user?.id}/${session.language}/${api.token}' : null;
      if (key == null) _registered = null;
      // Logged out (known from the server or chosen here, not just without network): nothing of
      // that user arrives here any more, even if the server couldn't be told
      if (session.loggedIn) {
        _released = false;
      } else if (session.ready && !session.unreachable && !_released) {
        _released = true;
        _inOrder(device.unsubscribe).ignore();
      }
      if (key == null || key == _registered) return;
      _registered = key;
      sync(config!, session.language).ignore();
    }

    session.addListener(update);
    _changes = device.changed.listen((_) {
      final config = session.config;
      if (session.loggedIn && config != null) sync(config, session.language).ignore();
    });
    update();
  }

  void detach() => _changes?.cancel();

  /// Registers this device if wanted; false when not supported, not wanted or refused
  Future<bool> sync(ServerConfig config, String language) => _inOrder(() => _sync(config, language));

  Future<bool> _sync(ServerConfig config, String language) async {
    if (!device.supported(config) || !await wanted()) return false;
    try {
      final body = await device.subscribe(config, language);
      if (body == null) return false;
      await api.put('/api/account/push', body);
      return true;
    } catch (error) {
      // Without push the notifications stay in the app
      debugPrint('Push notifications not registered: $error');
      return false;
    }
  }

  /// Switch in Account: true when on (false: refused by the user or by the system). Off: the
  /// server first, it may want a recent login; until then the notifications stay on
  Future<bool> setEnabled(bool on, ServerConfig config, String language) => _inOrder(() async {
        if (!on) await api.delete('/api/account/push');
        await (await SharedPreferences.getInstance()).setBool(_choiceKey, on);
        if (on) return _sync(config, language);
        await device.unsubscribe();
        return false;
      });
}

/// No push notifications on this platform
class NoPushDevice implements PushDevice {
  @override
  bool get onByDefault => false;

  @override
  bool supported(ServerConfig config) => false;

  @override
  Future<Map<String, dynamic>?> subscribe(ServerConfig config, String language) async => null;

  @override
  Future<void> unsubscribe() async {}

  @override
  Stream<String> get opened => const Stream.empty();

  @override
  Stream<void> get changed => const Stream.empty();

  @override
  Stream<CarAlarmCall> get calls => const Stream.empty();

  @override
  Future<void> silenceCarAlarm(CarAlarmCall call) async {}

  @override
  Future<void> overLockScreen(bool on) async {}

  @override
  bool get fullScreenAlarms => false;

  @override
  Future<void> allowFullScreen() async {}
}
