import 'dart:async';

import 'package:car_tracking/core/app_lock.dart';
import 'package:car_tracking/screens/devices.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

// Recent login for the sensitive actions (step_up_required), lock of the Android app

/// Check of the system: answers and how many prompts
class FakeDeviceAuth implements DeviceAuth {
  bool supported = true;
  bool pass = true;
  final reasons = <String>[];

  @override
  Future<bool> available() async => supported;

  @override
  Future<bool> authenticate(String reason) async {
    reasons.add(reason);
    return pass;
  }
}

FakeBackend _accountBackend() => fullBackend()..on('GET', '/api/account', (_) => {'user': userJson(), 'sessions': []});

/// As the server does: the login that confirms replaces the session ([onExchange]: its channel
/// closed meanwhile), then the command is accepted
FakeBackend _confirming(void Function() onExchange, {int user = 1}) {
  var fresh = false;
  late final FakeBackend backend;
  return backend = fullBackend()
    ..on('PUT', '/api/account/push', (_) => {'ok': true})
    ..on('POST', '/api/devices/1/commands', (_) => fresh ? {'id': 1} : Reply.error(401, 'step_up_required'))
    ..on('POST', '/api/auth/oidc/exchange', (_) {
      fresh = true;
      backend.on('GET', '/api/auth/session', (_) => {'stage': 'full', 'user': userJson(id: user)});
      onExchange();
      return {'stage': 'full', 'token': 'new'};
    });
}

Future<void> _pauseConfirmed(WidgetTester tester, TestApp app) async {
  app.go(tester, '/devices/1');
  await settle(tester);
  await tapAndSettle(tester, find.text(it.pauseAntitheft));
  await tapAndSettle(tester, find.text(it.pause24h));
  await tapAndSettle(tester, find.byKey(const Key('relogin')));
  await settle(tester);
}

