import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:http/http.dart' as http;

/// A fix of the phone: speed in km/h, accuracy in meters
typedef Fix = ({DateTime time, double lat, double lon, double accuracy, double? speed, double? altitude});

/// Where the background service sends the positions: the server, the phone (a device of
/// [userId]) and its upload token (POST /api/phones, /api/phones/:id/token); [vehicleId]:
/// shared from that vehicle of the user, null = position of the person; [carVehicleId]: the
/// vehicle while Android Auto is connected, null = no change; [bluetoothVehicles]: the vehicle of
/// each Bluetooth address of a car, while that Bluetooth is connected; [onlyInCar]: no positions
/// while no car is recognized
class PhoneConfig {
  const PhoneConfig({
    required this.server,
    required this.userId,
    required this.deviceId,
    required this.token,
    this.vehicleId,
    this.carVehicleId,
    this.bluetoothVehicles = const {},
    this.onlyInCar = false,
  });

  final String server;
  final int userId;
  final int deviceId;
  final String token;
  final int? vehicleId;
  final int? carVehicleId;
  final Map<String, int> bluetoothVehicles;
  final bool onlyInCar;

  Map<String, Object> toJson() => {
        'server': server,
        'userId': userId,
        'deviceId': deviceId,
        'token': token,
        'vehicleId': ?vehicleId,
        'carVehicleId': ?carVehicleId,
        if (bluetoothVehicles.isNotEmpty) 'bluetooth': bluetoothVehicles,
        if (onlyInCar) 'onlyInCar': true,
      };

  /// The same phone with other choices of the vehicles
  PhoneConfig withChoices({required int? vehicle, required int? car, required Map<String, int> bluetooth, bool? onlyInCar}) =>
      PhoneConfig(
          server: server,
          userId: userId,
          deviceId: deviceId,
          token: token,
          vehicleId: vehicle,
          carVehicleId: car,
          bluetoothVehicles: bluetooth,
          onlyInCar: onlyInCar ?? this.onlyInCar);

  static PhoneConfig? fromJson(Object? json) {
    if (json is! Map) return null;
    final server = json['server'], userId = json['userId'], deviceId = json['deviceId'], token = json['token'];
    final vehicle = json['vehicleId'], car = json['carVehicleId'], bluetooth = json['bluetooth'];
    if (server is! String || userId is! int || deviceId is! int || token is! String) return null;
    return PhoneConfig(
      server: server,
      userId: userId,
      deviceId: deviceId,
      token: token,
      vehicleId: vehicle is int ? vehicle : null,
      carVehicleId: car is int ? car : null,
      bluetoothVehicles: bluetooth is Map ? {for (final MapEntry(:key, :value) in bluetooth.entries) if (key is String && value is int) key: value} : const {},
      onlyInCar: json['onlyInCar'] == true,
    );
  }
}

/// State of the sharing, sent by the background service to the app
class PhoneStatus {
  const PhoneStatus({
    this.lastFix,
    this.queued = 0,
    this.gone = false,
    this.pausedUntil,
    this.vehicleId,
    this.inCar = false,
    this.autoVehicleId,
    this.bluetoothDevice,
    this.waiting = false,
  });

  final Fix? lastFix;
  final int queued;

  /// The token was refused (phone deleted or sharing started on another phone): stopped
  final bool gone;

  /// Paused from the notification or the app: no positions until then
  final DateTime? pausedUntil;

  /// Shared from this vehicle, null = position of the person
  final int? vehicleId;

  /// Android Auto connected: the positions go to the vehicle chosen for it
  final bool inCar;

  /// The vehicle recognized now (Bluetooth of a car, Android Auto), null: the choice
  final int? autoVehicleId;

  /// The Bluetooth of a car connected now, by which [autoVehicleId] was recognized
  final String? bluetoothDevice;

  /// Sharing only in the car and no car recognized: no positions, the GPS off
  final bool waiting;

