import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:car_widget/car_widget.dart' show updateCarWidget;
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:intl/date_symbol_data_local.dart';

import '../l10n/app_localizations.dart';
import 'api.dart';
import 'car_widget.dart';
import 'models.dart';
import 'push.dart';

// Push notifications on Android: Firebase Cloud Messaging brings a data message with the
// content encrypted for this phone, the app decrypts it and shows it with its channels.
// Firebase starts from the options given by the server (/api/config), so the APK is the
// same for every platform; they are kept to start it again when a message wakes the app.
// The registration token of FCM (getToken) is what the HTTP v1 API of the server takes:
// register()/onRegistered give the installation id for another way of sending, so the
// deprecated calls stay until the server uses it.
// Excluded from the coverage: it needs a real phone and Google.
// ignore_for_file: deprecated_member_use

const _storage = FlutterSecureStorage();
const _optionsKey = 'push.firebase';
const _keyKey = 'push.key';
const _languageKey = 'push.language';
const _endedKey = 'push.ended.';
const _icon = 'ic_notification';

/// "Seen it" on a notification: the action carries the alarm
const _seenAction = 'seen:';
const _alarmChannel = MethodChannel('car_tracking/alarm');

PushDevice platformPushDevice() =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android ? AndroidPushDevice() : NoPushDevice();

Future<void> _startFirebase(Map<String, dynamic> options) async {
  if (Firebase.apps.isNotEmpty) {
    final current = Firebase.app().options;
    if (current.appId == options['appId'] && current.projectId == options['projectId'] && current.apiKey == options['apiKey']) return;
    // Another server, or another project of this one: the token of before is of the old project,
    // the new server couldn't send to it
    try {
      await FirebaseMessaging.instance.deleteToken();
    } catch (_) {
      // Offline: the old project can still send, but nothing it sends can be read (other key)
    }
    await Firebase.app().delete();
  }
  await Firebase.initializeApp(
    options: FirebaseOptions(
      apiKey: options['apiKey'] as String,
      appId: options['appId'] as String,
      messagingSenderId: options['senderId'] as String,
      projectId: options['projectId'] as String,
    ),
  );
}

/// Channels of the app, named in the language of the account: the alarms of the anti-theft
/// ring and show on the lock screen without the text; the car alarm with its own siren
/// (res/raw/car_alarm, tool/car_alarm_sound.py) as an alarm, also when the phone is silent
List<AndroidNotificationChannel> _channels(String language) {
  final l = lookupAppLocalizations(Locale(language));
  return [
    AndroidNotificationChannel(
      'car_alarm',
      l.pushChannelCarAlarm,
      importance: Importance.max,
      sound: const RawResourceAndroidNotificationSound('car_alarm'),
      audioAttributesUsage: AudioAttributesUsage.alarm,
    ),
    AndroidNotificationChannel('alarm', l.pushChannelAlarm, importance: Importance.max),
    AndroidNotificationChannel('alert', l.pushChannelAlert, importance: Importance.high),
    AndroidNotificationChannel('info', l.pushChannelInfo, importance: Importance.defaultImportance),
  ];
}

/// One notification per car alarm of a device: its end replaces it, which stops the siren
int _carAlarmId(int deviceId) => 0x40000000 | (deviceId & 0x3fffffff);

Future<void> _show(FlutterLocalNotificationsPlugin plugin, PushMessage message, String language, {bool silent = false}) async {
  final channel = _channels(language).firstWhere((c) => c.id == message.channel, orElse: () => _channels(language).last);
  final carAlarm = message.deviceId != null && message.kind.startsWith('car_alarm');
  if (carAlarm) await plugin.cancel(id: _carAlarmId(message.deviceId!));
  // The call of the owner opens the alarm screen, the other car alarms ring on their channel
  final call = silent ? null : message.carAlarmCall;
  await plugin.show(
    id: message.kind == 'car_alarm' ? _carAlarmId(message.deviceId!) : message.id & 0x7fffffff,
    title: message.title,
    body: message.body,
    payload: call?.payload ?? message.route,
    notificationDetails: NotificationDetails(
      android: AndroidNotificationDetails(
        channel.id,
        channel.name,
        importance: channel.importance,
        priority: channel.id == 'info' ? Priority.defaultPriority : Priority.high,
        visibility: NotificationVisibility.private,
        styleInformation: BigTextStyleInformation(message.body),
        icon: _icon,
        audioAttributesUsage: channel.audioAttributesUsage,
        category: call != null ? AndroidNotificationCategory.call : (message.kind == 'car_alarm' ? AndroidNotificationCategory.alarm : null),
        fullScreenIntent: call != null,
        silent: silent,
        actions: [
          if (message.incident != null)
            AndroidNotificationAction('$_seenAction${message.incident}', lookupAppLocalizations(Locale(language)).alarmSeenAction),
        ],
        // The time of the event, not of its arrival
        when: message.at?.millisecondsSinceEpoch,
      ),
    ),
  );
}

