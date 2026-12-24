import 'dart:convert';

import 'package:car_tracking/core/api.dart';
import 'package:car_tracking/core/car_widget.dart';
import 'package:car_tracking/core/format.dart';
import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/screens/dashboards/catalog.dart';
import 'package:car_tracking/screens/notifications.dart' show notificationTarget;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support.dart';

// Driving style and drivers of the trips, crashes, fuel stations, widget of the home screen

FakeBackend analysisBackend(Map<String, dynamic> Function() trips) => fullBackend()
  ..on('GET', '/api/devices/1/trips', (_) => trips())
  ..on('GET', '/api/devices/1/stats', (_) => {'series': [], 'bucket': '1 hour'})
  ..on('GET', '/api/devices/1/distribution', (_) => {
        'quality': {'total': 0, 'stale': 0, 'weak_fix': 0, 'weak_signal': 0},
        'signal': [],
        'satellites': [],
        'speed': [],
      })
  ..on('GET', '/api/devices/1/coverage', (_) => {'cells': []})
  ..on('GET', '/api/devices/1/traffic', (_) => {
        'daily': [],
        'budgetBytes': 200 * 1024 * 1024,
        'month': {'estimatedBytes': 0, 'projectedBytes': 0},
      });

Map<String, dynamic> station(int id, String name, double km, {double? self, double? served}) => {
      'id': id,
      'name': name,
      'brand': 'Q8',
      'address': 'VIA ROMA $id',
      'city': 'TORINO',
      'lat': 45.07,
      'lon': 7.68,
      'distanceKm': km,
      'self': self,
      'served': served,
      'updatedAt': '2026-12-19T06:30:00.000Z',
    };

