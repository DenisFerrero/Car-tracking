import 'package:car_tracking/core/format.dart';
import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/core/push.dart';
import 'package:car_tracking/screens/car_alarm_screen.dart';
import 'package:car_tracking/screens/dashboards/catalog.dart';
import 'package:car_tracking/screens/devices.dart';
import 'package:car_tracking/screens/notifications.dart';
import 'package:car_tracking/widgets/track_layers.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

// Car's own anti-theft wired to the tracker: never paused, the owner always notified (a call
// on Android), the viewers by their choice

/// The tracker of the owner with the input, an alarm in progress or not
Map<String, dynamic> wiredDevice({bool sounding = false}) => {
      ...ownerDevice(),
      'lastPosition': positionJson(events: 0x11),
      'carAlarmInput': true,
      'carAlarmSince': sounding ? iso(ago(const Duration(minutes: 3))) : null,
      'carAlarms': {'last30Days': 2, 'last': iso(DateTime(2026, 12, 10, 21, 30))},
    };

Map<String, dynamic> wiredViewer({bool notify = true}) => {...viewerDevice(), 'carAlarmInput': true, 'carAlarmSince': null, 'carAlarmNotify': notify};

FakeBackend wiredBackend({bool sounding = false}) => fullBackend()
  ..on('GET', '/api/devices', (_) => [viewerDevice(), wiredDevice(sounding: sounding)])
  ..on('GET', '/api/devices/1', (_) => wiredDevice(sounding: sounding))
  ..on('GET', '/api/devices/2', (_) => wiredViewer())
  ..on('PATCH', '/api/devices/2/alerts', (_) => {'stopAlertHours': null, 'carAlarmNotify': false});

Future<TestApp> open(WidgetTester tester, FakeBackend backend, String location, {FakePushDevice? push}) async {
  final app = TestApp(backend, pushDevice: push);
  await app.start(tester);
  app.go(tester, location);
  await settle(tester);
  return app;
}

const _call = CarAlarmCall(deviceId: 1, title: 'Antifurto dell\'auto in allarme', body: 'Panda, ore 21:30', route: '/devices/1?tab=0');

