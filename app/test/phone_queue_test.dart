import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:car_tracking/core/phone_queue.dart';
import 'package:car_tracking/core/phone_uploader.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'support.dart';

// Phone as a tracker: the queue survives a restart of the service, a request without answer
// doesn't block the sending, a value out of range doesn't make the server refuse the batch

class MemoryQueueStore implements PhoneQueueStore {
  String? data;
  int writes = 0;

  @override
  Future<String?> read() async => data;

  @override
  Future<void> write(String value) async {
    writes++;
    data = value;
  }
}

void main() {
  const config = PhoneConfig(server: 'https://tracking.test', userId: 1, deviceId: 3, token: 'upload-1');
  var count = 0;
  Fix fix({double lat = 45.07, double lon = 7.68, double accuracy = 8, double? speed = 30, double? altitude = 240}) =>
      (time: DateTime.now().add(Duration(milliseconds: count++)), lat: lat, lon: lon, accuracy: accuracy, speed: speed, altitude: altitude);
  List<dynamic> positions(http.Request request) => (jsonDecode(request.body) as Map<String, dynamic>)['positions'] as List<dynamic>;

  test('values out of range: clamped, unknown or the fix dropped', () {
    final plane = sanitizeFix(fix(speed: 900, altitude: 11000, accuracy: 2e6))!;
    expect([plane.speed, plane.altitude, plane.accuracy], [400, null, 100000]);
    final ground = sanitizeFix(fix(speed: -1, altitude: -1500))!;
    expect([ground.speed, ground.altitude, ground.lat], [null, null, 45.07]);
    expect(sanitizeFix(fix(speed: double.nan, altitude: double.infinity))!.speed, isNull);
    expect(sanitizeFix(fix(speed: null, altitude: null))!.altitude, isNull);
    for (final wrong in [fix(lat: 91), fix(lon: -181), fix(lat: double.nan), fix(accuracy: -1), fix(accuracy: double.nan)]) {
      expect(sanitizeFix(wrong), isNull);
    }
  });

  test('a pause survives a restart of the service, one already over does not', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 1});
    final store = MemoryQueueStore();
    PhoneUploader start(Stream<Fix> fixes, [void Function(PhoneStatus)? onStatus]) =>
        PhoneUploader(config, fixes, client: backend.client, uploadEvery: Duration.zero, keepAlive: null, store: store, onStatus: onStatus)..start();
    Iterable<Object?> sent() => backend.calls('/api/phones/positions').expand(positions);

    final first = StreamController<Fix>();
    final before = start(first.stream)..pause(const Duration(hours: 1));
    await pumpEventQueue();
    await before.saved();
    before.stop();

    final second = StreamController<Fix>();
    final statuses = <PhoneStatus>[];
    // A fix that comes before the file is read
    second.add(fix());
    final after = start(second.stream, statuses.add);
    await pumpEventQueue();
    second.add(fix());
    await pumpEventQueue();
    expect(after.paused, isTrue);
    expect(statuses.first.pausedUntil, isNotNull);
    expect(sent(), isEmpty);
    // Resumed by the user: forgotten on file as well
    after.pause(null);
    second.add(fix());
    await pumpEventQueue();
    await after.saved();
    after.stop();
    expect(sent(), hasLength(1));
    expect(jsonDecode(store.data!) as Map, isNot(contains('pausedUntil')));

    // Over while the service was stopped: the server hears it
    store.data = jsonEncode({...jsonDecode(store.data!) as Map, 'pausedUntil': 1000});
    final third = StreamController<Fix>();
    final last = start(third.stream);
    await pumpEventQueue();
    expect(last.paused, isFalse);
    expect(backend.lastBody('/api/phones/positions'), containsPair('pausedUntil', null));
    last.stop();
  });

  test('the car left just before a restart is still told to the server', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 0});
    final store = MemoryQueueStore()
      ..data = jsonEncode({'server': config.server, 'userId': 1, 'deviceId': 3, 'parked': [4, 1000], 'fixes': <Object>[]});
    final uploader = PhoneUploader(config, const Stream.empty(), client: backend.client, uploadEvery: Duration.zero, keepAlive: null, store: store)..start();
    await pumpEventQueue();
    await uploader.saved();
    uploader.stop();
    expect((backend.lastBody('/api/phones/positions')['parked'] as Map)['vehicleId'], 4);
    expect(jsonDecode(store.data!) as Map, isNot(contains('parked')));
  });

  test('Android Auto: the fixes go to its vehicle while connected, a pause ends, back after', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 1});
    final fixes = StreamController<Fix>();
    final statuses = <PhoneStatus>[];
    final uploader = PhoneUploader(config.withChoices(vehicle: 4, car: 7, bluetooth: const {}), fixes.stream,
        client: backend.client, uploadEvery: Duration.zero, keepAlive: null, onStatus: statuses.add)
      ..start();
    Future<Object?> sentTo() async {
      fixes.add(fix());
      await pumpEventQueue();
      return (positions(backend.calls('/api/phones/positions').last).single as Map)['vehicleId'];
    }

    expect(await sentTo(), 4);
    // Connected: the vehicle of Android Auto, and a pause ends
    uploader.pause(const Duration(hours: 1));
    uploader.car(true);
    expect(uploader.paused, isFalse);
    expect(PhoneStatus.fromJson(statuses.last.toJson()).inCar, isTrue);
    expect(await sentTo(), 7);
    final count = statuses.length;
    uploader.car(true);
    expect(statuses, hasLength(count));

    // No vehicle for the car: the choice holds in the car too, and so does a pause
    uploader.carVehicle(null);
    expect(await sentTo(), 4);
    uploader.car(false);
    uploader.pause(const Duration(hours: 1));
    uploader.car(true);
    expect(uploader.paused, isTrue);
    expect(PhoneStatus.fromJson(statuses.last.toJson()).inCar, isTrue);
    uploader.pause(null);

    // Disconnected: back to the choice
    uploader.carVehicle(8);
    expect(await sentTo(), 8);
    uploader.car(false);
    expect(PhoneStatus.fromJson(statuses.last.toJson()).inCar, isFalse);
    expect(await sentTo(), 4);
    expect(uploader.current.toJson(), {...config.toJson(), 'vehicleId': 4, 'carVehicleId': 8});
    expect(PhoneConfig.fromJson(uploader.current.toJson())!.carVehicleId, 8);
    expect(PhoneConfig.fromJson({...config.toJson(), 'carVehicleId': 'x'})!.carVehicleId, isNull);
    uploader.stop();
  });

  test('the Bluetooth of a car: its vehicle while connected, before Android Auto and the choice', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 1});
    final fixes = StreamController<Fix>();
    final statuses = <PhoneStatus>[];
    final uploader = PhoneUploader(config.withChoices(vehicle: 4, car: 7, bluetooth: {'AA': 5, 'BB': 6}), fixes.stream,
        client: backend.client, uploadEvery: Duration.zero, keepAlive: null, onStatus: statuses.add)
      ..start();
    Future<Object?> sentTo() async {
      fixes.add(fix());
      await pumpEventQueue();
      return (positions(backend.calls('/api/phones/positions').last).single as Map)['vehicleId'];
    }

    // A device that is not a linked car changes nothing
    uploader.bluetooth({'ZZ'});
    expect(await sentTo(), 4);
    uploader.bluetooth({'ZZ', 'AA'});
    expect(PhoneStatus.fromJson(statuses.last.toJson()), isA<PhoneStatus>().having((s) => s.autoVehicleId, 'auto', 5).having((s) => s.bluetoothDevice, 'device', 'AA'));
    expect(await sentTo(), 5);
    // Android Auto too: the Bluetooth wins; without it, Android Auto; then the choice
    uploader.car(true);
    expect(await sentTo(), 5);
    uploader.bluetooth({});
    expect(await sentTo(), 7);
    uploader.car(false);
    expect(PhoneStatus.fromJson(statuses.last.toJson()).autoVehicleId, isNull);
    expect(await sentTo(), 4);

    // Recognized during a pause: it ends; the same devices again: nothing new
    uploader.pause(const Duration(hours: 1));
    uploader.bluetooth({'BB'});
    expect(uploader.paused, isFalse);
    final count = statuses.length;
    uploader.bluetooth({'BB'});
    expect(statuses, hasLength(count));
    expect(await sentTo(), 6);

    // Links changed while connected: at once
    uploader.linkBluetooth({'BB': 8});
    expect(await sentTo(), 8);
    expect(uploader.current.toJson(), {...config.toJson(), 'vehicleId': 4, 'carVehicleId': 7, 'bluetooth': {'BB': 8}});
    expect(PhoneConfig.fromJson({...config.toJson(), 'bluetooth': {'BB': 8, 'CC': 'x', 'DD': 2}})!.bluetoothVehicles, {'BB': 8, 'DD': 2});
    expect(PhoneConfig.fromJson({...config.toJson(), 'bluetooth': 'x'})!.bluetoothVehicles, isEmpty);
    uploader.stop();
  });

  test('only in the car: nothing while no car is recognized, the vehicle left is told after a while', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 1});
    final fixes = StreamController<Fix>();
    final statuses = <PhoneStatus>[];
    final uploader = PhoneUploader(
        PhoneConfig.fromJson({...config.withChoices(vehicle: null, car: 7, bluetooth: {'AA': 5}, onlyInCar: true).toJson(), 'token': 'upload-1'})!,
        fixes.stream,
        client: backend.client,
        uploadEvery: Duration.zero,
        keepAlive: const Duration(milliseconds: 10),
        leaveAfter: const Duration(milliseconds: 40),
        onStatus: statuses.add)
      ..start();
    Map<String, dynamic> last() => jsonDecode(backend.calls('/api/phones/positions').last.body) as Map<String, dynamic>;

    // Waiting: the fixes and the repeat of the last one are dropped
    expect([uploader.onlyInCar, uploader.waiting], [true, true]);
    fixes.add(fix());
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(backend.calls('/api/phones/positions'), isEmpty);

    // The car: its vehicle; a short drop of the Bluetooth is not a leave
    uploader.bluetooth({'AA'});
    expect(PhoneStatus.fromJson(statuses.last.toJson()).waiting, isFalse);
    fixes.add(fix());
    await pumpEventQueue();
    expect((positions(backend.calls('/api/phones/positions').last).single as Map)['vehicleId'], 5);
    uploader.bluetooth({});
    expect(PhoneStatus.fromJson(statuses.last.toJson()).waiting, isTrue);
    uploader.bluetooth({'AA'});
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(backend.calls('/api/phones/positions').map((request) => (jsonDecode(request.body) as Map).containsKey('parked')), everyElement(isFalse));

    // Left: told once, after the fixes in the car; tried again while offline
    final left = DateTime.now();
    backend.offline = true;
    uploader.bluetooth({});
    await Future<void>.delayed(const Duration(milliseconds: 60));
    backend.offline = false;
    await uploader.flush();
    final parked = last()['parked'] as Map<String, dynamic>;
    expect(parked['vehicleId'], 5);
    expect(DateTime.parse(parked['time'] as String).difference(left).inSeconds, 0);
    expect(last()['positions'], isEmpty);
    final calls = backend.calls('/api/phones/positions').length;
    await uploader.flush();
    expect(backend.calls('/api/phones/positions'), hasLength(calls));

    // Sharing always again: the choice above (the person)
    uploader.carOnly(false);
    expect(uploader.current.onlyInCar, isFalse);
    fixes.add(fix());
    await pumpEventQueue();
    expect((positions(backend.calls('/api/phones/positions').last).single as Map).containsKey('vehicleId'), isFalse);
    expect(PhoneConfig.fromJson({...config.toJson(), 'onlyInCar': 'yes'})!.onlyInCar, isFalse);
    uploader.stop();
  });

  test('a fix out of range is fixed or dropped before the batch', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 1});
    final fixes = StreamController<Fix>();
    final uploader = PhoneUploader(config, fixes.stream, client: backend.client, uploadEvery: Duration.zero, keepAlive: null)..start();
    fixes.add(fix(lat: double.nan));
    fixes.add(fix(speed: 870, altitude: 10900));
    await pumpEventQueue();
    final sent = backend.calls('/api/phones/positions');
    expect(sent, hasLength(1));
    expect(positions(sent.single).single, containsPair('speed', 400.0));
    expect(positions(sent.single).single, containsPair('altitude', null));
    uploader.stop();
  });

  test('the queue on file: restored after a restart and sent by itself, not for another phone', () async {
    final store = MemoryQueueStore();
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => Reply.error(503, 'unavailable'));
    final fixes = StreamController<Fix>();
    final first = PhoneUploader(config.withChoices(vehicle: 9, car: null, bluetooth: const {}), fixes.stream, client: backend.client, uploadEvery: Duration.zero, keepAlive: null, store: store)
      ..start();
    fixes.add(fix());
    await pumpEventQueue();
    first.drive(null);
    fixes.add(fix());
    await pumpEventQueue();
    await first.saved();
    expect(first.queue, hasLength(2));
    // The service killed while offline
    first.stop();
    expect((jsonDecode(store.data!) as Map)['fixes'], hasLength(2));

    // Started again with the network: the two fixes go without waiting for a new one
    backend.on('POST', '/api/phones/positions', (_) => {'accepted': 2});
    final statuses = <PhoneStatus>[];
    final second = PhoneUploader(config, const Stream.empty(), client: backend.client, keepAlive: null, store: store, onStatus: statuses.add)..start();
    await pumpEventQueue();
    final sent = positions(backend.calls('/api/phones/positions').last);
    expect(sent, hasLength(2));
    expect(sent.first['vehicleId'], 9);
    expect((sent.last as Map).containsKey('vehicleId'), isFalse);
    expect(second.queue, isEmpty);
    expect(second.lastFix, isNotNull);
    await second.saved();
    expect((jsonDecode(store.data!) as Map)['fixes'], isEmpty);
    second.stop();

    // The file of another phone or a broken one: nothing restored
    for (final data in [
      jsonEncode({'server': config.server, 'userId': 2, 'deviceId': 3, 'fixes': [[0, 45.0, 7.0, 5.0, null, null, null]]}),
      '{"server": ',
      jsonEncode({'server': config.server, 'userId': 1, 'deviceId': 3, 'fixes': 'x'}),
    ]) {
      store.data = data;
      final other = PhoneUploader(config, const Stream.empty(), client: backend.client, keepAlive: null, store: store)..start();
      await pumpEventQueue();
      expect(other.queue, isEmpty);
      other.stop();
    }
    // Only the fixes that still make sense
    store.data = jsonEncode({
      'server': config.server,
      'userId': 1,
      'deviceId': 3,
      'fixes': [
        [DateTime.now().millisecondsSinceEpoch, 45.0, 7.0, 5.0, 12.5, 200.0, null],
        [DateTime.now().millisecondsSinceEpoch + 1, 95.0, 7.0, 5.0, null, null, null],
        ['x'],
      ],
    });
    backend.on('POST', '/api/phones/positions', (_) => Reply.error(503, 'unavailable'));
    final kept = PhoneUploader(config, const Stream.empty(), client: backend.client, keepAlive: null, store: store)..start();
    await pumpEventQueue();
    expect(kept.queue.single.speed, 12.5);
    kept.stop();
  });

  test('writes of the file one at a time, a failed one keeps the queue in memory', () async {
    final store = _SlowStore();
    final backend = FakeBackend()..offline = true;
    final fixes = StreamController<Fix>();
    final uploader = PhoneUploader(config, fixes.stream, client: backend.client, uploadEvery: const Duration(hours: 1), keepAlive: null, store: store)
      ..start();
    for (var i = 0; i < 5; i++) {
      fixes.add(fix());
    }
    await pumpEventQueue();
    store.release();
    await uploader.saved();
    // The first write, then one with the last state
    expect(store.written, 2);
    expect((jsonDecode(store.data!) as Map)['fixes'], hasLength(5));
    store.fail = true;
    fixes.add(fix());
    await pumpEventQueue();
    await uploader.saved();
    expect(uploader.queue, hasLength(6));
    uploader.stop();
  });

  test('a request without answer gives up, the queue is tried again without new fixes', () async {
    var calls = 0;
    final hanging = Completer<http.Response>();
    final client = MockClient((request) {
      calls++;
      // The first never answers, the second fails, the third goes through
      if (calls == 1) return hanging.future;
      if (calls == 2) return Future.value(http.Response('{"error":"unavailable"}', 503));
      return Future.value(http.Response('{"accepted":1}', 200));
    });
    final fixes = StreamController<Fix>();
    final uploader = PhoneUploader(config, fixes.stream,
        client: client,
        uploadEvery: Duration.zero,
        keepAlive: null,
        requestTimeout: const Duration(milliseconds: 30),
        retryFirst: const Duration(milliseconds: 20),
        retryMax: const Duration(milliseconds: 30))
      ..start();
    fixes.add(fix());
    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(calls, 3);
    expect(uploader.queue, isEmpty);
    uploader.stop();

    // Stopped: no more attempts
    var refused = 0;
    final stopped = PhoneUploader(config, const Stream.empty(),
        client: MockClient((_) async {
          refused++;
          return http.Response('', 503);
        }),
        keepAlive: null,
        retryFirst: Duration.zero)
      ..start()
      ..stop();
    stopped.pause(null);
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(refused, 1);
  });

  test('refusals: only the backend ends the sharing, a wrong state goes without the fixes, a proxy keeps the queue', () async {
    final answers = <http.Response>[];
    final bodies = <Map<String, dynamic>>[];
    final client = MockClient((request) async {
      bodies.add(jsonDecode(request.body) as Map<String, dynamic>);
      return answers.isEmpty ? http.Response('{"accepted":1}', 200) : answers.removeAt(0);
    });
    final fixes = StreamController<Fix>();
    final uploader = PhoneUploader(config, fixes.stream, client: client, uploadEvery: Duration.zero, keepAlive: null, battery: () async => 80)..start();
    Future<void> send() async {
      fixes.add(fix());
      await pumpEventQueue();
    }

    // The page of a proxy, or its own refusal: the fixes wait
    for (final response in [http.Response('<html>', 401), http.Response('[]', 401), http.Response('Bad Request', 400)]) {
      answers.add(response);
      await send();
    }
    expect([uploader.gone, uploader.queue.length], [false, 3]);

    // Refused as invalid: the positions again without battery nor pause, and they go
    bodies.clear();
    answers.add(http.Response('{"error":"validation"}', 400));
    await send();
    expect(bodies.map((body) => (body['positions'] as List).length), [4, 4]);
    expect([bodies.first.containsKey('battery'), bodies.last.containsKey('battery')], [true, false]);
    expect(uploader.queue, isEmpty);

    // Invalid also alone: dropped, the next ones go
    answers.addAll([http.Response('{"error":"validation"}', 400), http.Response('{"error":"validation"}', 400)]);
    await send();
    expect(uploader.queue, isEmpty);

    answers.add(http.Response('{"error":"invalid_token"}', 401));
    await send();
    expect(uploader.gone, isTrue);
  });

  test('stopped: nothing sent nor written when turned off, the queue kept otherwise; late answers ignored', () async {
    var answer = Completer<http.Response>();
    var calls = 0;
    final client = MockClient((_) {
      calls++;
      return answer.future;
    });
    for (final discard in [true, false]) {
      answer = Completer();
      final store = MemoryQueueStore();
      final fixes = StreamController<Fix>();
      final statuses = <PhoneStatus>[];
      final uploader = PhoneUploader(config, fixes.stream, client: client, uploadEvery: Duration.zero, keepAlive: null, store: store, onStatus: statuses.add)
        ..start();
      fixes.add(fix());
      await pumpEventQueue();
      await uploader.saved();
      final writes = store.writes;
      uploader.stop(discard: discard);
      if (discard) {
        final before = calls;
        await uploader.flush();
        expect(calls, before);
      }
      // The token was replaced or forgotten: nothing to do with this phone any more
      answer.complete(http.Response('{"error":"invalid_token"}', 401));
      await pumpEventQueue();
      expect([uploader.gone, statuses.any((status) => status.gone), store.writes], [false, false, writes]);
      expect((jsonDecode(store.data!) as Map)['fixes'], hasLength(1));
    }
  });

  test('still here: only a fix of now, of the same vehicle, with the location on', () async {
    final backend = FakeBackend()..on('POST', '/api/phones/positions', (_) => {'accepted': 1});
    final store = MemoryQueueStore()
      ..data = jsonEncode({'server': config.server, 'userId': 1, 'deviceId': 3, 'fixes': [[1000, 45.0, 7.0, 5.0, null, null, null]]});
    final fixes = StreamController<Fix>();
    var on = true;
    final uploader = PhoneUploader(config, fixes.stream,
        client: backend.client, uploadEvery: Duration.zero, keepAlive: const Duration(milliseconds: 10), store: store, located: () async => on)
      ..start();
    int sent() => backend.calls('/api/phones/positions').length;
    Future<int> meanwhile() async {
      await pumpEventQueue();
      final before = sent();
      await Future<void>.delayed(const Duration(milliseconds: 60));
      return sent() - before;
    }

    // The one read from the file is of before the restart
    expect(await meanwhile(), 0);
    fixes.add(fix());
    expect(await meanwhile(), greaterThan(0));
    // In the car: not where the phone was before
    uploader.drive(4);
    expect(await meanwhile(), 0);
    fixes.add(fix());
    expect(await meanwhile(), greaterThan(0));
    // Location off, then on again: nothing until a new fix
    on = false;
    await meanwhile();
    on = true;
    expect(await meanwhile(), 0);
    uploader.stop();
  });

  test('a full queue drops the oldest fixes, the sent ones leave by identity', () async {
    final answer = Completer<void>();
    final requests = <http.Request>[];
    final client = MockClient((request) async {
      requests.add(request);
      await answer.future;
      return http.Response('{"accepted":100}', 200);
    });
    final fixes = StreamController<Fix>();
    final uploader = PhoneUploader(config, fixes.stream, client: client, uploadEvery: Duration.zero, keepAlive: null)..start();
    fixes.add(fix());
    await pumpEventQueue();
    // While the first batch is on its way the queue fills up: the fix being sent goes
    for (var i = 0; i < PhoneUploader.maxQueue; i++) {
      fixes.add(fix(lat: 46));
    }
    await pumpEventQueue();
    expect(uploader.queue, hasLength(PhoneUploader.maxQueue));
    answer.complete();
    await pumpEventQueue();
    await Future<void>.delayed(const Duration(milliseconds: 50));
    // None of the 2000 was lost because of the first send: they go in batches of 100
    final sent = requests.map(positions).expand((list) => list).toList();
    expect(sent.where((item) => item['lat'] == 46), hasLength(PhoneUploader.maxQueue));
    expect(uploader.queue, isEmpty);
    uploader.stop();
  });

  test('file of the queue: replaced at once, removed with the sharing', () async {
    final dir = await Directory.systemTemp.createTemp('ct-queue-');
    try {
      final store = FilePhoneQueueStore('${dir.path}/phone_queue.json');
      expect(await store.read(), isNull);
      await store.write('one');
      await store.write('two');
      expect(await store.read(), 'two');
      expect(File('${dir.path}/phone_queue.json.tmp').existsSync(), isFalse);
      await store.delete();
      expect(await store.read(), isNull);
      await store.delete();
    } finally {
      await dir.delete(recursive: true);
    }
  });
}

/// A store whose first write waits for [release]; [fail] makes the writes fail
class _SlowStore implements PhoneQueueStore {
  final _gate = Completer<void>();
  String? data;
  int written = 0;
  bool fail = false;

  void release() => _gate.complete();

  @override
  Future<String?> read() async => null;

  @override
  Future<void> write(String value) async {
    await _gate.future;
    if (fail) throw const FileSystemException('full');
    written++;
    data = value;
  }
}