  Map<String, Object?> toJson() => {
        'queued': queued,
        'gone': gone,
        'inCar': inCar,
        'waiting': waiting,
        'autoVehicleId': ?autoVehicleId,
        'bluetoothDevice': ?bluetoothDevice,
        'vehicleId': ?vehicleId,
        if (pausedUntil case final until?) 'pausedUntil': until.millisecondsSinceEpoch,
        if (lastFix case final fix?) 'fix': {'time': fix.time.millisecondsSinceEpoch, 'lat': fix.lat, 'lon': fix.lon, 'accuracy': fix.accuracy},
      };

  factory PhoneStatus.fromJson(Map<dynamic, dynamic> json) {
    final fix = json['fix'];
    final paused = json['pausedUntil'];
    return PhoneStatus(
      queued: json['queued'] as int? ?? 0,
      vehicleId: json['vehicleId'] as int?,
      gone: json['gone'] == true,
      inCar: json['inCar'] == true,
      waiting: json['waiting'] == true,
      autoVehicleId: json['autoVehicleId'] as int?,
      bluetoothDevice: json['bluetoothDevice'] as String?,
      pausedUntil: paused is int ? DateTime.fromMillisecondsSinceEpoch(paused) : null,
      lastFix: fix is Map
          ? (
              time: DateTime.fromMillisecondsSinceEpoch(fix['time'] as int),
              lat: (fix['lat'] as num).toDouble(),
              lon: (fix['lon'] as num).toDouble(),
              accuracy: (fix['accuracy'] as num).toDouble(),
              speed: null,
              altitude: null,
            )
          : null,
    );
  }
}

/// Where the queue of the fixes survives a restart of the service, an update of the app or
/// the process killed by the system (a file in the private folder of the app)
abstract class PhoneQueueStore {
  /// The last text written, null when there is none
  Future<String?> read();
  Future<void> write(String data);
}

/// Limits of the server for the values of a fix (km/h, m): the GNSS of a phone also works on a
/// plane, where speed and altitude go beyond them
const maxFixSpeed = 400.0;
const minFixAltitude = -1000.0;
const maxFixAltitude = 10000.0;
const maxFixAccuracy = 100000.0;

/// The fix with its values within the limits of the server, null when it can't be sent
/// (coordinates out of range, accuracy negative or not a number): one wrong value must not
/// make the server refuse the whole batch
Fix? sanitizeFix(Fix fix) {
  final accuracy = fix.accuracy;
  if (!fix.lat.isFinite || !fix.lon.isFinite || fix.lat.abs() > 90 || fix.lon.abs() > 180 || accuracy.isNaN || accuracy < 0) return null;
  final speed = fix.speed, altitude = fix.altitude;
  return (
    time: fix.time,
    lat: fix.lat,
    lon: fix.lon,
    accuracy: math.min(accuracy, maxFixAccuracy),
    // Still moving above the limit
    speed: speed == null || speed.isNaN || speed < 0 ? null : math.min(speed, maxFixSpeed),
    altitude: altitude == null || !altitude.isFinite || altitude < minFixAltitude || altitude > maxFixAltitude ? null : altitude,
  );
}

/// A queued fix with the vehicle chosen when it was taken (null: the person)
class _Queued {
  _Queued(this.fix, this.vehicle);

  final Fix fix;
  final int? vehicle;
}

