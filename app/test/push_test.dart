import 'dart:convert';
import 'dart:typed_data';

import 'package:car_tracking/core/api.dart';
import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/core/push.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pointycastle/export.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'account_test.dart' show accountBackend;
import 'support.dart';

/// As the server does (src/services/push.ts): IV, ciphertext and tag, in base64
String seal(Map<String, dynamic> payload, Uint8List key, Uint8List iv) {
  final cipher = GCMBlockCipher(AESEngine())..init(true, AEADParameters(KeyParameter(key), 128, iv, Uint8List(0)));
  return base64.encode([...iv, ...cipher.process(Uint8List.fromList(utf8.encode(jsonEncode(payload))))]);
}

final _config = ServerConfig.fromJson({
  'push': {
    'android': {'apiKey': 'a', 'appId': '1:2:android:3', 'senderId': '2', 'projectId': 'p'},
    'webKey': 'BKey',
  },
});

void main() {
  setUpAll(initFormats);

  group('messages', () {
    test('decrypted with the key of the phone', () {
      final key = Uint8List.fromList(List.generate(32, (i) => i));
      final iv = Uint8List.fromList(List.generate(12, (i) => 100 + i));
      final sealed = seal({'id': 7, 'kind': 'motion', 'channel': 'alarm', 'title': 'Panda', 'body': 'Movimento', 'route': '/devices/1?tab=1'}, key, iv);
      final message = openPhoneMessage(sealed, key);
      expect([message.id, message.channel, message.title, message.body, message.route], [7, 'alarm', 'Panda', 'Movimento', '/devices/1?tab=1']);

      // Another key: the tag does not match
      expect(() => openPhoneMessage(sealed, Uint8List(32)), throwsA(anything));
    });

    test('defaults of an older server', () {
      final message = PushMessage.fromJson({'id': 1});
      expect([message.channel, message.title, message.body, message.route], ['info', '', '', '/notifications']);
    });

    test('configuration of the server', () {
      expect(_config.androidPush?['projectId'], 'p');
      expect(_config.webPushKey, 'BKey');
      final old = ServerConfig.fromJson({});
      expect(old.androidPush, isNull);
      expect(old.webPushKey, isNull);
    });

    test('no push notifications on this platform', () async {
      final device = NoPushDevice();
      expect(device.onByDefault, isFalse);
      expect(device.supported(_config), isFalse);
      expect(await device.subscribe(_config, 'it'), isNull);
      await device.unsubscribe();
      expect(await device.opened.isEmpty, isTrue);
      expect(await device.changed.isEmpty, isTrue);
    });
  });

  group('registration', () {
    testWidgets('after the login, at a new language and a new token', (tester) async {
      final backend = accountBackend()..on('PUT', '/api/account/push', (_) => {'ok': true});
      final device = FakePushDevice();
      final app = TestApp(backend, pushDevice: device);
      await app.start(tester);
      expect(backend.lastBody('/api/account/push', 'PUT'), {'kind': 'fcm', 'token': 'token-1', 'key': 'k', 'locale': 'it'});

      // Same user and language: not again
      app.session.notifyListeners();
      await settle(tester, 2);
      expect(backend.calls('/api/account/push', 'PUT'), hasLength(1));

      await app.session.setLanguage('en');
      await settle(tester, 2);
      expect(backend.lastBody('/api/account/push', 'PUT')['locale'], 'en');

      device.newToken();
      await settle(tester, 2);
      expect(backend.calls('/api/account/push', 'PUT'), hasLength(3));
    });

    testWidgets('not without the support, the choice or the permission', (tester) async {
      final backend = accountBackend()..on('PUT', '/api/account/push', (_) => {'ok': true});
      final device = FakePushDevice(available: false);
      final app = TestApp(backend, pushDevice: device);
      await app.start(tester);
      expect(await app.push!.sync(_config, 'it'), isFalse);

      device.available = true;
      SharedPreferences.setMockInitialValues({'push.on': false});
      expect(await app.push!.sync(_config, 'it'), isFalse);

      SharedPreferences.setMockInitialValues({});
      device.refuse = true;
      expect(await app.push!.sync(_config, 'it'), isFalse);

      device
        ..refuse = false
        ..failing = true;
      expect(await app.push!.sync(_config, 'it'), isFalse);
      expect(backend.calls('/api/account/push'), isEmpty);

      // The server refuses (e.g. no Firebase): the notifications stay in the app
      device.failing = false;
      backend.on('PUT', '/api/account/push', (_) => Reply.error(400, 'push_unavailable'));
      expect(await app.push!.sync(_config, 'it'), isFalse);
    });

    testWidgets('web: off until turned on', (tester) async {
      final backend = accountBackend()..on('PUT', '/api/account/push', (_) => {'ok': true});
      final app = TestApp(backend, pushDevice: FakePushDevice(onByDefault: false));
      await app.start(tester);
      expect(backend.calls('/api/account/push'), isEmpty);
      expect(await app.push!.wanted(), isFalse);
    });
  });

  group('account', () {
    testWidgets('logout without network: nothing arrives here any more', (tester) async {
      final backend = fullBackend();
      final device = FakePushDevice();
      final app = TestApp(backend, pushDevice: device, web: false, token: 't');
      await app.start(tester);
      expect(device.unsubscriptions, 0);
      backend.offline = true;
      await app.session.logout();
      await settle(tester);
      expect(device.unsubscriptions, 1);
      backend.offline = false;
      await tester.pump(const Duration(seconds: 6));
      expect(backend.calls('/api/auth/logout', 'POST'), isNotEmpty);
    });

    testWidgets('switch of this device', (tester) async {
      var on = true;
      final backend = accountBackend()
        ..on('PUT', '/api/account/push', (_) {
          on = true;
          return {'ok': true};
        })
        ..on('DELETE', '/api/account/push', (_) {
          on = false;
          return {'ok': true};
        });
      final account = backend.routes['GET /api/account']!;
      backend.on('GET', '/api/account', (request) => {...account(request) as Map<String, dynamic>, 'push': on});
      final device = FakePushDevice();
      final app = TestApp(backend, pushDevice: device);
      await app.start(tester);
      await tapAndSettle(tester, find.text(it.navAccount));
      await reveal(tester, find.byKey(const Key('push')));
      expect(find.text(it.pushNotifications), findsOneWidget);
      expect(tester.widget<SwitchListTile>(find.byKey(const Key('push'))).value, isTrue);

      await tapAndSettle(tester, find.byKey(const Key('push')));
      expect(backend.calls('/api/account/push', 'DELETE'), hasLength(1));
      expect(device.unsubscriptions, 1);
      expect(tester.widget<SwitchListTile>(find.byKey(const Key('push'))).value, isFalse);
      expect(await app.push!.wanted(), isFalse);

      // Refused by the system: a message, the switch stays off
      device.refuse = true;
      await tapAndSettle(tester, find.byKey(const Key('push')));
      expect(find.text(it.pushRefused), findsOneWidget);
      expect(tester.widget<SwitchListTile>(find.byKey(const Key('push'))).value, isFalse);

      ScaffoldMessenger.of(tester.element(find.byKey(const Key('push')))).removeCurrentSnackBar();
      await settle(tester, 3);
      device.refuse = false;
      await tapAndSettle(tester, find.byKey(const Key('push')));
      expect(tester.widget<SwitchListTile>(find.byKey(const Key('push'))).value, isTrue);
    });

    testWidgets('off with an old login: on until confirmed; a registration on its way does not turn it on again', (tester) async {
      final requests = <String>[];
      var recent = false;
      final backend = accountBackend()
        ..on('PUT', '/api/account/push', (_) {
          requests.add('PUT');
          return {'ok': true};
        })
        ..on('DELETE', '/api/account/push', (_) {
          requests.add('DELETE');
          return recent ? {'ok': true} : Reply.error(401, 'step_up_required');
        });
      final device = FakePushDevice();
      final app = TestApp(backend, pushDevice: device);
      await app.start(tester);
      await expectLater(app.push!.setEnabled(false, _config, 'it'), throwsA(isA<ApiException>()));
      expect(await app.push!.wanted(), isTrue);
      expect(device.unsubscriptions, 0);

      recent = true;
      requests.clear();
      final registering = app.push!.sync(_config, 'it');
      final off = app.push!.setEnabled(false, _config, 'it');
      final late = app.push!.sync(_config, 'it');
      expect([await registering, await off, await late], [true, false, false]);
      expect(requests, ['PUT', 'DELETE']);
      expect(await app.push!.wanted(), isFalse);
    });

    testWidgets('no switch where not supported', (tester) async {
      final app = TestApp(accountBackend(), pushDevice: FakePushDevice(available: false));
      await app.start(tester);
      await tapAndSettle(tester, find.text(it.navAccount));
      await reveal(tester, find.text(it.security));
      expect(find.byKey(const Key('push')), findsNothing);
    });

    testWidgets('a tapped notification opens its page', (tester) async {
      final device = FakePushDevice();
      final backend = accountBackend()..on('PUT', '/api/account/push', (_) => {'ok': true});
      final app = TestApp(backend, pushDevice: device);
      await app.start(tester);
      device.tap('/account');
      await settle(tester);
      expect(find.text(it.accountTitle), findsWidgets);
    });
  });
}
