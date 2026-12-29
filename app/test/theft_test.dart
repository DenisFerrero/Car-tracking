import 'dart:convert';

import 'package:car_tracking/core/format.dart';
import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/screens/devices.dart';
import 'package:car_tracking/screens/notifications.dart';
import 'package:car_tracking/screens/public_link.dart';
import 'package:car_tracking/widgets/licence_plate.dart';
import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

// Stolen car: declared and closed by the owner, its page with route, link and report, the page of
// the link for the police, plate and chassis number

Map<String, dynamic> theftJson([String state = 'waiting']) => {
      'id': 9,
      'startedAt': iso(ago(const Duration(hours: 2))),
      'since': iso(ago(const Duration(hours: 5))),
      'state': state,
    };

Map<String, dynamic> linkJson() => {
      'id': 4,
      'label': 'Carabinieri',
      'expiresAt': iso(DateTime.now().add(const Duration(hours: 70))),
      'createdAt': iso(ago(const Duration(hours: 1))),
      'lastViewedAt': null,
    };

/// The theft of the car 1, kept by the fake backend
class TheftBackend {
  TheftBackend({this.theft, this.plate = 'AB123CD', this.device}) {
    backend
      ..on('GET', '/api/devices', (_) => [viewerDevice(), car()])
      ..on('GET', '/api/devices/1', (_) => car())
      ..on('GET', '/api/devices/1/theft', (_) => state())
      ..on('GET', '/api/devices/1/positions', (_) => {
            'positions': [
              positionJson(age: const Duration(hours: 4), lat: 45.05, lon: 7.65),
              positionJson(age: const Duration(hours: 3), lat: 45.06, lon: 7.66),
            ],
            'truncated': false,
          })
      ..on('POST', '/api/devices/1/theft', (_) {
        theft = theftJson();
        return state();
      })
      ..on('DELETE', '/api/devices/1/theft', (_) {
        theft = null;
        past = [
          {'id': 9, 'startedAt': iso(ago(const Duration(hours: 2))), 'since': iso(ago(const Duration(hours: 5))), 'endedAt': iso(ago(Duration.zero))}
        ];
        return state();
      })
      ..on('PATCH', '/api/devices/1/theft', (_) => state())
      ..on('PATCH', '/api/devices/1', (request) {
        plate = (jsonDecode(request.body) as Map<String, dynamic>)['plate'] as String;
        return {'ok': true};
      })
      ..on('POST', '/api/devices/1/theft/links', (_) {
        links = [linkJson()];
        return {...state(), 'url': 'https://auto.example/#/l/abc', 'expiresAt': linkJson()['expiresAt']};
      })
      ..on('DELETE', '/api/links/4', (_) {
        links = [];
        return {'links': []};
      })
      ..on('GET', '/api/devices/1/theft/9/report', (_) => RawReply(utf8.encode('<!DOCTYPE html>'), {'content-disposition': 'attachment; filename="furto.html"'}))
      ..on('GET', '/api/devices/1/export', (_) => RawReply(utf8.encode('<gpx/>'), {'content-disposition': 'attachment; filename="furto.gpx"'}));
  }

  final backend = fullBackend();
  final Map<String, dynamic>? device;
  Map<String, dynamic>? theft;
  String plate;
  List<Map<String, dynamic>> links = [];
  List<Map<String, dynamic>> past = [];

  Map<String, dynamic> car() => {...(device ?? ownerDevice()), 'theft': ?theft, 'plate': plate, 'vin': ''};
  Map<String, dynamic> state() => {'theft': theft, 'plate': plate, 'vin': '', 'links': links, 'maxLinks': 5, 'past': past};
}

Future<TestApp> open(WidgetTester tester, FakeBackend backend, String location, {Size size = const Size(420, 900)}) async {
  final app = TestApp(backend);
  await app.start(tester, size: size);
  app.go(tester, location);
  await settle(tester);
  return app;
}

