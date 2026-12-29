import 'package:car_tracking/core/format.dart';
import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/core/push.dart';
import 'package:car_tracking/screens/devices.dart';
import 'package:car_tracking/screens/notifications.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

// Alarms that wait for an answer: "seen it" on the live map and on the alarm screen, who is told
// when nobody answers, the places where the tracker loses the network

Map<String, dynamic> incidentJson({int id = 7, String kind = 'power_lost', bool told = false}) =>
    {'id': id, 'kind': kind, 'since': iso(ago(const Duration(minutes: 5))), 'at': iso(DateTime(2026, 12, 10, 21, 30)), 'contactTold': told};

FakeBackend alarmed(Map<String, dynamic>? incident) => fullBackend()
  ..on('GET', '/api/devices', (_) => [viewerDevice(), {...ownerDevice(), 'incident': incident}])
  ..on('GET', '/api/devices/1', (_) => {...ownerDevice(), 'incident': incident})
  ..on('POST', '/api/alarms/7/seen', (_) => {'ok': true, 'closed': true, 'by': 'Anna'});

Future<TestApp> open(WidgetTester tester, FakeBackend backend, String location, {FakePushDevice? push}) async {
  final app = TestApp(backend, pushDevice: push);
  await app.start(tester);
  app.go(tester, location);
  await settle(tester);
  return app;
}