/// Sends the fixes of the phone in batches (POST /api/phones/positions with the upload
/// token), at most every [uploadEvery]; while the network is missing they stay queued, also
/// on file ([store]) so that a restart of the service doesn't lose them. A request without
/// answer gives up after [requestTimeout]; after a failure the queue is tried again by itself
/// ([retryFirst], doubling up to [retryMax]), also when no new fix comes. When the phone
/// stands still the last fix is sent again every [keepAlive]: the friends see that the
/// position is current; only a fix of this run, with the location still on ([located]) and for the
/// same vehicle: an old one isn't where the phone is now. The battery level of the phone goes with the positions when it
/// changes. During a [pause] the fixes are dropped and the friends see the end of the pause.
/// From the vehicle ([drive]) the fixes become positions of that car: each queued fix keeps
/// the choice made when it was taken. The car can also be recognized: while the Bluetooth of a
/// car linked to a vehicle is connected ([bluetooth], [linkBluetooth]) the fixes go to that
/// vehicle, otherwise while Android Auto is connected ([car]) to the vehicle chosen for it
/// ([carVehicle]); when a car is recognized a pause ends: in the car the positions are the
/// car's. Only in the car ([onlyInCar]) the fixes outside a recognized car are dropped (the
/// service turns the GPS off, [PhoneStatus.waiting]). When the car stays unrecognized for
/// [leaveAfter] the server is told that the phone left its vehicle ("parked", after the fixes
/// in the car): it proposes the parking. Runs in the background service, without the app.
class PhoneUploader {
  PhoneUploader(
    this.config,
    this._fixes, {
    http.Client? client,
    this.uploadEvery = const Duration(seconds: 15),
    this.keepAlive = const Duration(minutes: 5),
    this.requestTimeout = const Duration(seconds: 30),
    this.retryFirst = const Duration(seconds: 15),
    this.retryMax = const Duration(minutes: 5),
    this.leaveAfter = const Duration(minutes: 2),
    this.onStatus,
    this.battery,
    this.located,
    this.store,
  }) : _http = client ?? http.Client(),
        vehicleId = config.vehicleId,
        carVehicleId = config.carVehicleId,
        bluetoothVehicles = config.bluetoothVehicles,
        onlyInCar = config.onlyInCar;

  static const maxQueue = 2000;
  static const _batch = 100;

  final PhoneConfig config;
  final Stream<Fix> _fixes;
  final http.Client _http;
  final Duration uploadEvery;
  final Duration? keepAlive;
  final Duration requestTimeout;
  final Duration retryFirst;
  final Duration retryMax;

  /// A car not recognized for this long has been left (a short drop of the Bluetooth isn't)
  final Duration leaveAfter;
  final void Function(PhoneStatus status)? onStatus;

  /// Battery level of the phone (%), null when unknown
  final Future<int?> Function()? battery;

  /// Whether the location of the phone is on and allowed, null: always
  final Future<bool> Function()? located;

  /// Copy of the queue on file, null: only in memory
  final PhoneQueueStore? store;

  Fix? lastFix;
  DateTime? lastSent;
  bool gone = false;
  DateTime? pausedUntil;
  int? vehicleId;
  int? carVehicleId;

  /// Android Auto connected to the phone
  bool inCar = false;

  /// Vehicle of each Bluetooth address of a car
  Map<String, int> bluetoothVehicles;

  /// No positions while no car is recognized
  bool onlyInCar;

  /// Bluetooth addresses connected now
  Set<String> _bluetooth = const {};

  /// The vehicle left and when, until the server knows it
  ({int vehicle, DateTime time})? _parked;
  Timer? _leaving;
  final _queue = <_Queued>[];

  /// The last fix as it was queued, while it says where the phone is now ([_repeatLast])
  _Queued? _current;

  StreamSubscription<Fix>? _subscription;
  Timer? _upload;
  Timer? _alive;
  Timer? _resume;
  Timer? _retry;
  Duration? _retryDelay;
  bool _sending = false;
  bool _stopped = false;
  bool _discarded = false;
  // Changes of the pause, and the last one the server knows
  int _pauseVersion = 0;
  int _pauseSent = 0;
  int? _batterySent;
  // The queue and the pause read back from the file: the first fix and upload wait for them
  Future<void>? _restored;
  bool _ready = false;
  // Writes of the file one at a time, the last state wins
  Future<void>? _saving;
  bool _saveAgain = false;

  /// The fixes waiting to be sent, oldest first
  List<Fix> get queue => [for (final item in _queue) item.fix];

  PhoneStatus get status =>
      PhoneStatus(
          lastFix: lastFix,
          queued: _queue.length,
          gone: gone,
          pausedUntil: pausedUntil,
          vehicleId: vehicleId,
          inCar: inCar,
          autoVehicleId: autoVehicleId,
          bluetoothDevice: bluetoothDevice,
          waiting: waiting);

  /// The configuration with the choices made since the start, to keep for a restart
  PhoneConfig get current => config.withChoices(vehicle: vehicleId, car: carVehicleId, bluetooth: bluetoothVehicles, onlyInCar: onlyInCar);

  /// The Bluetooth of a linked car connected now (the first linked one when there are more)
  String? get bluetoothDevice => bluetoothVehicles.keys.where(_bluetooth.contains).firstOrNull;