/// An alarm seen on another phone, or by the other person told: its notifications go, the siren stops
Future<void> _dismiss(FlutterLocalNotificationsPlugin plugin, PushMessage message) async {
  if (message.deviceId != null) await plugin.cancel(id: _carAlarmId(message.deviceId!));
  for (final id in message.ids) {
    await plugin.cancel(id: id & 0x7fffffff);
  }
}

/// "Seen it" pressed on a notification, with the app closed too. Not arrived: said, or the user would
/// believe that nobody else is going to be told
@pragma('vm:entry-point')
Future<void> pushNotificationAction(NotificationResponse response) async {
  final incident = response.actionId?.startsWith(_seenAction) == true ? int.tryParse(response.actionId!.substring(_seenAction.length)) : null;
  if (incident == null) return;
  WidgetsFlutterBinding.ensureInitialized();
  try {
    await (await ApiClient.create()).post('/api/alarms/$incident/seen');
  } on ApiException catch (error) {
    // Too old, or no longer of this user: nothing waits for an answer
    if (error.status == 404) return;
    final language = await _storage.read(key: _languageKey) ?? 'en';
    final l = lookupAppLocalizations(Locale(language));
    final call = CarAlarmCall.fromPayload(response.payload ?? '');
    final plugin = FlutterLocalNotificationsPlugin();
    await plugin.initialize(settings: const InitializationSettings(android: AndroidInitializationSettings(_icon)));
    await _show(
      plugin,
      PushMessage(
        id: response.id ?? 0,
        channel: 'alarm',
        title: l.alarmSeenFailed,
        body: l.alarmSeenFailedBody,
        route: call?.route ?? response.payload ?? '/notifications',
        incident: incident,
      ),
      language,
    );
  }
}

/// The message as it must sound now: the end of a car alarm is remembered, Google can bring it
/// before the start
Future<PushMessage> _heard(PushMessage message) async {
  if (message.deviceId == null || message.at == null || !message.kind.startsWith('car_alarm')) return message;
  final key = '$_endedKey${message.deviceId}';
  final ended = DateTime.tryParse(await _storage.read(key: key) ?? '');
  if (message.kind == 'car_alarm') return message.heard(ended: ended);
  if (ended == null || message.at!.isAfter(ended)) await _storage.write(key: key, value: message.at!.toIso8601String());
  return message;
}

/// The message of the server, decrypted with the key of this phone (null: not for this key)
Future<PushMessage?> _open(RemoteMessage remote) async {
  final sealed = remote.data['c'];
  final key = await _storage.read(key: _keyKey);
  if (sealed is! String || key == null) return null;
  try {
    return openPhoneMessage(sealed, base64.decode(key));
  } catch (_) {
    // Encrypted for a previous key (the app was reinstalled): the next one will do
    return null;
  }
}

/// Message arrived with the app in the background or closed: in its own isolate
@pragma('vm:entry-point')
Future<void> pushBackgroundMessage(RemoteMessage remote) async {
  WidgetsFlutterBinding.ensureInitialized();
  final options = await _storage.read(key: _optionsKey);
  if (options == null) return;
  await _startFirebase(jsonDecode(options) as Map<String, dynamic>);
  final message = await _open(remote);
  if (message == null) return;
  // The car of the widget of the home screen changed: drawn again, nothing to show
  if (message.kind == 'widget') return _redrawWidget(message);
  final plugin = FlutterLocalNotificationsPlugin();
  await plugin.initialize(
    settings: const InitializationSettings(android: AndroidInitializationSettings(_icon)),
    onDidReceiveBackgroundNotificationResponse: pushNotificationAction,
  );
  if (message.kind == 'alarm_dismiss') return _dismiss(plugin, message);
  await _show(plugin, await _heard(message), await _storage.read(key: _languageKey) ?? 'en');
}

/// The widget of the home screen from the server, in the language of the account; failures
/// leave it as it is (with the time of its last update)
Future<void> _redrawWidget(PushMessage message) async {
  if (message.deviceId == null) return;
  final language = await _storage.read(key: _languageKey) ?? 'en';
  await initializeDateFormatting(language);
  try {
    await refreshCarWidget(await ApiClient.create(), lookupAppLocalizations(Locale(language)), message.deviceId!, updateCarWidget);
  } catch (_) {
    // Offline or the session gone: the next push, or the app, will do
  }
}

class AndroidPushDevice implements PushDevice {
  final _plugin = FlutterLocalNotificationsPlugin();
  final _opened = StreamController<String>.broadcast();
  final _changed = StreamController<void>.broadcast();
  final _calls = StreamController<CarAlarmCall>.broadcast();
  bool _started = false;

