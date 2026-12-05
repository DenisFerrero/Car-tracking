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
    final first = PhoneUploader(config.withVehicle(9), fixes.stream, client: backend.client, uploadEvery: Duration.zero, keepAlive: null, store: store)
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
