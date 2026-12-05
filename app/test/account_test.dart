import 'package:car_tracking/screens/admin.dart';
import 'package:car_tracking/screens/auth.dart';
import 'package:car_tracking/screens/server_setup.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

Map<String, dynamic> _session(int id, String? agent, {bool current = false, String client = 'web'}) => {
      'id': id,
      'client': client,
      'user_agent': agent,
      'ip': '10.0.0.$id',
      'last_seen_at': iso(ago(Duration(minutes: id))),
      'current': current,
    };

FakeBackend accountBackend({bool admin = true}) => fullBackend(admin: admin)
  ..on('GET', '/api/account', (_) => {
        'securityUrl': 'https://auth.example.test/settings',
        'sessions': [
          _session(1, 'Mozilla/5.0 (X11; Linux) Chrome/130', current: true),
          _session(2, 'Mozilla/5.0 (Linux; Android 15)', client: 'app'),
          _session(3, 'Mozilla/5.0 (iPhone)'),
          _session(4, 'Mozilla/5.0 Firefox/133'),
          _session(5, 'Mozilla/5.0 Chrome/130 Edg/130'),
          _session(6, 'Mozilla/5.0 (Macintosh) Safari/605'),
          _session(7, 'Dart/3.10 (dart:io)', client: 'app'),
          _session(8, null),
          _session(9, 'curl/8.10 x'),
        ],
      });

Future<TestApp> openAccount(WidgetTester tester, FakeBackend backend, {bool web = true}) async {
  final app = TestApp(backend, web: web, token: web ? null : 'tok');
  await app.start(tester);
  await tapAndSettle(tester, find.text(it.navAccount));
  return app;
}