void main() {
  setUpAll(initFormats);

  test('texts, icon and page of the car carried away', () {
    final data = NotificationData(device: 'Panda', time: DateTime(2026, 12, 10, 21, 30));
    expect(notificationText(it, 'towed', data), (title: it.kindTowed, body: it.towedBody('Panda', '21:30')));
    expect(kindLabel(en, 'towed'), en.kindTowed);
    final notification = AppNotification.fromJson(notificationJson(1, 'towed'));
    expect(notification.icon, Icons.rv_hookup);
    expect(notificationTarget(notification, owner: true), '/devices/1?tab=0');
  });

  testWidgets('declared from the live map after a confirmation, followed, then found', (tester) async {
    final fake = TheftBackend();
    final app = await open(tester, fake.backend, '/devices/1');
    await tapAndSettle(tester, find.byKey(const Key('theftOpen')));
    expect(find.text(it.theftCalmTitle('Panda')), findsOneWidget);
    expect(find.byType(LicencePlate), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('theftDeclare')));
    await tapAndSettle(tester, find.text(it.cancel));
    expect(fake.backend.calls('/api/devices/1/theft', 'POST'), isEmpty);
    await tapAndSettle(tester, find.byKey(const Key('theftDeclare')));
    await tapAndSettle(tester, find.byKey(const Key('theftConfirm')));
    expect(find.text(it.theftActiveTitle('Panda')), findsOneWidget);
    expect(find.text(it.theftStateWaiting), findsOneWidget);
    expect(find.byType(PolylineLayer), findsOneWidget);

    // The tracker answers, then moves
    fake.theft = theftJson('active');
    app.socket.emit({'type': 'theft', 'deviceId': 1, 'theft': fake.theft});
    await settle(tester);
    expect(find.text(it.theftStateActive), findsOneWidget);
    app.socket.emit({'type': 'position', 'deviceId': 1, 'position': positionJson(age: Duration.zero, lat: 45.2, lon: 7.9)});
    await settle(tester);
    expect(tester.widget<PolylineLayer>(find.byType(PolylineLayer)).polylines.single.points.length, 3);
    // Back after an interruption: read again
    final reads = fake.backend.calls('/api/devices/1/positions').length;
    app.socket.emit({'type': 'hello'});
    await settle(tester);
    app.socket.emit({'type': 'hello'});
    await settle(tester);
    expect(fake.backend.calls('/api/devices/1/positions').length, greaterThan(reads));
    await tester.pump(const Duration(minutes: 1));

    await reveal(tester, find.byKey(const Key('theftFound')));
    await tapAndSettle(tester, find.byKey(const Key('theftFound')));
    expect(find.text(it.theftFoundBody), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('theftConfirm')));
    expect(find.text(it.theftFoundDone), findsOneWidget);
    expect(find.text(it.theftPast), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('theftReport-9')));
    expect(fake.backend.calls('/api/devices/1/theft/9/report').length, 1);
  });

  testWidgets('link for the police, report and route', (tester) async {
    final fake = TheftBackend(theft: theftJson('outdated'));
    await open(tester, fake.backend, '/devices/1/theft', size: const Size(1280, 900));
    expect(find.text(it.theftStateOutdated), findsOneWidget);
    await reveal(tester, find.byKey(const Key('theftLink')));
    await tapAndSettle(tester, find.byKey(const Key('theftLink')));
    expect(find.text(it.liveLinkDuration(72)), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('liveLinkCreate')));
    expect(find.text('https://auto.example/#/l/abc'), findsOneWidget);
    expect(jsonDecode(fake.backend.calls('/api/devices/1/theft/links', 'POST').single.body), {'hours': 72, 'label': ''});
    await tapAndSettle(tester, find.text(it.close));
    expect(find.text('Carabinieri'), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('liveLinkRevoke_4')));
    expect(find.text('Carabinieri'), findsNothing);
    await clearSnackbars(tester);

    await tapAndSettle(tester, find.byKey(const Key('theftReport')));
    expect(fake.backend.calls('/api/devices/1/theft/9/report').single.url.queryParameters['locale'], 'it');
    await tapAndSettle(tester, find.byKey(const Key('theftGpx')));
    expect(fake.backend.calls('/api/devices/1/export').single.url.queryParameters['format'], 'gpx');
  });

  testWidgets('start of the route changed; errors said, nothing lost', (tester) async {
    final fake = TheftBackend(theft: theftJson());
    await open(tester, fake.backend, '/devices/1/theft');
    await reveal(tester, find.byKey(const Key('theftSince')));
    await tapAndSettle(tester, find.byKey(const Key('theftSince')));
    await tapAndSettle(tester, find.text('OK'));
    await tapAndSettle(tester, find.text('OK'));
    expect(jsonDecode(fake.backend.calls('/api/devices/1/theft', 'PATCH').single.body), contains('since'));

    fake.backend
      ..on('PATCH', '/api/devices/1/theft', (_) => Reply.error(400, 'theft_since'))
      ..on('DELETE', '/api/devices/1/theft', (_) => Reply.error(409, 'theft_active'));
    await tapAndSettle(tester, find.byKey(const Key('theftSince')));
    await tapAndSettle(tester, find.text('OK'));
    await tapAndSettle(tester, find.text('OK'));
    expect(find.text(it.errTheftSince), findsOneWidget);
    await clearSnackbars(tester);
    await reveal(tester, find.byKey(const Key('theftFound')));
    await tapAndSettle(tester, find.byKey(const Key('theftFound')));
    await tapAndSettle(tester, find.byKey(const Key('theftConfirm')));
    expect(find.text(it.errTheftActive), findsOneWidget);
    expect(find.byKey(const Key('theftFound')), findsOneWidget);
  });

  testWidgets('not read: said, with a way to try again; the route alone too', (tester) async {
    final fake = TheftBackend(theft: theftJson());
    fake.backend.on('GET', '/api/devices/1/theft', (_) => Reply.error(500, 'x'));
    await open(tester, fake.backend, '/devices/1/theft');
    expect(find.text(it.errGeneric(500)), findsOneWidget);
    fake.backend
      ..on('GET', '/api/devices/1/theft', (_) => fake.state())
      ..on('GET', '/api/devices/1/positions', (_) => Reply.error(400, 'period_too_long'));
    await tapAndSettle(tester, find.text(it.retry));
    expect(find.byKey(const Key('theftStatus')), findsOneWidget);
    expect(find.text(it.errPeriodTooLong), findsOneWidget);
  });

  testWidgets('without a tracker: only the past thefts', (tester) async {
    final fake = TheftBackend(device: {...ownerDevice(), 'kind': 'vehicle'});
    await open(tester, fake.backend, '/devices/1/theft');
    expect(find.text(it.theftNoTracker), findsOneWidget);
    expect(find.byKey(const Key('theftDeclare')), findsNothing);
  });

  testWidgets('plate and chassis number: checked, saved from the settings and from the page', (tester) async {
    final fake = TheftBackend(plate: '');
    final app = await open(tester, fake.backend, '/devices/1?tab=4');
    await reveal(tester, find.byKey(const Key('plateSetting')));
    await tapAndSettle(tester, find.byKey(const Key('plateSetting')));
    await tester.enterText(find.byKey(const Key('plateField')), 'AB<');
    await tester.enterText(find.byKey(const Key('vinField')), '123');
    await tapAndSettle(tester, find.byKey(const Key('plateSave')));
    expect(find.text(it.plateInvalid), findsOneWidget);
    expect(find.text(it.vinInvalid), findsOneWidget);
    await tester.enterText(find.byKey(const Key('plateField')), ' ab123cd');
    await tester.enterText(find.byKey(const Key('vinField')), 'zfa31200000123456');
    await tapAndSettle(tester, find.byKey(const Key('plateSave')));
    expect(jsonDecode(fake.backend.calls('/api/devices/1', 'PATCH').single.body), {'plate': 'AB123CD', 'vin': 'ZFA31200000123456'});
    expect(find.text('AB123CD, ZFA31200000123456'), findsOneWidget);

    fake.plate = '';
    app.go(tester, '/devices/1/theft');
    await settle(tester);
    await tapAndSettle(tester, find.text(it.plateAdd));
    await tapAndSettle(tester, find.text(it.cancel));
    await tapAndSettle(tester, find.byKey(const Key('plate')));
    fake.backend.on('PATCH', '/api/devices/1', (_) => Reply.error(500, 'x'));
    await tapAndSettle(tester, find.byKey(const Key('plateSave')));
    expect(find.text(it.errGeneric(500)), findsOneWidget);
  });

  testWidgets('a stolen car is first in the list and marked on the map', (tester) async {
    final fake = TheftBackend(theft: theftJson('active'));
    final app = await open(tester, fake.backend, '/devices');
    expect(tester.widgetList<DeviceTile>(find.byType(DeviceTile)).first.device.name, 'Panda');
    expect(find.textContaining(it.theftTitle), findsOneWidget);
    app.go(tester, '/');
    await settle(tester);
    expect(find.byKey(const Key('carAlarmHalo')), findsOneWidget);
    fake.theft = null;
    app.socket.emit({'type': 'theft', 'deviceId': 1, 'theft': null});
    await settle(tester);
    expect(find.byKey(const Key('carAlarmHalo')), findsNothing);
    // The live map: open, then declared from another phone
    app.go(tester, '/devices/1');
    await settle(tester);
    fake.theft = theftJson();
    app.socket.emit({'type': 'theft', 'deviceId': 1, 'theft': fake.theft});
    await settle(tester);
    expect(find.text(it.theftOpenActive), findsOneWidget);
    expect(find.text(it.pauseAntitheft), findsNothing);
  });

  testWidgets('page of the link: plate, route, only the new points at the next reads', (tester) async {
    final backend = fullBackend();
    final end = iso(ago(const Duration(minutes: 2)));
    Map<String, dynamic> page(List<Map<String, dynamic>> track) => {
          'name': 'Panda',
          'color': '#E53935',
          'kind': 'tracker',
          'expiresAt': iso(DateTime.now().add(const Duration(hours: 3))),
          'position': {'time': end, 'lat': 45.1, 'lon': 7.7, 'speed': 40},
          'theft': {'plate': 'AB123CD', 'since': iso(ago(const Duration(hours: 1))), 'track': track},
        };
    backend.on('GET', '/api/public/links/tok', (_) => page([
          {'time': iso(ago(const Duration(minutes: 9))), 'lat': 45.0, 'lon': 7.6, 'speed': 40},
          {'time': end, 'lat': 45.1, 'lon': 7.7, 'speed': 40},
        ]));
    await open(tester, backend, '/l/tok');
    expect(find.byKey(const Key('publicLinkStolen')), findsOneWidget);
    expect(find.byType(LicencePlate), findsOneWidget);
    backend.on('GET', '/api/public/links/tok', (_) => page([
          {'time': iso(ago(Duration.zero)), 'lat': 45.2, 'lon': 7.8, 'speed': 40},
        ]));
    await tester.pump(publicLinkRefresh);
    await settle(tester);
    expect(backend.calls('/api/public/links/tok').last.url.queryParameters['after'], end);
    expect(tester.widget<PolylineLayer>(find.byType(PolylineLayer)).polylines.single.points.length, 3);
  });
}