void main() {
  group('recent login', () {
    // 4000: replaced; 4001: ended (servers up to 1.0.0-rc.1)
    for (final code in [4000, 4001]) {
      testWidgets('the channel of the session of before closed ($code) during the login: still logged in, the action runs', (tester) async {
        late TestApp app;
        final push = FakePushDevice();
        app = TestApp(_confirming(() => app.socket.drop(code)), web: false, token: 'old', pushDevice: push);
        await app.start(tester);
        await _pauseConfirmed(tester, app);
        expect(app.session.loggedIn, isTrue);
        expect(app.session.loginError, isNull);
        expect(app.store.value, 'new');
        expect(app.backend.calls('/api/devices/1/commands', 'POST'), hasLength(2));
        expect(find.text(it.commandSent), findsOneWidget);
        // The realtime and the push notifications are of the new session
        expect(app.socket.headers['authorization'], 'Bearer new');
        expect(app.backend.calls('/api/account/push', 'PUT').last.headers['authorization'], 'Bearer new');
      });
    }

    testWidgets('late news of the session of before don\'t end the new one, those of the new one do', (tester) async {
      final app = TestApp(_confirming(() {}), web: false, token: 'old');
      await app.start(tester);
      final before = app.socket;
      await _pauseConfirmed(tester, app);
      expect(before.closed, isTrue);
      unawaited(before.drop(4001));
      app.session.api.onUnauthorized!('old');
      await settle(tester);
      expect(app.session.loggedIn, isTrue);
      expect(app.store.value, 'new');
      unawaited(app.socket.drop(4001));
      await settle(tester);
      expect(app.session.loggedIn, isFalse);
      expect(app.session.loginError, 'ended');
    });

    testWidgets('another user logs in to confirm: the action doesn\'t run with their account', (tester) async {
      final app = TestApp(_confirming(() {}, user: 2), web: false, token: 'old');
      await app.start(tester);
      await _pauseConfirmed(tester, app);
      expect(app.session.user!.id, 2);
      expect(app.backend.calls('/api/devices/1/commands', 'POST'), hasLength(1));
    });

    testWidgets('antitheft paused after a new login: the command again on its own (Android)', (tester) async {
      var fresh = false;
      final backend = fullBackend()
        ..on('POST', '/api/devices/1/commands', (_) => fresh ? {'id': 1} : Reply.error(401, 'step_up_required'))
        ..on('POST', '/api/auth/oidc/exchange', (_) {
          fresh = true;
          return {'stage': 'full', 'token': 'new'};
        });
      final app = TestApp(backend, web: false, token: 'old');
      await app.start(tester);
      app.go(tester, '/devices/1');
      await settle(tester);

      // Refused: nothing sent again
      await tapAndSettle(tester, find.text(it.pauseAntitheft));
      await tapAndSettle(tester, find.text(it.pause24h));
      expect(find.text(it.reloginBody), findsOneWidget);
      await tapAndSettle(tester, find.text(it.cancel));
      expect(app.browser.opened, isEmpty);
      expect(find.text(it.commandSent), findsNothing);

      // Login cancelled at the provider: not sent
      app.browser.answer = (_) => null;
      await tapAndSettle(tester, find.text(it.pauseAntitheft));
      await tapAndSettle(tester, find.text(it.pause24h));
      await tapAndSettle(tester, find.byKey(const Key('relogin')));
      expect(backend.calls('/api/devices/1/commands', 'POST'), hasLength(2));

      // Logged in again: the pause is sent
      app.browser.answer = (_) => Uri.parse('cartracking://auth?login_code=c1');
      await tapAndSettle(tester, find.text(it.pauseAntitheft));
      await tapAndSettle(tester, find.text(it.pause24h));
      await tapAndSettle(tester, find.byKey(const Key('relogin')));
      expect(app.browser.opened.last.queryParameters['fresh'], '1');
      expect(app.store.value, 'new');
      expect(backend.calls('/api/devices/1/commands', 'POST'), hasLength(4));
      expect(backend.lastBody('/api/devices/1/commands'), {'type': 'antitheft', 'seconds': 86400});
      expect(find.text(it.commandSent), findsOneWidget);
    });

    testWidgets('web: the page leaves for the login, the user repeats the action', (tester) async {
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/links', (_) => {'links': [], 'max': 3})
        ..on('POST', '/api/devices/1/links', (_) => Reply.error(401, 'step_up_required'))
        ..on('GET', '/api/devices/1/shares', (_) => [])
        ..on('DELETE', '/api/devices/1', (_) => Reply.error(401, 'step_up_required'));
      final app = TestApp(backend);
      app.browser.answer = (_) => null;
      await app.start(tester);
      app.go(tester, '/devices/1?tab=4');
      await settle(tester);

      await reveal(tester, find.byKey(const Key('liveLinkNew')));
      await tapAndSettle(tester, find.byKey(const Key('liveLinkNew')));
      await tapAndSettle(tester, find.byKey(const Key('liveLinkCreate')));
      expect(find.text(it.reloginBodyWeb), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('relogin')));
      expect(app.browser.opened.single.queryParameters['fresh'], '1');
      expect(backend.calls('/api/devices/1/links', 'POST'), hasLength(1));
      expect(find.text(it.liveLinkCreated), findsNothing);

      // Removal: refused, the device stays
      await reveal(tester, find.text(it.removeTracker));
      await tapAndSettle(tester, find.text(it.removeTracker));
      await tapAndSettle(tester, find.text(it.confirm));
      await tapAndSettle(tester, find.text(it.cancel));
      expect(find.byType(DevicesScreen), findsNothing);
      expect(backend.calls('/api/devices/1', 'DELETE'), hasLength(1));
    });
  });

  group('app lock', () {
    testWidgets('turned on after a check, asked at the start and after 5 minutes in the background', (tester) async {
      final auth = FakeDeviceAuth();
      var now = DateTime(2026, 12, 1, 10);
      final app = TestApp(_accountBackend(), web: false, token: 't', lock: AppLock(auth, clock: () => now));
      await app.start(tester);
      app.go(tester, '/account');
      await settle(tester);

      // No screen lock on the phone, then the check failed: still off
      auth.supported = false;
      await tapAndSettle(tester, find.byKey(const Key('appLock')));
      expect(find.text(it.appLockUnavailable), findsOneWidget);
      auth.supported = true;
      auth.pass = false;
      await tapAndSettle(tester, find.byKey(const Key('appLock')));
      expect(app.lock!.enabled, isFalse);
      auth.pass = true;
      await tapAndSettle(tester, find.byKey(const Key('appLock')));
      expect(app.lock!.enabled, isTrue);
      expect(auth.reasons, [it.appLockReason, it.appLockReason]);

      // A short pause: still open; 5 minutes: locked, the check asked by itself
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      now = now.add(const Duration(minutes: 4));
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await settle(tester);
      expect(find.byKey(const Key('lockScreen')), findsNothing);
      auth.pass = false;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      now = now.add(AppLock.timeout);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await settle(tester);
      expect(find.byKey(const Key('lockScreen')), findsOneWidget);
      expect(find.text(it.appLocked), findsOneWidget);
      expect(auth.reasons, hasLength(3));
      // Check refused: still locked, again with the button
      auth.pass = true;
      await tapAndSettle(tester, find.byKey(const Key('unlock')));
      expect(find.byKey(const Key('lockScreen')), findsNothing);
      expect(find.byKey(const Key('appLock')), findsOneWidget);

      // Turned off without a check
      await tapAndSettle(tester, find.byKey(const Key('appLock')));
      expect(app.lock!.enabled, isFalse);
      expect(auth.reasons, hasLength(4));
    });

    testWidgets('on: locked from the start until the check passes', (tester) async {
      final auth = FakeDeviceAuth();
      final app = TestApp(fullBackend(), web: false, token: 't', lock: AppLock(auth));
      await app.start(tester, prefs: {'app_lock': true});
      expect(app.lock!.locked, isFalse);
      expect(auth.reasons, [it.appLockReason]);
      // Unlocked: the button does nothing more
      await app.lock!.unlock('again');
      expect(auth.reasons, hasLength(1));
    });

    testWidgets('no lock switch on the web', (tester) async {
      final app = TestApp(_accountBackend());
      await app.start(tester);
      app.go(tester, '/account');
      await settle(tester);
      expect(find.byKey(const Key('appLock')), findsNothing);
    });
  });
}