void main() {
  setUpAll(initFormats);

  group('messages', () {
    test('the call of the owner travels in the payload of its notification', () {
      final call = PushMessage.fromJson(
          {'id': 9, 'kind': 'car_alarm', 'channel': 'car_alarm', 'title': 'T', 'body': 'B', 'route': '/devices/1?tab=0', 'deviceId': 1, 'call': true}).carAlarmCall!;
      expect([call.deviceId, call.title, call.body, call.route], [1, 'T', 'B', '/devices/1?tab=0']);
      final back = CarAlarmCall.fromPayload(call.payload)!;
      expect([back.deviceId, back.title, back.body, back.route], [1, 'T', 'B', '/devices/1?tab=0']);
      // Not a call: the viewers, the end, the other notifications, older servers
      expect(PushMessage.fromJson({'id': 1, 'kind': 'car_alarm', 'deviceId': 1}).carAlarmCall, isNull);
      expect(PushMessage.fromJson({'id': 1, 'kind': 'car_alarm_end', 'deviceId': 1, 'call': true}).carAlarmCall, isNull);
      expect(PushMessage.fromJson({'id': 1, 'kind': 'car_alarm', 'call': true}).carAlarmCall, isNull);
      expect(CarAlarmCall.fromPayload('/devices/1?tab=0'), isNull);
      expect(CarAlarmCall.fromPayload('call:{"deviceId":"x"}'), isNull);
    });

    test('an old car alarm, or one already over, does not ring', () {
      final at = DateTime.utc(2026, 12, 24, 10);
      final start = PushMessage.fromJson({
        'id': 9, 'kind': 'car_alarm', 'channel': 'car_alarm', 'title': 'T', 'body': 'B', 'route': '/r', 'deviceId': 1, 'call': true, 'at': at.toIso8601String(),
      });
      PushMessage after(Duration delay, [DateTime? ended]) => start.heard(ended: ended, now: at.add(delay));
      expect(after(const Duration(minutes: 9)).carAlarmCall, isNotNull);
      expect(after(const Duration(minutes: 1), at.subtract(const Duration(hours: 1))).channel, 'car_alarm');
      for (final quiet in [after(const Duration(minutes: 10)), after(const Duration(minutes: 1), at.add(const Duration(seconds: 20)))]) {
        expect([quiet.channel, quiet.carAlarmCall, quiet.id, quiet.title, quiet.body, quiet.route, quiet.deviceId], ['alarm', null, 9, 'T', 'B', '/r', 1]);
      }
      // An older server doesn't say when; the other notifications don't change
      final unknown = PushMessage.fromJson({'id': 1, 'kind': 'car_alarm', 'channel': 'car_alarm', 'deviceId': 1, 'call': true});
      expect(unknown.heard(ended: DateTime.now()), same(unknown));
      final end = PushMessage.fromJson({'id': 1, 'kind': 'car_alarm_end', 'channel': 'info', 'deviceId': 1, 'at': at.toIso8601String()});
      expect(end.heard(), same(end));
    });

    test('no calls without push notifications', () async {
      final device = NoPushDevice();
      expect(device.fullScreenAlarms, isFalse);
      expect(await device.calls.isEmpty, isTrue);
      await device.silenceCarAlarm(_call);
      await device.overLockScreen(true);
      await device.allowFullScreen();
    });

    test('labels, icons, catalog', () {
      expect(eventLabels(it, TrackEvents.carAlarm | TrackEvents.carAlarmEnd), [it.eventCarAlarm, it.eventCarAlarmEnd]);
      expect([kindLabel(it, 'car_alarm'), kindLabel(it, 'car_alarm_end')], [it.kindCarAlarm, it.kindCarAlarmEnd]);
      expect(eventIcon(Position(time: DateTime.now(), events: TrackEvents.carAlarm | TrackEvents.motion)), Icons.campaign);
      expect(eventIcon(Position(time: DateTime.now(), events: TrackEvents.motion)), Icons.warning_amber);
      expect(eventIcon(Position(time: DateTime.now())), Icons.local_parking);
      final metric = metrics.firstWhere((m) => m.key == 'carAlarms');
      expect([metric.label(it), metric.kinds], [it.mCarAlarms, {'tracker'}]);
      final device = Device.fromJson(wiredDevice());
      expect([device.carAlarmInput, device.carAlarmActive, device.carAlarms!.last30Days], [true, false, 2]);
      device.applyCarAlarm({'since': iso(DateTime.now())});
      expect(device.carAlarmActive, isTrue);
      expect(Device.fromJson(ownerDevice()).carAlarmInput, isFalse);
    });
  });

  group('owner', () {
    testWidgets('live: the banner while it sounds, follow live, the end and a new alarm in realtime', (tester) async {
      final backend = wiredBackend(sounding: true);
      final app = await open(tester, backend, '/devices/1');
      expect(find.byKey(const Key('carAlarmBanner')), findsOneWidget);
      expect(find.text(it.eventCarAlarm), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('carAlarmFollowLive')));
      expect(backend.lastBody('/api/devices/1/commands'), {'type': 'live', 'seconds': 1800});

      // The event reloads the device: the server already has the new state
      backend.on('GET', '/api/devices/1', (_) => wiredDevice());
      app.socket.emit({'type': 'car_alarm', 'deviceId': 1, 'since': null});
      await settle(tester);
      expect(find.byKey(const Key('carAlarmBanner')), findsNothing);
      backend.on('GET', '/api/devices/1', (_) => wiredDevice(sounding: true));
      app.socket.emit({'type': 'car_alarm', 'deviceId': 1, 'since': iso(DateTime.now())});
      await settle(tester);
      expect(find.byKey(const Key('carAlarmBanner')), findsOneWidget);

      // The pause of the anti-theft says that the car alarm stays on
      await clearSnackbars(tester);
      await tapAndSettle(tester, find.text(it.pauseAntitheft));
      expect(find.text(it.pauseKeepsCarAlarm), findsOneWidget);
    });

    testWidgets('settings: always on, the alarms of the month, the full screen of the phone', (tester) async {
      final push = FakePushDevice();
      final backend = wiredBackend()..on('PUT', '/api/account/push', (_) => {'ok': true});
      await open(tester, backend, '/devices/1?tab=4', push: push);
      await reveal(tester, find.byKey(const Key('carAlarmAlways')));
      expect(tester.widget<SwitchListTile>(find.byKey(const Key('carAlarmAlways'))).onChanged, isNull);
      await reveal(tester, find.byKey(const Key('carAlarmInfo')));
      expect(find.textContaining(it.carAlarmCount(2)), findsOneWidget);
      expect(find.textContaining(it.carAlarmLast('10 dic 2026 21:30')), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('fullScreenAlarm')));
      expect(push.fullScreenAsked, 1);
    });

    testWidgets('settings: no full screen without push notifications', (tester) async {
      await open(tester, wiredBackend(), '/devices/1?tab=4');
      await reveal(tester, find.byKey(const Key('carAlarmInfo')));
      expect(find.byKey(const Key('fullScreenAlarm')), findsNothing);
      expect(find.textContaining(it.carAlarmCount(2)), findsOneWidget);
    });

    testWidgets('settings: no alarms yet, the first one counted as it arrives', (tester) async {
      Map<String, dynamic>? alarms;
      final backend = fullBackend()..on('GET', '/api/devices/1', (_) => {...ownerDevice(), 'carAlarmInput': true, 'carAlarms': alarms});
      final app = await open(tester, backend, '/devices/1?tab=4');
      await reveal(tester, find.byKey(const Key('carAlarmInfo')));
      expect(find.text(it.carAlarmCount(0)), findsOneWidget);
      alarms = {'last30Days': 1, 'last': iso(DateTime(2026, 12, 13, 14, 17))};
      app.socket.emit({'type': 'car_alarm', 'deviceId': 1, 'since': iso(DateTime(2026, 12, 13, 14, 17))});
      await settle(tester);
      expect(find.textContaining(it.carAlarmCount(1)), findsOneWidget);
    });

    testWidgets('devices: the alarm first, on the map a ring that follows the realtime events', (tester) async {
      final backend = wiredBackend(sounding: true);
      final app = await open(tester, backend, '/devices');
      expect(tester.widgetList<DeviceTile>(find.byType(DeviceTile)).first.device.name, 'Panda');
      expect(find.textContaining(it.carAlarmBanner('').trim()), findsOneWidget);

      app.go(tester, '/');
      await settle(tester);
      expect(find.byKey(const Key('carAlarmHalo')), findsOneWidget);
      backend.on('GET', '/api/devices', (_) => [viewerDevice(), wiredDevice()]);
      app.socket.emit({'type': 'car_alarm', 'deviceId': 1, 'since': null});
      await settle(tester);
      expect(find.byKey(const Key('carAlarmHalo')), findsNothing);
      app.socket.emit({'type': 'car_alarm', 'deviceId': 99, 'since': null});
      await settle(tester);
    });

    testWidgets('inbox: the car alarm opens the live map', (tester) async {
      final backend = wiredBackend()
        ..on('GET', '/api/notifications', (_) => {
              'notifications': [notificationJson(1, 'car_alarm'), notificationJson(2, 'car_alarm_end', read: true)],
              'unread': 1,
            });
      await open(tester, backend, '/notifications');
      expect(find.text(it.kindCarAlarm), findsOneWidget);
      expect(find.text(it.kindCarAlarmEnd), findsOneWidget);
      expect(find.byIcon(Icons.campaign), findsOneWidget);
      final alarm = AppNotification.fromJson(notificationJson(1, 'car_alarm'));
      expect(notificationTarget(alarm, owner: true), '/devices/1?tab=0');
    });
  });

  group('call', () {
    testWidgets('over the app: silenced, followed live, closed by the end or after the siren', (tester) async {
      final push = FakePushDevice();
      final backend = wiredBackend()..on('PUT', '/api/account/push', (_) => {'ok': true});
      final app = await open(tester, backend, '/', push: push);

      push.call(_call);
      await settle(tester, 3);
      expect(find.byKey(const Key('carAlarmScreen')), findsOneWidget);
      expect(find.text('Panda, ore 21:30'), findsOneWidget);
      expect(push.overLock, [true]);
      await tester.tap(find.byKey(const Key('carAlarmSilence')));
      await settle(tester, 3);
      expect(find.byKey(const Key('carAlarmScreen')), findsNothing);
      expect([push.silenced, push.overLock], [[1], [true, false]]);

      // Follow: the live map of the car, the live tracking on
      push.call(_call);
      await settle(tester, 3);
      await tester.tap(find.byKey(const Key('carAlarmFollow')));
      await settle(tester);
      expect(find.byKey(const Key('carAlarmScreen')), findsNothing);
      expect(backend.lastBody('/api/devices/1/commands'), {'type': 'live', 'seconds': 1800});
      expect(find.text(it.tabLive), findsOneWidget);

      // The command fails: the live map anyway
      backend.on('POST', '/api/devices/1/commands', (_) => Reply.error(500, 'x'));
      push.call(_call);
      await settle(tester, 3);
      await tester.tap(find.byKey(const Key('carAlarmFollow')));
      await settle(tester);
      expect(find.byKey(const Key('carAlarmScreen')), findsNothing);

      // The end of the alarm of this car closes it, the one of another car doesn't
      push.call(_call);
      await settle(tester, 3);
      app.socket.emit({'type': 'car_alarm', 'deviceId': 2, 'since': null});
      await settle(tester, 3);
      expect(find.byKey(const Key('carAlarmScreen')), findsOneWidget);
      app.socket.emit({'type': 'car_alarm', 'deviceId': 1, 'since': null});
      await settle(tester, 3);
      expect(find.byKey(const Key('carAlarmScreen')), findsNothing);

      // As long as the siren
      push.call(_call);
      await settle(tester, 3);
      await tester.pump(carAlarmRingTime);
      await settle(tester, 3);
      expect(find.byKey(const Key('carAlarmScreen')), findsNothing);
      expect(push.overLock.last, isFalse);
    });
  });

  group('viewer', () {
    testWidgets('turns the notification off and on from the menu', (tester) async {
      final backend = wiredBackend();
      await open(tester, backend, '/devices/2');
      await tapAndSettle(tester, find.byKey(const Key('viewerMenu')));
      expect(tester.widget<CheckedPopupMenuItem<String>>(find.byKey(const Key('carAlarmNotify'))).checked, isTrue);
      await tapAndSettle(tester, find.byKey(const Key('carAlarmNotify')));
      expect(backend.lastBody('/api/devices/2/alerts', 'PATCH'), {'carAlarm': false});

      await tapAndSettle(tester, find.byKey(const Key('viewerMenu')));
      expect(tester.widget<CheckedPopupMenuItem<String>>(find.byKey(const Key('carAlarmNotify'))).checked, isFalse);
      backend.on('PATCH', '/api/devices/2/alerts', (_) => Reply.error(400, 'validation'));
      await tapAndSettle(tester, find.byKey(const Key('carAlarmNotify')));
      expect(backend.lastBody('/api/devices/2/alerts', 'PATCH'), {'carAlarm': true});
      expect(find.text(it.errValidation), findsOneWidget);
    });
  });
}