  @override
  bool get onByDefault => true;

  @override
  bool supported(ServerConfig config) => config.androidPush != null;

  @override
  Stream<String> get opened => _opened.stream;

  @override
  Stream<void> get changed => _changed.stream;

  @override
  Stream<CarAlarmCall> get calls => _calls.stream;

  @override
  bool get fullScreenAlarms => true;

  @override
  Future<void> allowFullScreen() async {
    await _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()?.requestFullScreenIntentPermission();
  }

  @override
  Future<void> overLockScreen(bool on) async {
    try {
      await _alarmChannel.invokeMethod<void>('overLockScreen', on);
    } on PlatformException catch (_) {
      // Only the look over the lock screen: the alarm stays in the notification
    }
  }

  /// The notification stays without its siren
  @override
  Future<void> silenceCarAlarm(CarAlarmCall call) async {
    final message = PushMessage(
        id: 0, channel: 'car_alarm', kind: 'car_alarm', deviceId: call.deviceId, title: call.title, body: call.body, route: call.route, incident: call.incident);
    await _show(_plugin, message, await _storage.read(key: _languageKey) ?? 'en', silent: true);
  }

  /// A notification tapped or opened full screen: the alarm screen for the calls, else its page
  void _selected(String? payload) {
    if (payload == null) return;
    final call = CarAlarmCall.fromPayload(payload);
    // An alarm that can't be read: nothing to show over the lock screen, nor a page to open
    if (call == null && payload.startsWith(CarAlarmCall.prefix)) {
      overLockScreen(false);
      return;
    }
    call != null ? _calls.add(call) : _opened.add(payload);
  }

  /// Notifications and Firebase, once: the taps open their page, also the one that started the app
  Future<void> _start(ServerConfig config) async {
    final options = config.androidPush!;
    await _storage.write(key: _optionsKey, value: jsonEncode(options));
    await _startFirebase(options);
    if (_started) return;
    _started = true;
    await _plugin.initialize(
      settings: const InitializationSettings(android: AndroidInitializationSettings(_icon)),
      onDidReceiveNotificationResponse: (response) =>
          response.actionId == null ? _selected(response.payload) : pushNotificationAction(response),
      onDidReceiveBackgroundNotificationResponse: pushNotificationAction,
    );
    final launch = await _plugin.getNotificationAppLaunchDetails();
    if (launch?.didNotificationLaunchApp == true) _selected(launch!.notificationResponse?.payload);
    FirebaseMessaging.onBackgroundMessage(pushBackgroundMessage);
    // App open: shown as well, the alarms must not wait for a look at the screen
    // A car alarm with the app in use: the alarm screen right away (the system shows only a
    // heads-up notification instead of the full screen)
    FirebaseMessaging.onMessage.listen((remote) async {
      final opened = await _open(remote);
      // The widget follows the open app by itself (realtime channel)
      if (opened == null || opened.kind == 'widget') return;
      if (opened.kind == 'alarm_dismiss') return _dismiss(_plugin, opened);
      final message = await _heard(opened);
      await _show(_plugin, message, await _storage.read(key: _languageKey) ?? 'en');
      if (message.carAlarmCall case final call?) _calls.add(call);
    });
    FirebaseMessaging.instance.onTokenRefresh.listen((_) => _changed.add(null));
  }

  /// Key of this phone for the content of the messages: made once, kept by the system
  Future<String> _key() async {
    final stored = await _storage.read(key: _keyKey);
    if (stored != null) return stored;
    final random = Random.secure();
    final key = base64.encode(Uint8List.fromList(List.generate(32, (_) => random.nextInt(256))));
    await _storage.write(key: _keyKey, value: key);
    return key;
  }

  @override
  Future<Map<String, dynamic>?> subscribe(ServerConfig config, String language) async {
    await _start(config);
    final android = _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
    for (final channel in _channels(language)) {
      await android?.createNotificationChannel(channel);
    }
    await _storage.write(key: _languageKey, value: language);
    final settings = await FirebaseMessaging.instance.requestPermission();
    if (settings.authorizationStatus == AuthorizationStatus.denied) return null;
    final token = await FirebaseMessaging.instance.getToken();
    if (token == null) return null;
    return {'kind': 'fcm', 'token': token, 'key': await _key(), 'locale': language};
  }

  @override
  Future<void> unsubscribe() async {
    // First what works without network: the messages can't be read any more without the key
    await _storage.delete(key: _keyKey);
    await _storage.delete(key: _optionsKey);
    if (Firebase.apps.isNotEmpty) await FirebaseMessaging.instance.deleteToken();
  }
}