void main() {
  setUpAll(initFormats);

  group('account', () {
    testWidgets('language, name, sessions, logout', (tester) async {
      final backend = accountBackend();
      final app = await openAccount(tester, backend);
      expect(find.text('Anna'), findsOneWidget);

      await tapAndSettle(tester, find.byKey(const Key('language')));
      await tapAndSettle(tester, find.text('English').last);
      expect(backend.lastBody('/api/account', 'PATCH'), {'locale': 'en'});
      expect(find.text(en.language), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('language')));
      await tapAndSettle(tester, find.text('Italiano').last);
      expect(app.session.language, 'it');

      await tapAndSettle(tester, find.byTooltip(it.editName));
      await tapAndSettle(tester, find.text(it.cancel));
      await tapAndSettle(tester, find.byTooltip(it.editName));
      await tester.enterText(find.byKey(const Key('prompt')), 'Anna Maria');
      await tapAndSettle(tester, find.text(it.ok));
      expect(backend.lastBody('/api/account', 'PATCH'), {'name': 'Anna Maria'});
      expect(find.text('Anna Maria'), findsOneWidget);

      for (final agent in [it.androidApp, 'Chrome${it.thisSession}', 'Android', 'iOS', 'Firefox', 'Edge', 'Safari', it.unknownAgent, 'curl/8.10']) {
        await reveal(tester, find.text(agent));
      }
      backend.on('DELETE', '/api/account/sessions/2', (_) => {'ok': true});
      await tapAndSettle(tester, find.byTooltip(it.disconnect).first);
      expect(backend.calls('/api/account/sessions/2', 'DELETE'), hasLength(1));
      backend.on('POST', '/api/account/sessions/revoke-others', (_) => {'ok': true});
      await tapAndSettle(tester, find.text(it.disconnectOthers));
      expect(find.text(it.sessionsClosed), findsOneWidget);
      expect(find.text(it.serverLabel), findsNothing);

      await tapAndSettle(tester, find.text(it.logout));
      expect(find.byType(LoginScreen), findsOneWidget);
    });

    testWidgets('password and passkeys managed by the login provider', (tester) async {
      final app = await openAccount(tester, accountBackend());
      await reveal(tester, find.text(it.securityAccessSub));
      expect(find.text(it.securityAccessSub), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('securitySettings')));
      expect(app.opened.single, Uri.parse('https://auth.example.test/settings'));
      app.canOpen = false;
      await tapAndSettle(tester, find.byKey(const Key('securitySettings')));
      expect(find.text(it.openFailed), findsOneWidget);
    });

    testWidgets('Android: server, no administration', (tester) async {
      final backend = accountBackend(admin: false)
        ..on('GET', '/api/account', (_) => {'sessions': [_session(1, 'Dart/3.10', current: true, client: 'app')]});
      final app = await openAccount(tester, backend, web: false);
      expect(find.text(it.administration), findsNothing);
      expect(find.text(it.disconnectOthers), findsNothing);

      // No address of the provider: nothing to open
      await tapAndSettle(tester, find.byKey(const Key('securitySettings')));
      expect(app.opened, isEmpty);

      await tapAndSettle(tester, find.text('https://tracking.test'));
      expect(find.byType(ServerSetupScreen), findsOneWidget);
    });

    testWidgets('account that cannot be loaded', (tester) async {
      await openAccount(tester, fullBackend()..on('GET', '/api/account', (_) => Reply.error(500, 'x')));
      expect(find.text(it.errGeneric(500)), findsOneWidget);
    });
  });

  group('recent login', () {
    testWidgets('closing sessions: a new login first when the server asks (Android)', (tester) async {
      var fresh = false;
      final backend = accountBackend()
        ..on('POST', '/api/account/sessions/revoke-others', (_) => fresh ? {'ok': true} : Reply.error(401, 'step_up_required'))
        ..on('DELETE', '/api/account/sessions/2', (_) => Reply.error(401, 'step_up_required'))
        ..on('POST', '/api/auth/oidc/exchange', (_) {
          fresh = true;
          return {'stage': 'full', 'token': 'new'};
        });
      final app = await openAccount(tester, backend, web: false);

      // Not confirmed: nothing closed, no error
      await reveal(tester, find.text(it.activeSessions));
      await tapAndSettle(tester, find.byTooltip(it.disconnect).first);
      expect(find.text(it.reloginBody), findsOneWidget);
      await tapAndSettle(tester, find.text(it.cancel));
      expect(backend.calls('/api/account/sessions/2', 'DELETE'), hasLength(1));
      expect(find.text(it.operationCancelled), findsNothing);

      // Logged in again: closed
      app.browser.answer = (_) => Uri.parse('cartracking://auth?login_code=c1');
      await tapAndSettle(tester, find.text(it.disconnectOthers));
      await tapAndSettle(tester, find.byKey(const Key('relogin')));
      expect(app.browser.opened.last.queryParameters['fresh'], '1');
      expect(backend.calls('/api/account/sessions/revoke-others', 'POST'), hasLength(2));
      expect(find.text(it.sessionsClosed), findsOneWidget);
    });

    testWidgets('administration: a deletion after a new login, confirmed once', (tester) async {
      var fresh = false;
      final backend = accountBackend()
        ..on('GET', '/api/admin/users', (_) => [
              {'id': 1, 'name': 'Anna', 'email': 'anna@example.com', 'isAdmin': true, 'devices': 1},
              {'id': 2, 'name': 'Mario', 'email': 'mario@example.com', 'isAdmin': false, 'devices': 2, 'disabled': false},
            ])
        ..on('GET', '/api/admin/access', (_) => {'usersUrl': null, 'accessGroup': 'a', 'adminGroup': 'b', 'reauthDays': 30})
        ..on('DELETE', '/api/admin/users/2', (_) => fresh ? {'ok': true} : Reply.error(401, 'step_up_required'))
        ..on('POST', '/api/auth/oidc/exchange', (_) {
          fresh = true;
          return {'stage': 'full', 'token': 'new'};
        });
      final app = await openAccount(tester, backend, web: false);
      app.browser.answer = (_) => Uri.parse('cartracking://auth?login_code=c1');
      await tapAndSettle(tester, find.text(it.administration));
      await tapAndSettle(tester, find.byType(PopupMenuButton<String>).first);
      await tapAndSettle(tester, find.text(it.delete).last);
      await tapAndSettle(tester, find.widgetWithText(FilledButton, it.delete));
      await tapAndSettle(tester, find.byKey(const Key('relogin')));
      expect(backend.calls('/api/admin/users/2', 'DELETE'), hasLength(2));
      expect(find.text(it.deleteUserTitle('Mario')), findsNothing);
    });
  });

  group('administration', () {
    FakeBackend adminBackend() => accountBackend()
      ..on('GET', '/api/admin/users', (_) => [
            {'id': 1, 'name': 'Anna', 'email': 'anna@example.com', 'isAdmin': true, 'devices': 1, 'lastLoginAt': iso(ago(const Duration(minutes: 3)))},
            {'id': 2, 'name': 'Mario', 'email': 'mario@example.com', 'isAdmin': false, 'devices': 2, 'disabled': false},
            {'id': 3, 'name': 'Sara', 'email': 'sara@example.com', 'isAdmin': true, 'devices': 0, 'disabled': true},
          ])
      ..on('GET', '/api/admin/access', (_) => {'usersUrl': 'https://users.example.test', 'accessGroup': 'car-tracking', 'adminGroup': 'car-tracking-admin', 'reauthDays': 30})
      ..on('PATCH', '/api/admin/users/2', (_) => {'ok': true})
      ..on('PATCH', '/api/admin/users/3', (_) => {'ok': true})
      ..on('DELETE', '/api/admin/users/2', (_) => {'ok': true});

    Future<(TestApp, FakeBackend)> openAdmin(WidgetTester tester, [FakeBackend? custom]) async {
      final backend = custom ?? adminBackend();
      final app = await openAccount(tester, backend);
      await tapAndSettle(tester, find.text(it.administration));
      expect(find.byType(AdminScreen), findsOneWidget);
      return (app, backend);
    }

    Future<void> menu(WidgetTester tester, int index, String action) async {
      await tapAndSettle(tester, find.byType(PopupMenuButton<String>).at(index));
      await tapAndSettle(tester, find.text(action).last);
    }

    testWidgets('users: block, unblock, delete', (tester) async {
      final (_, backend) = await openAdmin(tester);
      expect(find.text('Anna (${it.you})'), findsOneWidget);
      expect(find.textContaining(it.lastLogin('').trim()), findsOneWidget);
      await reveal(tester, find.byIcon(Icons.block));
      expect(find.byIcon(Icons.block), findsOneWidget);

      await menu(tester, 0, it.blockUser);
      expect(backend.lastBody('/api/admin/users/2', 'PATCH'), {'disabled': true});
      await menu(tester, 1, it.unblockUser);
      expect(backend.lastBody('/api/admin/users/3', 'PATCH'), {'disabled': false});

      await menu(tester, 0, it.delete);
      expect(find.text(it.deleteUserTitle('Mario')), findsOneWidget);
      await tapAndSettle(tester, find.text(it.cancel));
      expect(backend.calls('/api/admin/users/2', 'DELETE'), isEmpty);
      await menu(tester, 0, it.delete);
      await tapAndSettle(tester, find.widgetWithText(FilledButton, it.delete));
      expect(backend.calls('/api/admin/users/2', 'DELETE'), hasLength(1));

      backend.on('PATCH', '/api/admin/users/2', (_) => Reply.error(400, 'self'));
      await menu(tester, 0, it.blockUser);
      expect(find.text(it.errSelf), findsOneWidget);
    });

    testWidgets('access managed in lldap', (tester) async {
      final (app, _) = await openAdmin(tester);
      expect(find.text(it.accessManagedHint('car-tracking', 'car-tracking-admin', 30)), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('accessCard')));
      expect(app.opened.single, Uri.parse('https://users.example.test'));
    });

    testWidgets('lists that cannot be loaded, no address of the users', (tester) async {
      final backend = adminBackend()
        ..on('GET', '/api/admin/users', (_) => Reply.error(403, 'forbidden'))
        ..on('GET', '/api/admin/access', (_) => {'usersUrl': null, 'accessGroup': 'a', 'adminGroup': 'b', 'reauthDays': 7});
      final (app, _) = await openAdmin(tester, backend);
      expect(find.text(it.errForbidden), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('accessCard')));
      expect(app.opened, isEmpty);
    });
  });
}