  /// The vehicle recognized now: by the Bluetooth of the car, otherwise by Android Auto
  int? get autoVehicleId => bluetoothDevice != null ? bluetoothVehicles[bluetoothDevice] : inCar ? carVehicleId : null;

  /// Where a fix goes now: the vehicle recognized, otherwise the choice
  int? get _target => autoVehicleId ?? vehicleId;

  bool get paused => pausedUntil != null && pausedUntil!.isAfter(DateTime.now());

  /// Only in the car, and no car recognized now
  bool get waiting => onlyInCar && autoVehicleId == null;

  void start() {
    _restored = _restore().whenComplete(() => _ready = true);
    _subscription = _fixes.listen(_onFix);
    // Waiting for the car from the start: the app and the notification show it
    if (waiting) onStatus?.call(status);
    if (keepAlive != null) _alive = Timer.periodic(keepAlive!, (_) => _repeatLast());
  }

  /// [discard]: the sharing was turned off (by the user, at the logout), nothing more is sent nor
  /// written. Otherwise (reboot, update of the app) the queue stays on file for the next start
  void stop({bool discard = false}) {
    _stopped = true;
    if (discard) {
      _discarded = true;
      _queue.clear();
      _parked = null;
    }
    _subscription?.cancel();
    _subscription = null;
    _upload?.cancel();
    _alive?.cancel();
    _resume?.cancel();
    _retry?.cancel();
    _leaving?.cancel();
  }

  /// Stops the positions for [duration] (null: sharing again now)
  void pause(Duration? duration) {
    _resume?.cancel();
    pausedUntil = duration == null ? null : DateTime.now().add(duration);
    if (duration != null) _resume = Timer(duration, () => pause(null));
    _current = null;
    _pauseVersion++;
    // Kept on file: a restart of the service must not end the pause
    _save();
    onStatus?.call(status);
    flush();
  }

  /// From now on the positions of [id] (a vehicle of the user), null: of the person
  void drive(int? id) {
    vehicleId = id;
    onStatus?.call(status);
  }

  /// The vehicle while Android Auto is connected, null: the choice of [drive] also in the car
  void carVehicle(int? id) {
    carVehicleId = id;
    onStatus?.call(status);
  }

  /// Android Auto connected or not
  void car(bool connected) {
    if (connected == inCar) return;
    final before = autoVehicleId;
    inCar = connected;
    _recognized(before);
  }

  /// The Bluetooth addresses connected now
  void bluetooth(Set<String> connected) {
    if (connected.length == _bluetooth.length && connected.containsAll(_bluetooth)) return;
    final before = autoVehicleId;
    _bluetooth = connected;
    _recognized(before);
  }

  /// The vehicles of the Bluetooth of the cars
  void linkBluetooth(Map<String, int> vehicles) {
    bluetoothVehicles = vehicles;
    onStatus?.call(status);
  }

  /// Positions only while a car is recognized, or always
  void carOnly(bool value) {
    onlyInCar = value;
    onStatus?.call(status);
  }

  /// A car recognized now, none before: a pause ends. No car any more: left after [leaveAfter]
  void _recognized(int? before) {
    final now = autoVehicleId;
    if (now != null) {
      _leaving?.cancel();
    } else if (before != null) {
      final time = DateTime.now();
      _leaving?.cancel();
      _leaving = Timer(leaveAfter, () {
        _parked = (vehicle: before, time: time);
        _save();
        flush();
      });
    }
    if (before == null && now != null && pausedUntil != null) {
      pause(null);
    } else {
      onStatus?.call(status);
    }
  }

  Future<void> _onFix(Fix fix) async {
    // The pause of before a restart, if any, comes first
    if (!_ready) await _restored;
    if (paused || waiting || _stopped) return;
    final valid = sanitizeFix(fix);
    if (valid == null) return;
    lastFix = valid;
    _queue.add(_Queued(valid, _target));
    _current = _queue.last;
    if (_queue.length > maxQueue) _queue.removeRange(0, _queue.length - maxQueue);
    _save();
    final since = lastSent == null ? null : DateTime.now().difference(lastSent!);
    if (since == null || since >= uploadEvery) {
      flush();
    } else if (_upload?.isActive != true) {
      _upload = Timer(uploadEvery - since, flush);
    }
    onStatus?.call(status);
  }