void main() {
  group('driving style and drivers', () {
    testWidgets('score, harsh manoeuvres, crash and driver of the trips; the driver chosen on a trip', (tester) async {
      final start = iso(ago(const Duration(hours: 2)));
      var driver = <String, dynamic>{'id': 5, 'name': 'Luca', 'source': 'phone'};
      Map<String, dynamic> trip() => {
            'start': start,
            'end': iso(ago(const Duration(hours: 1, minutes: 30))),
            'distanceKm': 12.3,
            'durationMin': 30,
            'avgSpeed': 25,
            'maxSpeed': 90,
            'purpose': null,
            'note': '',
            'cost': null,
            'score': 80,
            'harshBrakes': 1,
            'harshAccels': 0,
            'harshTurns': 1,
            'crashes': 1,
            'driver': driver,
          };
      final backend = analysisBackend(() => {
            'trips': [trip()],
            'days': [],
            'totals': {
              'distanceKm': 12.3, 'drivingMin': 30, 'maxSpeed': 90, 'trips': 1, 'cost': null,
              'score': 80, 'harshBrakes': 1, 'harshAccels': 0, 'harshTurns': 1, 'crashes': 1,
            },
            'drivers': [
              {'id': 5, 'name': 'Luca', 'trips': 1, 'distanceKm': 12.3, 'drivingMin': 30, 'score': 80},
              {'id': null, 'name': null, 'trips': 2, 'distanceKm': 3, 'drivingMin': 5, 'score': null},
            ],
          })
        ..on('PUT', '/api/devices/1/trips/tag', (request) {
          final chosen = (jsonDecode(request.body) as Map<String, dynamic>)['driverId'];
          driver = chosen == null ? {'id': 5, 'name': 'Luca', 'source': 'phone'} : {'id': chosen, 'name': 'Luca', 'source': 'manual'};
          return {'ok': true};
        });
      final app = TestApp(backend);
      await app.start(tester);
      app.go(tester, '/devices/1?tab=2');
      await settle(tester);

      expect(find.text(it.kpiDrivingScore), findsOneWidget);
      expect(find.text(it.drivingScoreValue(80)), findsOneWidget);
      expect(find.text(it.kpiHarsh), findsOneWidget);
      expect(find.text(it.kpiCrashes), findsOneWidget);
      await reveal(tester, find.byKey(const Key('drivers')));
      expect(find.text(it.driverTotals(1, formatDecimal(12.3, 1), it.drivingScoreValue(80))), findsOneWidget);
      expect(find.text(it.driverUnknown), findsOneWidget);
      expect(find.text(it.driverTotals(2, formatDecimal(3, 1), '-')), findsOneWidget);

      await reveal(tester, find.text(it.tripsList(1)));
      await tapAndSettle(tester, find.text(it.tripsList(1)));
      expect(find.textContaining('${it.tripStyle(80)} · ${it.harshDetail('1', '0', '1')} · ${it.tripCrash}'), findsOneWidget);
      expect(find.textContaining(it.tripDriverPhone('Luca')), findsOneWidget);

      // Luca chosen by hand, then back to the phones
      await tapAndSettle(tester, find.byKey(Key('tag$start')));
      await tapAndSettle(tester, find.byKey(const Key('tripDriver')));
      await tapAndSettle(tester, find.text('Luca').last);
      await tapAndSettle(tester, find.byKey(const Key('tagSave')));
      expect(backend.lastBody('/api/devices/1/trips/tag'), {'start': start, 'purpose': null, 'note': '', 'driverId': 5});
      await tapAndSettle(tester, find.byKey(Key('tag$start')));
      await tapAndSettle(tester, find.byKey(const Key('tagSave')));
      expect(backend.lastBody('/api/devices/1/trips/tag')['driverId'], 5);
      expect(find.textContaining(it.tripDriver('Luca')), findsOneWidget);
      await tapAndSettle(tester, find.byKey(Key('tag$start')));
      await tapAndSettle(tester, find.byKey(const Key('tripDriver')));
      await tapAndSettle(tester, find.text(it.tripDriverAuto).last);
      await tapAndSettle(tester, find.byKey(const Key('tagSave')));
      expect(backend.lastBody('/api/devices/1/trips/tag')['driverId'], isNull);

      // The choices can't be read: no dialog
      backend.on('GET', '/api/devices/1/drivers', (_) => Reply.error(403, 'owner_only'));
      final tags = backend.calls('/api/devices/1/trips/tag').length;
      await tapAndSettle(tester, find.byKey(Key('tag$start')));
      expect(find.text(it.errOwnerOnly), findsOneWidget);
      expect(find.byKey(const Key('tagSave')), findsNothing);
      expect(backend.calls('/api/devices/1/trips/tag').length, tags);
    });

    testWidgets('trips without a score: no driving style', (tester) async {
      final app = TestApp(analysisBackend(() => {
            'trips': [],
            'days': [],
            'totals': {'distanceKm': 0, 'drivingMin': 0, 'maxSpeed': 0, 'trips': 0, 'cost': null, 'score': null},
            'drivers': [],
          }));
      await app.start(tester);
      app.go(tester, '/devices/1?tab=2');
      await settle(tester);
      expect(find.text(it.kpiDrivingScore), findsNothing);
      expect(find.byKey(const Key('drivers')), findsNothing);
    });

    testWidgets('trend of the driving style over the months', (tester) async {
      Map<String, dynamic> row(String period, int? score) => {
            'period': period, 'distanceKm': 100, 'businessKm': 0, 'personalKm': 0, 'drivingMin': 60, 'trips': 3, 'maxSpeed': 90,
            'trafficBytes': 0, 'alarms': 0, 'restVoltage': null, 'harshEvents': 2, 'drivingScore': score, 'crashes': 0, 'days': 30,
          };
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/trends', (_) => {
              'months': [row('2026-10', null), row('2026-11', 84)],
              'weeks': [row('2026-11-16', 84)],
              'simBudgetBytes': null,
              'odometerKm': null,
              'battery': null,
            });
      final app = TestApp(backend);
      await app.start(tester);
      app.go(tester, '/devices/1/trends');
      await settle(tester);
      await reveal(tester, find.byKey(const Key('trendsDrivingScore')));
      expect(find.text(it.chartDrivingScore), findsOneWidget);
    });

    testWidgets('the Bluetooth of a car with a tracker: the phone tells who drives', (tester) async {
      final backend = fullBackend()..on('GET', '/api/devices', (_) => [ownerDevice(), viewerDevice()]);
      final app = TestApp(backend, web: false);
      await app.start(tester);
      app.go(tester, '/devices/phone');
      await settle(tester);
      final link = find.byKey(const Key('bluetoothLink'));
      await reveal(tester, link);
      expect(find.byKey(const Key('bluetoothTrackerHint')), findsOneWidget);
      app.phoneService.bluetoothGranted = true;
      app.phoneService.paired = [(address: 'CC:02', name: 'MY VW', car: true)];
      await tapAndSettle(tester, link);
      await tapAndSettle(tester, find.byKey(const Key('paired_CC:02')));
      // The car of a friend too
      expect(find.byKey(const Key('linkTo_2')), findsOneWidget);
      await tapAndSettle(tester, find.byKey(const Key('linkTo_1')));
      expect(app.phone.bluetoothLinks, [(address: 'CC:02', name: 'MY VW', vehicleId: 1)]);
    });

    test('dashboards: the style of the cars, the crashes of the trackers', () {
      final byKey = {for (final metric in metrics) metric.key: metric};
      expect(byKey['drivingScore']!.format(it, 83.6), it.drivingScoreValue(84));
      expect(byKey['harshEvents']!.kinds, {'tracker', 'vehicle'});
      expect(byKey['crashes']!.kinds, {'tracker'});
    });
  });

  group('addresses', () {
    testWidgets('where the trips start and end, where the car is, where an alarm happened', (tester) async {
      final start = iso(ago(const Duration(hours: 2)));
      final backend = analysisBackend(() => {
            'trips': [
              {
                'start': start, 'end': iso(ago(const Duration(hours: 1))), 'distanceKm': 5, 'durationMin': 20, 'avgSpeed': 15, 'maxSpeed': 50,
                'purpose': null, 'note': '', 'cost': null, 'score': 100, 'startAddress': 'Via Roma 12, Torino', 'endAddress': null,
              },
            ],
            'days': [],
            'totals': {'distanceKm': 5, 'drivingMin': 20, 'maxSpeed': 50, 'trips': 1, 'cost': null, 'score': 100},
            'drivers': [],
          })
        ..on('GET', '/api/places', (request) => {'address': request.url.queryParameters['lat'] == '45.07' ? 'Corso Francia 5, Torino' : null})
        ..on('GET', '/api/notifications', (_) => {
              'notifications': [
                {...notificationJson(1, 'crash'), 'data': {'device': 'Panda', 'time': iso(ago(const Duration(minutes: 5))), 'address': 'Piazza Castello, Torino'}},
              ],
              'unread': 1,
            });
      final app = TestApp(backend);
      await app.start(tester);
      app.go(tester, '/devices/1');
      await settle(tester);
      expect(find.text('Corso Francia 5, Torino'), findsOneWidget);

      app.go(tester, '/devices/1?tab=2');
      await settle(tester);
      await reveal(tester, find.text(it.tripsList(1)));
      await tapAndSettle(tester, find.text(it.tripsList(1)));
      expect(find.textContaining('Via Roma 12, Torino – …'), findsOneWidget);

      app.go(tester, '/notifications');
      await settle(tester);
      expect(find.textContaining('Piazza Castello, Torino'), findsOneWidget);
    });
  });

  group('crashes', () {
    testWidgets('a crash in the inbox: its text, on the live map of the car', (tester) async {
      final backend = fullBackend()
        ..on('GET', '/api/notifications', (_) => {
              'notifications': [notificationJson(1, 'crash')],
              'unread': 1,
            });
      final app = TestApp(backend);
      await app.start(tester);
      app.go(tester, '/notifications');
      await settle(tester);
      expect(find.text(it.kindCrash('Panda')), findsOneWidget);
      expect(find.byIcon(Icons.minor_crash), findsOneWidget);
      final notification = AppNotification.fromJson(notificationJson(1, 'crash'));
      expect(notificationTarget(notification, owner: true), '/devices/1?tab=0');
      expect(notificationText(it, 'crash', notification.data).body, startsWith(it.notificationBodyCrash('').trim()));
    });
  });

  group('fuel stations', () {
    testWidgets('near the car: the cheapest first or the nearest, another fuel and radius, to the maps', (tester) async {
      final queries = <Map<String, String>>[];
      var state = <String, dynamic>{};
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/stations', (request) {
          queries.add(request.url.queryParameters);
          return state;
        });
      Map<String, dynamic> found([List<Map<String, dynamic>>? stations]) => {
            'enabled': true,
            'extracted': '2026-12-20',
            'fuel': 'petrol',
            'position': {'lat': 45.07, 'lon': 7.68, 'time': iso(ago(const Duration(minutes: 5)))},
            'stations': stations ??
                [
                  station(1, 'CORSO FRANCIA', 0.5, self: 1.899, served: 2.0),
                  station(2, 'VIA ROMA', 1.2, self: 1.799),
                  station(3, 'SOLO SERVITO', 2, served: 1.95),
                ],
          };
      state = found();
      final app = TestApp(backend, web: false);
      await app.start(tester);
      app.go(tester, '/devices/1/stations');
      await settle(tester);
      double top(int id) => tester.getTopLeft(find.byKey(Key('station_$id'))).dy;
      expect(top(2), lessThan(top(1)));
      expect(top(1), lessThan(top(3)));
      expect(find.textContaining(it.stationCheapest), findsOneWidget);
      expect(find.textContaining(it.stationSelf(formatEuro(1.799, digits: 3))), findsOneWidget);
      expect(find.textContaining(it.stationServed(formatEuro(1.95, digits: 3))), findsOneWidget);
      expect(find.text(it.stationsSource(formatDay(DateTime(2026, 12, 20)))), findsOneWidget);
      expect(queries.last, {'radius': '5'});

      await tapAndSettle(tester, find.text(it.sortByDistance));
      expect(top(1), lessThan(top(2)));
      await tapAndSettle(tester, find.text(it.fuelDiesel));
      expect(queries.last, {'radius': '5', 'fuel': 'diesel'});
      await tapAndSettle(tester, find.byKey(const Key('stationsRadius')));
      await tapAndSettle(tester, find.text(it.radiusKm(10)).last);
      expect(queries.last['radius'], '10');

      await tapAndSettle(tester, find.byKey(const Key('station_2')));
      expect(app.opened.last.toString(), startsWith('geo:45.07,7.68?q=45.07,7.68(Q8%20VIA%20ROMA)'));
      // No maps app: OpenStreetMap
      app.canOpen = false;
      await tapAndSettle(tester, find.byKey(const Key('station_2')));
      expect(app.opened.last.host, 'www.openstreetmap.org');

      // Why there are none
      for (final (next, message) in [
        ({...found(), 'enabled': false}, it.stationsOff),
        ({...found(), 'fuel': null}, it.stationsNoFuel),
        ({...found(), 'position': null}, it.stationsNoPosition),
        (found([]), it.stationsEmpty('10')),
      ]) {
        state = next;
        await tapAndSettle(tester, find.text(it.fuelLpg));
        await tapAndSettle(tester, find.text(it.fuelPetrol));
        expect(find.text(message), findsOneWidget);
      }
    });

    testWidgets('a refuel: the price of the station where the car stopped that day', (tester) async {
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/refuels', (_) => {
              'refuels': [],
              'summary': {'count': 0, 'litres': 0, 'cost': null, 'averageConsumption': null, 'lastConsumption': null, 'measuredKm': 0},
              'ratesFromRefuels': false,
              'fuelUnit': 'l_per_100km',
              'energyUnit': 'l',
              'odometerKm': null,
            })
        ..on('GET', '/api/devices/1/stations/visited', (_) => {
              'fuel': 'petrol',
              'stations': [
                {...station(2, 'VIA ROMA', 0.02, self: 1.8), 'visitedAt': iso(ago(const Duration(hours: 1)))},
              ],
            })
        ..on('GET', '/api/devices/1/stations', (_) => {'enabled': true, 'extracted': null, 'fuel': 'petrol', 'position': null, 'stations': []});
      final app = TestApp(backend);
      await app.start(tester);
      app.go(tester, '/devices/1/refuels');
      await settle(tester);
      await tapAndSettle(tester, find.byKey(const Key('addRefuel')));
      expect(find.text(it.refuelStation('Q8 VIA ROMA', formatEuro(1.8, digits: 3))), findsOneWidget);
      final use = find.byKey(const Key('useStationPrice'));
      expect(tester.widget<TextButton>(use).onPressed, isNull);
      await tester.enterText(find.byKey(const Key('refuelLitres')), '40');
      await settle(tester);
      await tapAndSettle(tester, use);
      expect(tester.widget<TextField>(find.byKey(const Key('refuelCost'))).controller!.text, '72');
      expect(tester.widget<TextField>(find.byKey(const Key('refuelNote'))).controller!.text, 'Q8 VIA ROMA');
      await tapAndSettle(tester, find.text(it.cancel));

      // None found, or the search fails: the dialog as before
      backend.on('GET', '/api/devices/1/stations/visited', (_) => Reply.error(500, 'internal'));
      await tapAndSettle(tester, find.byKey(const Key('addRefuel')));
      expect(find.byKey(const Key('refuelStation')), findsNothing);
      await tapAndSettle(tester, find.text(it.cancel));

      await tapAndSettle(tester, find.byKey(const Key('openStations')));
      expect(find.text(it.stationsNoPosition), findsOneWidget);
    });
  });

  group('widget of the home screen', () {
    final now = DateTime(2026, 12, 21, 15, 0);
    Device car(Map<String, dynamic> extra) => Device.fromJson({...ownerDevice(), ...extra});
    Map<String, dynamic> at(DateTime time, int status) => {...positionJson(status: status), 'time': time.toUtc().toIso8601String()};

    test('moving, stopped, alarm, no position; the parking or the last update', () {
      final moving = carWidgetState(it, car({'lastPosition': at(now.subtract(const Duration(minutes: 2)), 0)}), null, now);
      expect(moving.name, 'Panda');
      expect(moving.status, it.widgetMoving('48'));
      expect(moving.route, '/devices/1');
      expect(moving.alarm, isFalse);
      final stopped = car({'lastPosition': at(DateTime(2026, 12, 21, 13, 40), 1), 'lastSeenAt': DateTime(2026, 12, 21, 14, 50).toUtc().toIso8601String()});
      expect(carWidgetState(it, stopped, null, now).status, it.widgetStopped(formatTime(DateTime(2026, 12, 21, 13, 40))));
      expect(carWidgetState(it, stopped, null, now).detail, it.widgetUpdated(formatTime(DateTime(2026, 12, 21, 14, 50))));
      // An old moving point: stopped
      expect(carWidgetState(it, car({'lastPosition': at(now.subtract(const Duration(hours: 1)), 0)}), null, now).status,
          it.widgetStopped(formatTime(now.subtract(const Duration(hours: 1)))));
      final end = DateTime(2026, 12, 21, 18, 30);
      expect(carWidgetState(it, stopped, {'expiresAt': end.toUtc().toIso8601String()}, now).detail, it.widgetParkingUntil(formatTime(end)));
      expect(carWidgetState(it, stopped, {'expiresAt': null}, now).detail, it.widgetParked);
      expect(carWidgetState(it, stopped, {'expiresAt': now.subtract(const Duration(minutes: 1)).toUtc().toIso8601String()}, now).detail, it.widgetParked);
      final alarm = carWidgetState(it, car({'carAlarmSince': iso(now)}), null, now);
      expect([alarm.status, alarm.alarm], [it.widgetCarAlarm, true]);
      final nothing = carWidgetState(it, car({'lastPosition': null, 'lastSeenAt': null}), null, now);
      expect([nothing.status, nothing.detail], [it.widgetNoPosition, '']);
    });

    test('with the address: where it stands, since when and the parking; where it drives', () {
      const address = 'Via Roma 12, Torino';
      final stopped = car({'lastPosition': at(DateTime(2026, 12, 21, 13, 40), 1)});
      final since = it.widgetStopped(formatTime(DateTime(2026, 12, 21, 13, 40)));
      final parked = carWidgetState(it, stopped, null, now, address: address);
      expect([parked.status, parked.detail], [address, since]);
      final end = DateTime(2026, 12, 21, 18, 30);
      expect(carWidgetState(it, stopped, {'expiresAt': end.toUtc().toIso8601String()}, now, address: address).detail,
          '$since · ${it.widgetParkingUntil(formatTime(end))}');
      final moving = carWidgetState(it, car({'lastPosition': at(now.subtract(const Duration(minutes: 2)), 0)}), null, now, address: address);
      expect([moving.status, moving.detail], [it.widgetMoving('48'), address]);
      final alarm = carWidgetState(it, car({'carAlarmSince': iso(now), 'lastSeenAt': null, 'lastPosition': at(DateTime(2026, 12, 21, 13, 40), 1)}), null, now,
          address: address);
      expect(alarm.detail, '$address · ${it.widgetUpdated(formatTime(DateTime(2026, 12, 21, 13, 40)))}');
    });

    testWidgets('drawn again at a silent push with the app closed: only its car, with the address', (tester) async {
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/parking', (_) => {'parking': null})
        ..on('GET', '/api/places', (_) => {'address': 'Via Roma 12, Torino'});
      final app = TestApp(backend, web: false);
      final drawn = <CarWidgetState?>[];
      SharedPreferences.setMockInitialValues({'carWidget.device': 1});
      await refreshCarWidget(app.api, it, 2, (state) async => drawn.add(state));
      expect(drawn, isEmpty);
      await refreshCarWidget(app.api, it, 1, (state) async => drawn.add(state));
      expect(drawn.single!.detail, 'Via Roma 12, Torino');
      // The address can't be read: the state without it; the car gone: null
      backend.on('GET', '/api/places', (_) => Reply.error(500, 'internal'));
      await refreshCarWidget(app.api, it, 1, (state) async => drawn.add(state));
      expect(drawn.last!.name, 'Panda');
      backend.on('GET', '/api/devices/1', (_) => Reply.error(404, 'not_found'));
      await refreshCarWidget(app.api, it, 1, (state) async => drawn.add(state));
      expect(drawn.last, isNull);
      backend.on('GET', '/api/devices/1', (_) => Reply.error(500, 'internal'));
      await expectLater(readCarWidget(app.api, it, 1), throwsA(isA<ApiException>()));
    });

    testWidgets('the car chosen: written at the start and after its news, the page opened by a tap; changed in the settings',
        (tester) async {
      final widget = FakeCarWidget()..route = '/devices/1';
      final end = DateTime.now().add(const Duration(hours: 2));
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/parking', (_) => {
              'parking': {'startedAt': iso(ago(const Duration(minutes: 10))), 'expiresAt': iso(end), 'lat': 45.07, 'lon': 7.68, 'note': ''},
            })
        ..on('PUT', '/api/account/push/widget', (_) => {'ok': true});
      final app = TestApp(backend, web: false, carWidget: widget);
      await app.start(tester, prefs: {'carWidget.device': 1});
      await settle(tester);
      expect(widget.states.last!.name, 'Panda');
      expect(widget.states.last!.detail, it.widgetParkingUntil(formatTime(end)));
      // The server pushes the changes of the car to this phone
      expect(backend.lastBody('/api/account/push/widget'), {'deviceId': 1});
      expect(find.text('Panda'), findsWidgets);
      // The page of the car, asked once
      expect(widget.route, isNull);
      expect(find.byKey(const Key('parkingChip')), findsOneWidget);

      // A position of the car: written again a bit later; of another device: nothing
      final written = widget.states.length;
      app.socket.emit({'type': 'position', 'deviceId': 2, 'position': positionJson()});
      await tester.pump(const Duration(seconds: 11));
      await settle(tester);
      expect(widget.states.length, written);
      app.socket.emit({'type': 'position', 'deviceId': 1, 'position': positionJson()});
      await tester.pump(const Duration(seconds: 11));
      await settle(tester);
      expect(widget.states.length, written + 1);

      // Turned off in the settings of the car
      app.go(tester, '/devices/1?tab=4');
      await settle(tester);
      final toggle = find.byKey(const Key('carWidget'));
      await reveal(tester, toggle);
      expect(tester.widget<SwitchListTile>(toggle).value, isTrue);
      await tapAndSettle(tester, toggle);
      await settle(tester);
      expect((await SharedPreferences.getInstance()).getInt('carWidget.device'), isNull);
      expect(widget.states.last, isNull);
      expect(backend.lastBody('/api/account/push/widget'), {'deviceId': null});
      await tapAndSettle(tester, toggle);
      await settle(tester);
      expect((await SharedPreferences.getInstance()).getInt('carWidget.device'), 1);
      expect(widget.states.last!.name, 'Panda');

      // The car gone: the widget asks to choose one
      backend.on('GET', '/api/devices/1', (_) => Reply.error(404, 'not_found'));
      app.socket.emit({'type': 'device', 'deviceId': 1});
      await tester.pump(const Duration(seconds: 11));
      await settle(tester);
      expect(widget.states.last, isNull);
    });

    testWidgets('session over: the widget shows nothing more, also with the app closed', (tester) async {
      final widget = FakeCarWidget();
      final backend = fullBackend()
        ..on('GET', '/api/devices/1/parking', (_) => {'parking': null})
        ..on('PUT', '/api/account/push/widget', (_) => {'ok': true})
        ..on('POST', '/api/auth/logout', (_) => {'ok': true});
      final app = TestApp(backend, web: false, carWidget: widget);
      await app.start(tester, prefs: {'carWidget.device': 1});
      await settle(tester);
      expect(widget.states.last!.name, 'Panda');
      await app.session.logout();
      await settle(tester);
      expect(widget.states.last, isNull);
      expect((await SharedPreferences.getInstance()).getInt('carWidget.device'), isNull);

      // Closed from another device: known at a silent push
      SharedPreferences.setMockInitialValues({'carWidget.device': 1});
      backend.on('GET', '/api/devices/1', (_) => Reply.error(401, 'unauthorized'));
      final drawn = <CarWidgetState?>[];
      await refreshCarWidget(app.api, it, 1, (state) async => drawn.add(state));
      expect(drawn, [null]);
      backend.on('GET', '/api/devices/1', (_) => Reply.error(503, 'unavailable'));
      await expectLater(refreshCarWidget(app.api, it, 1, (state) async => drawn.add(state)), throwsA(isA<ApiException>()));
      expect(drawn, [null]);
    });

    testWidgets('no car chosen: the widget asks to open the app', (tester) async {
      final widget = FakeCarWidget();
      final app = TestApp(fullBackend(), web: false, carWidget: widget);
      await app.start(tester);
      await settle(tester);
      expect(widget.states, [null]);
    });
  });
}