void main() {
  setUpAll(initFormats);

  test('texts of the notifications, pages and messages', () {
    NotificationData data({String? after, String? alarm}) =>
        NotificationData(device: 'Panda', time: DateTime(2026, 12, 10, 21, 30), after: after, by: 'Anna', alarm: alarm);
    expect(notificationText(it, 'silence', data(after: 'alarm')).title, it.silenceAlarmTitle);
    expect(notificationText(it, 'silence', data(after: 'trip')).title, it.silenceTripTitle);
    expect(notificationText(it, 'alarm_contact', data(alarm: 'crash')),
        (title: 'Anna non risponde a un allarme', body: 'Panda, possibile incidente, ore 21:30: controlla tu'));
    expect(notificationText(en, 'alarm_seen', data(alarm: 'power_lost')).title, 'Anna has seen the alarm');
    expect(kindLabel(it, 'silence'), it.kindSilence);
    for (final kind in ['silence', 'alarm_seen']) {
      expect(notificationTarget(AppNotification.fromJson(notificationJson(1, kind)), owner: true), '/devices/1?tab=0');
    }
    expect({for (final kind in ['silence', 'alarm_contact', 'alarm_seen']) AppNotification.fromJson(notificationJson(1, kind)).icon}.length, 3);

    final message = PushMessage.fromJson({'id': 0, 'kind': 'alarm_dismiss', 'deviceId': 1, 'incident': 7, 'ids': [4, 5]});
    expect([message.incident, message.ids], [7, [4, 5]]);
    const call = CarAlarmCall(deviceId: 1, title: 'T', body: 'B', route: '/r', incident: 7);
    expect(CarAlarmCall.fromPayload(call.payload)!.incident, 7);
  });

  group('live map', () {
    testWidgets('an alarm that waits: seen, or already seen by somebody else', (tester) async {
      final backend = alarmed(incidentJson(told: true));
      final app = await open(tester, backend, '/devices/1');
      expect(find.text(it.incidentAt(it.kindPowerLost, '21:30')), findsOneWidget);
      expect(find.text(it.incidentContactTold), findsOneWidget);
      expect(find.byKey(const Key('quietHere')), findsNothing);
      await tapAndSettle(tester, find.byKey(const Key('incidentSeen')));
      expect(backend.calls('/api/alarms/7/seen', 'POST').length, 1);
      expect(find.text(it.alarmSeenDone), findsOneWidget);
      expect(find.byKey(const Key('carAlarmBanner')), findsNothing);

      // A new one in realtime, answered meanwhile by the contact
      await clearSnackbars(tester);
      backend
        ..on('GET', '/api/devices/1', (_) => {...ownerDevice(), 'incident': incidentJson()})
        ..on('POST', '/api/alarms/7/seen', (_) => {'ok': true, 'closed': false, 'by': 'Luca'});
      app.socket.emit({'type': 'incident', 'deviceId': 1, 'id': 7, 'incident': incidentJson()});
      await settle(tester);
      await tapAndSettle(tester, find.byKey(const Key('incidentSeen')));
      expect(find.text(it.alarmSeenBefore('Luca')), findsOneWidget);
    });

    testWidgets('not sent: said, and the alarm stays; seen on another phone it goes', (tester) async {
      final backend = alarmed(incidentJson())..on('POST', '/api/alarms/7/seen', (_) => Reply.error(500, 'x'));
      final app = await open(tester, backend, '/devices/1');
      await tapAndSettle(tester, find.byKey(const Key('incidentSeen')));
      expect(find.text(it.errGeneric(500)), findsOneWidget);
      expect(find.byKey(const Key('carAlarmBanner')), findsOneWidget);
      backend.on('GET', '/api/devices/1', (_) => ownerDevice());
      app.socket.emit({'type': 'incident', 'deviceId': 1, 'id': 7, 'incident': null});
      await settle(tester);
      expect(find.byKey(const Key('carAlarmBanner')), findsNothing);
    });

    testWidgets('a silence in the garage: it is normal here', (tester) async {
      final backend = alarmed(incidentJson(kind: 'silence'))..on('POST', '/api/devices/1/quiet-places', (_) => {'places': []});
      await open(tester, backend, '/devices/1');
      await tapAndSettle(tester, find.byKey(const Key('quietHere')));
      expect(backend.calls('/api/devices/1/quiet-places', 'POST').length, 1);
      expect(find.text(it.quietHereDone), findsOneWidget);
      expect(find.byKey(const Key('carAlarmBanner')), findsNothing);
    });

    testWidgets('the person told in place of the owner: who did not answer, only "seen it"', (tester) async {
      final backend = fullBackend()
        ..on('GET', '/api/devices/2', (_) => {...viewerDevice(), 'incident': incidentJson(told: true)})
        ..on('POST', '/api/alarms/7/seen', (_) => {'ok': true, 'closed': true, 'by': 'Anna'});
      await open(tester, backend, '/devices/2');
      expect(find.text(it.incidentOwnerSilent('Mario')), findsOneWidget);
      expect(find.byKey(const Key('carAlarmFollowLive')), findsNothing);
      await tapAndSettle(tester, find.byKey(const Key('incidentSeen')));
      expect(find.byKey(const Key('carAlarmBanner')), findsNothing);
    });

    testWidgets('first in the list and marked on the map', (tester) async {
      final app = await open(tester, alarmed(incidentJson(kind: 'tilt')), '/devices');
      expect(tester.widgetList<DeviceTile>(find.byType(DeviceTile)).first.device.name, 'Panda');
      expect(find.textContaining(it.incidentAt(it.kindTilt, '21:30')), findsOneWidget);
      app.go(tester, '/');
      await settle(tester);
      expect(find.byKey(const Key('carAlarmHalo')), findsOneWidget);
      app.backend.on('GET', '/api/devices', (_) => [viewerDevice(), ownerDevice()]);
      app.socket.emit({'type': 'incident', 'deviceId': 1, 'id': 7, 'incident': null});
      await settle(tester);
      expect(find.byKey(const Key('carAlarmHalo')), findsNothing);
    });
  });

  testWidgets('alarm screen: seen answers for everybody; not sent, the live map; seen elsewhere, closed', (tester) async {
    const call = CarAlarmCall(deviceId: 1, title: 'Antifurto', body: 'Panda, ore 21:30', route: '/devices/1?tab=0', incident: 7);
    final push = FakePushDevice();
    final backend = alarmed(null)..on('PUT', '/api/account/push', (_) => {'ok': true});
    final app = await open(tester, backend, '/', push: push);
    push.call(call);
    await settle(tester, 3);
    await tester.tap(find.byKey(const Key('carAlarmSeen')));
    await settle(tester, 3);
    expect(find.byKey(const Key('carAlarmScreen')), findsNothing);
    expect([push.silenced, backend.calls('/api/alarms/7/seen', 'POST').length], [[1], 1]);

    // Another alarm of the car seen: this one stays
    push.call(call);
    await settle(tester, 3);
    app.socket.emit({'type': 'incident', 'deviceId': 1, 'id': 6, 'incident': null});
    await settle(tester, 3);
    expect(find.byKey(const Key('carAlarmScreen')), findsOneWidget);
    app.socket.emit({'type': 'incident', 'deviceId': 1, 'id': 7, 'incident': null});
    await settle(tester, 3);
    expect(find.byKey(const Key('carAlarmScreen')), findsNothing);

    // Followed: an answer as well
    push.call(call);
    await settle(tester, 3);
    await tester.tap(find.byKey(const Key('carAlarmFollow')));
    await settle(tester);
    expect(backend.calls('/api/alarms/7/seen', 'POST').length, 2);

    app.go(tester, '/');
    await settle(tester);
    backend.on('POST', '/api/alarms/7/seen', (_) => Reply.error(500, 'x'));
    push.call(call);
    await settle(tester, 3);
    await tester.tap(find.byKey(const Key('carAlarmSeen')));
    await settle(tester);
    expect(find.text(it.tabLive), findsOneWidget);
  });

  group('settings', () {
    testWidgets('told again, the person to tell, the motion', (tester) async {
      final settings = <String, dynamic>{'repeat': true, 'motion': false, 'contactId': null};
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/alarm-followup', (_) => settings)
        ..on('PATCH', '/api/devices/1/alarm-followup', (_) => settings);
      await open(tester, backend, '/devices/1?tab=4');
      const path = '/api/devices/1/alarm-followup';
      await reveal(tester, find.byKey(const Key('followupMotion')));
      await tapAndSettle(tester, find.byKey(const Key('followupMotion')));
      expect(backend.lastBody(path, 'PATCH'), {'motion': true});
      await tapAndSettle(tester, find.byKey(const Key('followupRepeat')));
      expect(backend.lastBody(path, 'PATCH'), {'repeat': false});

      expect(find.text(it.followupNobody), findsOneWidget);
      settings['contactId'] = 5;
      await tapAndSettle(tester, find.byKey(const Key('followupContact')));
      await tapAndSettle(tester, find.byKey(const Key('contact-5')));
      expect(backend.lastBody(path, 'PATCH'), {'contactId': 5});
      expect(find.descendant(of: find.byKey(const Key('followupContact')), matching: find.text('Luca')), findsOneWidget);
      // The same again: nothing to send; an error is said
      final sent = backend.calls(path, 'PATCH').length;
      await tapAndSettle(tester, find.byKey(const Key('followupContact')));
      await tapAndSettle(tester, find.byKey(const Key('contact-5')));
      expect(backend.calls(path, 'PATCH').length, sent);
      backend.on('PATCH', path, (_) => Reply.error(400, 'not_a_viewer'));
      await tapAndSettle(tester, find.byKey(const Key('followupContact')));
      await tapAndSettle(tester, find.byKey(const Key('contact-null')));
      expect(find.text(it.errNotAViewer), findsOneWidget);
    });

    testWidgets('places without network: listed, deleted; nobody to choose without shares', (tester) async {
      var places = [
        {'id': 3, 'lat': 45.07, 'lon': 7.68, 'learned': true, 'createdAt': iso(DateTime(2026, 12, 10))},
        {'id': 4, 'lat': 45.1, 'lon': 7.7, 'learned': false, 'createdAt': iso(DateTime(2026, 12, 11))},
      ];
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/shares', (_) => [])
        ..on('GET', '/api/devices/1/quiet-places', (_) => {'places': places})
        ..on('DELETE', '/api/devices/1/quiet-places/3', (_) {
          places = places.sublist(1);
          return {'places': places};
        });
      await open(tester, backend, '/devices/1?tab=4');
      await reveal(tester, find.text('45.0700, 7.6800'));
      expect(find.text(it.followupNoViewers), findsOneWidget);
      expect(find.text(it.quietChosen('11 dic 2026 00:00')), findsOneWidget);
      await tapAndSettle(tester, find.byTooltip(it.delete).first);
      expect(find.text('45.0700, 7.6800'), findsNothing);
      expect(find.text('45.1000, 7.7000'), findsOneWidget);
    });

    testWidgets('settings not read: said', (tester) async {
      await open(tester, fullBackend()..on('GET', '/api/devices/1/alarm-followup', (_) => Reply.error(500, 'x')), '/devices/1?tab=4');
      await reveal(tester, find.text(it.followupSection));
      expect(find.text(it.errGeneric(500)), findsWidgets);
    });
  });
}