  /// Still here: the last fix with the current time
  Future<void> _repeatLast() async {
    // The car got in or out of meanwhile: the fix of before isn't the position of the other one
    if (waiting || _current?.vehicle != _target) _current = null;
    final last = _current;
    if (last == null || _queue.isNotEmpty || paused) return;
    if (located != null && !await located!()) {
      // Moved with the location off: only a new fix tells where
      _current = null;
      return;
    }
    if (_current != last || last.vehicle != _target) return;
    final fix = last.fix;
    _onFix((time: DateTime.now(), lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy, speed: 0, altitude: fix.altitude));
  }

  /// [bare]: without the state of the phone (battery, pause, car left), refused by the server
  Future<void> flush({bool bare = false}) async {
    await _restored;
    if (_discarded || _sending || (_queue.isEmpty && _pauseVersion == _pauseSent && _parked == null) || gone) return;
    _sending = true;
    _retry?.cancel();
    final batch = _queue.take(_batch).toList();
    final pauseVersion = _pauseVersion;
    // With the last batch: the server proposes the parking where the car was last seen
    final parked = _queue.length <= _batch ? _parked : null;
    var sent = false, again = false;
    try {
      // A level that doesn't come is left out
      final level = await battery?.call().then<int?>((value) => value).timeout(const Duration(seconds: 5), onTimeout: () => null);
      final response = await _http
          .post(
            Uri.parse('${config.server}/api/phones/positions'),
            headers: {'content-type': 'application/json', 'authorization': 'Bearer ${config.token}'},
            body: jsonEncode({
              if (!bare && level != null && level != _batterySent) 'battery': level,
              if (!bare && pauseVersion != _pauseSent) 'pausedUntil': pausedUntil?.toUtc().toIso8601String(),
              if (!bare && parked != null) 'parked': {'vehicleId': parked.vehicle, 'time': parked.time.toUtc().toIso8601String()},
              'positions': [
                for (final item in batch)
                  {
                    'vehicleId': ?item.vehicle,
                    'time': item.fix.time.toUtc().toIso8601String(),
                    'lat': item.fix.lat,
                    'lon': item.fix.lon,
                    'accuracy': item.fix.accuracy,
                    'speed': item.fix.speed,
                    'altitude': item.fix.altitude,
                  },
              ],
            }),
          )
          .timeout(requestTimeout);
      // Stopped while waiting for the answer: a new service may already use the file
      if (_discarded) return;
      final refused = response.statusCode < 400 ? null : _errorOf(response.body);
      if (response.statusCode == 401 && refused == 'invalid_token') {
        // The service stopped or started again meanwhile: the token is of before
        if (_stopped) return;
        // Phone deleted or a new token elsewhere: nothing more to send
        gone = true;
        _queue.clear();
        _save();
        stop();
      } else if (response.statusCode == 400 && refused == 'validation' && !bare && batch.isNotEmpty) {
        // Maybe only the state is wrong (a pause too long with the clock of the phone): the
        // positions once more, alone
        again = true;
      } else if (response.statusCode < 300 || (response.statusCode == 400 && refused == 'validation')) {
        // An invalid batch is never accepted: dropped instead of blocking the queue. Any other
        // refusal (a proxy, a server in error) keeps it. The fixes sent go by identity: the oldest
        // ones may have left the queue meanwhile (full)
        final done = batch.toSet();
        _queue.removeWhere(done.contains);
        lastSent = DateTime.now();
        sent = true;
        _batterySent = level ?? _batterySent;
        // Changed again while sending: the new state goes with the next request
        _pauseSent = pauseVersion;
        if (identical(_parked, parked)) _parked = null;
        _save();
      }
    } on Exception {
      // Offline or no answer in time: tried again below
    } finally {
      _sending = false;
    }
    if (again) return flush(bare: true);
    onStatus?.call(status);
    if (sent) {
      _retryDelay = null;
      if ((_queue.isEmpty && _parked == null) || _stopped) return;
      // A long offline queue goes in consecutive batches; fixes arrived while sending at the
      // next period
      if (batch.length == _batch) {
        await flush();
      } else if (_upload?.isActive != true) {
        _upload = Timer(uploadEvery, flush);
      }
    } else if (!gone && !_stopped) {
      // Also without new fixes (phone still, no network): again later, waiting longer each time
      final delay = _retryDelay = _retryDelay == null ? retryFirst : _retryDelay! * 2 > retryMax ? retryMax : _retryDelay! * 2;
      _retry?.cancel();
      _retry = Timer(delay, flush);
    }
  }

