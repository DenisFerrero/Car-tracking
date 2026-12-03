import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../l10n/app_localizations.dart';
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
const _icon = '@mipmap/ic_launcher';

PushDevice platformPushDevice() =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android ? AndroidPushDevice() : NoPushDevice();

Future<void> _startFirebase(Map<String, dynamic> options) async {
  if (Firebase.apps.isNotEmpty) return;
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
/// ring and show on the lock screen without the text
List<AndroidNotificationChannel> _channels(String language) {
  final l = lookupAppLocalizations(Locale(language));
  return [
    AndroidNotificationChannel('alarm', l.pushChannelAlarm, importance: Importance.max),
    AndroidNotificationChannel('alert', l.pushChannelAlert, importance: Importance.high),
    AndroidNotificationChannel('info', l.pushChannelInfo, importance: Importance.defaultImportance),
  ];
}

Future<void> _show(FlutterLocalNotificationsPlugin plugin, PushMessage message, String language) async {
  final channel = _channels(language).firstWhere((c) => c.id == message.channel, orElse: () => _channels(language).last);
  await plugin.show(
    id: message.id & 0x7fffffff,
    title: message.title,
    body: message.body,
    payload: message.route,
    notificationDetails: NotificationDetails(
      android: AndroidNotificationDetails(
        channel.id,
        channel.name,
        importance: channel.importance,
        priority: channel.id == 'info' ? Priority.defaultPriority : Priority.high,
        visibility: NotificationVisibility.private,
        styleInformation: BigTextStyleInformation(message.body),
        icon: _icon,
      ),
    ),
  );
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
  final plugin = FlutterLocalNotificationsPlugin();
  await plugin.initialize(settings: const InitializationSettings(android: AndroidInitializationSettings(_icon)));
  await _show(plugin, message, await _storage.read(key: _languageKey) ?? 'en');
}

class AndroidPushDevice implements PushDevice {
  final _plugin = FlutterLocalNotificationsPlugin();
  final _opened = StreamController<String>.broadcast();
  final _changed = StreamController<void>.broadcast();
  bool _started = false;

  @override
  bool get onByDefault => true;

  @override
  bool supported(ServerConfig config) => config.androidPush != null;

  @override
  Stream<String> get opened => _opened.stream;

  @override
  Stream<void> get changed => _changed.stream;

  /// Notifications and Firebase, once: the taps open their page, also the one that started the app
  Future<void> _start(ServerConfig config) async {
    final options = config.androidPush!;
    await _storage.write(key: _optionsKey, value: jsonEncode(options));
    await _startFirebase(options);
    if (_started) return;
    _started = true;
    await _plugin.initialize(
      settings: const InitializationSettings(android: AndroidInitializationSettings(_icon)),
      onDidReceiveNotificationResponse: (response) {
        if (response.payload case final route?) _opened.add(route);
      },
    );
    final launch = await _plugin.getNotificationAppLaunchDetails();
    if (launch?.didNotificationLaunchApp == true) {
      if (launch!.notificationResponse?.payload case final route?) _opened.add(route);
    }
    FirebaseMessaging.onBackgroundMessage(pushBackgroundMessage);
    // App open: shown as well, the alarms must not wait for a look at the screen
    FirebaseMessaging.onMessage.listen((remote) async {
      final message = await _open(remote);
      if (message != null) await _show(_plugin, message, await _storage.read(key: _languageKey) ?? 'en');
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
    if (Firebase.apps.isNotEmpty) await FirebaseMessaging.instance.deleteToken();
  }
}
