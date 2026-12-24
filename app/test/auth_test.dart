import 'package:car_tracking/core/api.dart';
import 'package:car_tracking/core/login_browser.dart';
import 'package:car_tracking/screens/auth.dart';
import 'package:car_tracking/screens/map_overview.dart';
import 'package:car_tracking/screens/server_setup.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

/// Backend whose session becomes complete when the one-time code of the login is exchanged
class AuthBackend {
  AuthBackend([this.stage = 'none']) {
    backend.on('GET', '/api/auth/session', (_) => {'stage': stage, 'user': stage == 'full' ? userJson() : null});
    backend.on('POST', '/api/auth/oidc/exchange', (request) {
      if (used) return Reply.error(401, 'invalid_login');
      used = true;
      stage = 'full';
      return {'stage': 'full', if (backend.lastBody('/api/auth/oidc/exchange')['client'] == 'app') 'token': 'app-token'};
    });
  }

  String stage;
  bool used = false;
  final backend = fullBackend();
}

void main() {
  setUpAll(initFormats);

  testWidgets('mobile: platform address, then login and change of server', (tester) async {
    final auth = AuthBackend();
    final app = TestApp(auth.backend, web: false, server: '');
    await app.start(tester);
    expect(find.byType(ServerSetupScreen), findsOneWidget);

    auth.backend.offline = true;
    await tester.enterText(find.byKey(const Key('server')), 'tracking.test');
    await tapAndSettle(tester, find.text(it.continueLabel));
    expect(find.text(it.serverUnreachable), findsOneWidget);

    auth.backend.offline = false;
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await settle(tester);
    expect(find.byType(LoginScreen), findsOneWidget);
    expect(find.text('Tracker'), findsOneWidget);
    expect(find.text(it.loginHint), findsOneWidget);

    await tapAndSettle(tester, find.text(it.serverChange('tracking.test')));
    expect(find.byType(ServerSetupScreen), findsOneWidget);
  });

  testWidgets('mobile: an address without encryption is asked first', (tester) async {
    final app = TestApp(AuthBackend().backend, web: false, server: '');
    await app.start(tester);
    await tester.enterText(find.byKey(const Key('server')), ' HTTP://tracking.test');
    await tapAndSettle(tester, find.text(it.continueLabel));
    expect(find.text(it.serverUnencryptedTitle), findsOneWidget);
    await tapAndSettle(tester, find.text(it.cancel));
    expect(app.backend.requests, isEmpty);
    expect(find.byType(ServerSetupScreen), findsOneWidget);
    await tester.enterText(find.byKey(const Key('server')), 'http://tracking.test');
    await tapAndSettle(tester, find.text(it.continueLabel));
    await tapAndSettle(tester, find.byKey(const Key('unencrypted')));
    expect(find.byType(LoginScreen), findsOneWidget);
    expect(app.api.baseUrl, 'http://tracking.test');
  });

  testWidgets('start without network: no login asked, back in by itself or with the button', (tester) async {
    final auth = AuthBackend('full');
    auth.backend.offline = true;
    final app = TestApp(auth.backend, web: false, token: 'saved');
    await app.start(tester);
    expect(find.byType(OfflineScreen), findsOneWidget);
    expect(find.byType(LoginScreen), findsNothing);

    // Still offline: the button leaves the page there
    await tapAndSettle(tester, find.byKey(const Key('retryServer')));
    expect(find.byType(OfflineScreen), findsOneWidget);

    auth.backend.offline = false;
    await tester.pump(const Duration(minutes: 1));
    await settle(tester);
    expect(app.store.value, 'saved');
    expect(app.session.loggedIn, isTrue);
    expect(find.byType(MapOverviewScreen), findsOneWidget);
  });

  testWidgets('page of a Wi-Fi network instead of the server: unreachable, the server can be changed', (tester) async {
    final auth = AuthBackend('full');
    auth.backend.on('GET', '/api/config', (_) => RawReply('<html>portal</html>'.codeUnits, {'content-type': 'text/html'}));
    final app = TestApp(auth.backend, web: false, token: 'saved');
    await app.start(tester);
    expect(find.byType(OfflineScreen), findsOneWidget);
    await tapAndSettle(tester, find.text(it.serverChange('tracking.test')));
    expect(find.byType(ServerSetupScreen), findsOneWidget);
    expect(app.session.unreachable, isFalse);
  });

  testWidgets('session refused at the start: the login, not the offline page', (tester) async {
    final auth = AuthBackend();
    auth.backend.on('GET', '/api/auth/session', (_) => Reply.error(401, 'unauthorized'));
    final app = TestApp(auth.backend, web: false, token: 'old');
    await app.start(tester);
    expect(find.byType(LoginScreen), findsOneWidget);
  });

  testWidgets('mobile: closed tab, refused user, then login with the token', (tester) async {
    final auth = AuthBackend();
    final app = TestApp(auth.backend, web: false);
    await app.start(tester);

    app.browser.answer = (_) => null;
    await tapAndSettle(tester, find.byKey(const Key('login')));
    expect(find.text(it.loginCancelled), findsOneWidget);

    app.browser.answer = (_) => Uri.parse('cartracking://auth?login_error=unauthorized');
    await tapAndSettle(tester, find.byKey(const Key('login')));
    expect(find.text(it.loginErrUnauthorized), findsOneWidget);
    expect(auth.backend.calls('/api/auth/oidc/exchange'), isEmpty);

    app.browser.answer = (_) => Uri.parse('cartracking://auth?login_code=c1');
    await tapAndSettle(tester, find.byKey(const Key('login')));
    expect(find.byType(MapOverviewScreen), findsOneWidget);
    expect(app.live.active, isTrue);
    expect(app.store.value, 'app-token');

    // The start of the login: the app, its challenge, no return route
    final start = app.browser.opened.last;
    expect(start.path, '/api/auth/oidc/start');
    expect(start.queryParameters['target'], 'app');
    expect(start.queryParameters.containsKey('return'), isFalse);
    final body = auth.backend.lastBody('/api/auth/oidc/exchange');
    expect(body['code'], 'c1');
    expect(challengeOf(body['verifier'] as String), start.queryParameters['challenge']);
  });

  testWidgets('mobile: code already used, unreachable backend', (tester) async {
    final auth = AuthBackend()..used = true;
    final app = TestApp(auth.backend, web: false);
    await app.start(tester);
    await tapAndSettle(tester, find.byKey(const Key('login')));
    expect(find.text(it.loginErrExpired), findsOneWidget);

    auth.backend.on('POST', '/api/auth/oidc/exchange', (_) => Reply.error(429, 'rate_limited'));
    await tapAndSettle(tester, find.byKey(const Key('login')));
    expect(find.text(it.errRateLimited), findsOneWidget);

    app.browser.answer = (_) => throw StateError('no browser');
    await tapAndSettle(tester, find.byKey(const Key('login')));
    expect(find.text(it.loginErrFailed), findsOneWidget);
    expect(find.byType(LoginScreen), findsOneWidget);
  });

  testWidgets('web: the page leaves, comes back with the code, a reload keeps the session', (tester) async {
    final auth = AuthBackend();
    final browser = FakeLoginBrowser()..answer = (_) => null;
    final first = TestApp(auth.backend, browser: browser);
    await first.start(tester);
    first.go(tester, '/notifications');
    await settle(tester);
    expect(find.byType(LoginScreen), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('login')));
    // Nothing to show: the page is leaving for the provider
    expect(find.byType(LoginScreen), findsOneWidget);
    expect(find.text(it.loginCancelled), findsNothing);
    final start = browser.opened.single;
    expect(start.queryParameters['target'], 'web');
    expect(start.queryParameters['return'], '/notifications');
    expect(start.queryParameters.containsKey('fresh'), isFalse);

    // The app starts again on the return address: the verifier was kept by the tab
    browser.pendingReturn = Uri.parse('https://tracking.test/?login_code=c1#/notifications');
    // A new page: nothing of the previous app stays
    await tester.pumpWidget(const SizedBox());
    final second = TestApp(auth.backend, browser: browser);
    await second.start(tester);
    expect(auth.backend.lastBody('/api/auth/oidc/exchange')['client'], 'web');
    expect(second.store.value, isNull);
    expect(second.session.loggedIn, isTrue);
    expect(find.byType(LoginScreen), findsNothing);

    // Reload: the code is gone from the address, the cookie session is still there
    await tester.pumpWidget(const SizedBox());
    final third = TestApp(auth.backend, browser: browser);
    await third.start(tester);
    expect(auth.backend.calls('/api/auth/oidc/exchange'), hasLength(1));
    expect(third.session.loggedIn, isTrue);
    expect(third.session.loginError, isNull);
  });

  testWidgets('web: return with an error or without the verifier', (tester) async {
    final auth = AuthBackend();
    final browser = FakeLoginBrowser()..pendingReturn = Uri.parse('https://tracking.test/?login_error=disabled#/');
    final app = TestApp(auth.backend, browser: browser);
    await app.start(tester);
    expect(find.text(it.loginErrDisabled), findsOneWidget);

    // Another tab: the code comes without the verifier of this one
    browser.pendingReturn = Uri.parse('https://tracking.test/?login_code=c1#/');
    await tester.pumpWidget(const SizedBox());
    final other = TestApp(auth.backend, browser: browser);
    await other.start(tester);
    expect(find.text(it.loginErrExpired), findsOneWidget);
    expect(auth.backend.calls('/api/auth/oidc/exchange'), isEmpty);
  });

  testWidgets('session ended on the server: back to the login with the reason, by a call or by the channel', (tester) async {
    final auth = AuthBackend('full');
    final app = TestApp(auth.backend);
    await app.start(tester);
    expect(find.byType(MapOverviewScreen), findsOneWidget);
    // A login to confirm is not the end of the session
    auth.backend.on('GET', '/api/account/export', (_) => Reply.error(401, 'step_up_required'));
    await expectLater(app.api.get('/api/account/export'), throwsA(isA<ApiException>()));
    await settle(tester);
    expect(app.session.loggedIn, isTrue);

    // Blocked, or closed from another device: the next call is refused
    auth.stage = 'none';
    auth.backend.on('GET', '/api/devices', (_) => Reply.error(401, 'unauthorized'));
    await expectLater(app.api.get('/api/devices'), throwsA(isA<ApiException>()));
    await settle(tester);
    expect(find.byType(LoginScreen), findsOneWidget);
    expect(find.text(it.loginErrEnded), findsOneWidget);
    expect(app.live.active, isFalse);

    // The realtime channel closed by the server for the session (4001), even without calls
    await tester.pumpWidget(const SizedBox());
    final channel = AuthBackend('full');
    final other = TestApp(channel.backend);
    await other.start(tester);
    expect(other.session.loggedIn, isTrue);
    channel.stage = 'none';
    await other.socket.drop(4001);
    await settle(tester);
    expect(find.text(it.loginErrEnded), findsOneWidget);
    await tester.pump(const Duration(seconds: 30));
    expect(other.sockets, hasLength(1));
  });

  test('texts of the failures', () {
    for (final (code, text) in [
      ('unauthorized', it.loginErrUnauthorized),
      ('ended', it.loginErrEnded),
      ('disabled', it.loginErrDisabled),
      ('expired', it.loginErrExpired),
      ('unavailable', it.loginErrUnavailable),
      ('cancelled', it.loginCancelled),
      ('failed', it.loginErrFailed),
      ('other', it.loginErrFailed),
    ]) {
      expect(loginErrorText(it, code), text);
    }
  });

  test('return address cleaned, verifier and challenge', () {
    expect(withoutLoginReturn(Uri.parse('https://t.test/app/?login_code=a&x=1&x=2&login_error=b#/devices/1?tab=2')).toString(),
        'https://t.test/app/?x=1&x=2#/devices/1?tab=2');
    expect(withoutLoginReturn(Uri.parse('https://t.test/?login_code=a')).toString(), 'https://t.test/');
    expect(withoutLoginReturn(Uri.parse('http://localhost:4000/?a=b%20c')).toString(), 'http://localhost:4000/?a=b+c');
    final verifier = newVerifier();
    expect(verifier, hasLength(43));
    expect(verifier, isNot(newVerifier()));
    // RFC 7636, appendix B
    expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
}