  /// The code of a refusal of the backend, null when the answer isn't its own (a proxy)
  static String? _errorOf(String body) {
    try {
      final json = jsonDecode(body);
      return json is Map && json['error'] is String ? json['error'] as String : null;
    } on FormatException {
      return null;
    }
  }

  /// The queue saved on file for this phone of this user (a file of another phone is ignored)
  void _save() {
    if (store == null || _discarded) return;
    if (_saving != null) {
      _saveAgain = true;
      return;
    }
    _saving = () async {
      do {
        _saveAgain = false;
        try {
          await store!.write(jsonEncode({
            'server': config.server,
            'userId': config.userId,
            'deviceId': config.deviceId,
            'pausedUntil': ?pausedUntil?.millisecondsSinceEpoch,
            if (_parked case final parked?) 'parked': [parked.vehicle, parked.time.millisecondsSinceEpoch],
            'fixes': [
              for (final item in _queue)
                [item.fix.time.millisecondsSinceEpoch, item.fix.lat, item.fix.lon, item.fix.accuracy, item.fix.speed, item.fix.altitude, item.vehicle],
            ],
          }));
        } on Exception {
          // Storage full or not writable: the queue stays in memory
        }
      } while (_saveAgain && !_discarded);
      _saving = null;
    }();
  }

  /// Waits for the writes of the file (tests, end of the service)
  Future<void> saved() async {
    while (_saving != null) {
      await _saving;
    }
  }

  /// Fixes of the queue saved before a restart, ahead of the new ones, with the pause and the
  /// car left still to be told to the server
  Future<void> _restore() async {
    final text = await store?.read().catchError((Object _) => null);
    if (text == null) return;
    try {
      final json = jsonDecode(text);
      if (json is! Map || json['server'] != config.server || json['userId'] != config.userId || json['deviceId'] != config.deviceId) return;
      if (json['pausedUntil'] case final int time when _pauseVersion == 0) {
        final left = DateTime.fromMillisecondsSinceEpoch(time).difference(DateTime.now());
        if (left > Duration.zero) {
          pausedUntil = DateTime.fromMillisecondsSinceEpoch(time);
          _resume = Timer(left, () => pause(null));
          onStatus?.call(status);
        }
        // The server hears it again: it may not have known, or the pause ended meanwhile
        _pauseVersion++;
      }
      if (json['parked'] case [final int vehicle, final int time]) {
        _parked ??= (vehicle: vehicle, time: DateTime.fromMillisecondsSinceEpoch(time));
      }
      final restored = <_Queued>[
        for (final item in json['fixes'] as List)
          if (item case [final int time, final num lat, final num lon, final num accuracy, final num? speed, final num? altitude, final int? vehicle])
            if (sanitizeFix((
              time: DateTime.fromMillisecondsSinceEpoch(time),
              lat: lat.toDouble(),
              lon: lon.toDouble(),
              accuracy: accuracy.toDouble(),
              speed: speed?.toDouble(),
              altitude: altitude?.toDouble(),
            ))
                case final fix?)
              _Queued(fix, vehicle),
      ];
      _queue.insertAll(0, restored);
      if (_queue.length > maxQueue) _queue.removeRange(0, _queue.length - maxQueue);
      lastFix ??= restored.lastOrNull?.fix;
      if (restored.isEmpty && _pauseVersion == _pauseSent && _parked == null) return;
    } on Object {
      // Not a queue (a file cut by a crash): nothing to restore
      return;
    }
    onStatus?.call(status);
    // Sent without waiting for a new fix (the phone may be still); this upload waits for the
    // end of the restore
    unawaited(flush());
  }
}
