import 'dart:async';
import 'dart:convert';

import 'package:battery_plus/battery_plus.dart';
import 'package:car_connection/car_connection.dart' as cars;
import 'package:flutter/foundation.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:geolocator/geolocator.dart';
import 'package:path_provider/path_provider.dart';

import 'phone_queue.dart';
import 'phone_tracker.dart';
import 'phone_uploader.dart';

// Android foreground service of the phone sharing (flutter_foreground_task): it runs in
// its own isolate, so it keeps sending when the app is closed from the recent apps, and
// starts again after a reboot or an update of the app (with the position allowed "all
// the time"). It also recognizes the car, by its Bluetooth or Android Auto
// (packages/car_connection), with the app closed too; sharing only in the car, the GPS stays
// off until a car is recognized. Excluded from the coverage: it needs a real phone.

const _configKey = 'phone.config';
const _labelsKey = 'phone.labels';
const _tokenKey = 'phone.token';
const _serviceId = 4100;

// The upload token stays in the encrypted storage of the system (key in the Android Keystore,
// as the session of the app), the rest of the configuration in the preferences of
// flutter_foreground_task; the service isolate reads both. The app is excluded from the
// Android backups (AndroidManifest.xml, data_extraction_rules.xml).
const _secure = FlutterSecureStorage();

Future<void> _saveConfig(PhoneConfig config) async {
  await _secure.write(key: _tokenKey, value: config.token);
  await FlutterForegroundTask.saveData(key: _configKey, value: jsonEncode(config.toJson()..remove('token')));
}

/// The configuration saved by the app, null when there is none or the token can't be read
Future<PhoneConfig?> _readConfig() async {
  final stored = await FlutterForegroundTask.getData<String>(key: _configKey);
  if (stored == null) return null;
  String? token;
  try {
    token = await _secure.read(key: _tokenKey);
  } on Exception {
    return null;
  }
  final json = jsonDecode(stored);
  if (token == null || json is! Map) return null;
  return PhoneConfig.fromJson({...json, 'token': token});
}

Future<void> _forgetConfig() async {
  await FlutterForegroundTask.removeData(key: _configKey);
  try {
    await _secure.delete(key: _tokenKey);
  } on Exception {
    // Storage not readable: the token is useless without the configuration
  }
}

/// File of the fixes not sent yet, in the private folder of the app
Future<FilePhoneQueueStore> _queueStore() async => FilePhoneQueueStore('${(await getApplicationSupportDirectory()).path}/phone_queue.json');

/// Fixes of the fused provider: one every 15 s or every 20 m
Stream<Fix> _positions() => Geolocator.getPositionStream(
      locationSettings: AndroidSettings(
        accuracy: LocationAccuracy.high,
        distanceFilter: 20,
        intervalDuration: const Duration(seconds: 15),
      ),
    )
        // Location turned off or permission revoked: the stream resumes with the next fix
        .handleError((Object _) {})
        .map((p) => (
              time: p.timestamp,
              lat: p.latitude,
              lon: p.longitude,
              accuracy: p.accuracy,
              // m/s, negative when unknown
              speed: p.speed >= 0 ? p.speed * 3.6 : null,
              altitude: p.altitude == 0 ? null : p.altitude,
            ));

@pragma('vm:entry-point')
void phoneTaskStart() {
  FlutterForegroundTask.setTaskHandler(_PhoneTaskHandler());
}

class _PhoneTaskHandler extends TaskHandler {
  PhoneUploader? _uploader;
  StreamSubscription<bool>? _car;
  StreamSubscription<Set<String>>? _bluetooth;
  // The fixes of the GPS go to the uploader through [_fixes]; [_gps] is null while waiting for
  // the car (GPS off)
  final _fixes = StreamController<Fix>();
  StreamSubscription<Fix>? _gps;
  Map<String, String> _labels = {};
  DateTime? _shownPause;
  bool? _shownWaiting;

  @override
  Future<void> onStart(DateTime timestamp, TaskStarter starter) async {
    final config = await _readConfig();
    if (config == null) {
      await FlutterForegroundTask.stopService();
      return;
    }
    final labels = await FlutterForegroundTask.getData<String>(key: _labelsKey);
    if (labels != null) _labels = Map<String, String>.from(jsonDecode(labels) as Map);
    final battery = Battery();
    _uploader = PhoneUploader(config, _fixes.stream, store: await _queueStore(), battery: () async {
      try {
        return await battery.batteryLevel;
      } on Exception {
        return null;
      }
    }, located: () async {
      try {
        return await Geolocator.isLocationServiceEnabled() &&
            const {LocationPermission.always, LocationPermission.whileInUse}.contains(await Geolocator.checkPermission());
      } on Exception {
        return false;
      }
    }, onStatus: (status) {
      FlutterForegroundTask.sendDataToMain(status.toJson());
      _gpsWhenNeeded(status.waiting);
      if (status.pausedUntil != _shownPause || status.waiting != _shownWaiting) _showState(status.pausedUntil, status.waiting);
      if (status.gone) {
        _forgetConfig();
        FlutterForegroundTask.stopService();
      }
    })
      ..start();
    _gpsWhenNeeded(_uploader!.waiting);
    if (_uploader!.waiting) _showState(null, true);
    // The car recognized: its Bluetooth, or Android Auto
    _car = cars.carConnected().handleError((Object _) {}).listen((connected) => _uploader?.car(connected));
    _bluetooth = cars.bluetoothConnected().handleError((Object _) {}).listen((connected) => _uploader?.bluetooth(connected));
  }

  /// The GPS on, or off while waiting for the car
  void _gpsWhenNeeded(bool waiting) {
    if (waiting) {
      _gps?.cancel();
      _gps = null;
    } else {
      _gps ??= _positions().listen(_fixes.add);
    }
  }

  /// Text and button of the notification: "Pause 1 hour" or "Resume"; waiting for the car
  void _showState(DateTime? until, bool waiting) {
    _shownPause = until;
    _shownWaiting = waiting;
    final time = until == null ? '' : '${until.hour.toString().padLeft(2, '0')}:${until.minute.toString().padLeft(2, '0')}';
    FlutterForegroundTask.updateService(
      notificationText: waiting
          ? _labels['waiting']
          : until == null
              ? _labels['text']
              : _labels['paused']?.replaceAll('{time}', time),
      notificationButtons: [
        until == null
            ? NotificationButton(id: 'pause', text: _labels['pause'] ?? 'Pause')
            : NotificationButton(id: 'resume', text: _labels['resume'] ?? 'Resume'),
      ],
    );
  }

  @override
  void onNotificationButtonPressed(String id) => _uploader?.pause(id == 'pause' ? phonePause : null);

  @override
  void onRepeatEvent(DateTime timestamp) {}

  @override
  void onReceiveData(Object data) {
    final uploader = _uploader;
    if (uploader == null) return;
    if (data == 'status') FlutterForegroundTask.sendDataToMain(uploader.status.toJson());
    // From the app: {'pause': seconds or null}
    if (data is Map && data.containsKey('pause')) {
      final seconds = data['pause'];
      uploader.pause(seconds is int ? Duration(seconds: seconds) : null);
    }
    // From the app: {'vehicle': id or null}, {'carVehicle': id or null}, {'bluetooth':
    // {address: vehicle}} and {'onlyInCar': bool}, also after a restart of the service
    if (data is Map && data['onlyInCar'] is bool) {
      uploader.carOnly(data['onlyInCar'] as bool);
      _saveConfig(uploader.current);
    }
    if (data is Map && data.containsKey('vehicle')) {
      final id = data['vehicle'];
      uploader.drive(id is int ? id : null);
      _saveConfig(uploader.current);
    }
    if (data is Map && data.containsKey('carVehicle')) {
      final id = data['carVehicle'];
      uploader.carVehicle(id is int ? id : null);
      _saveConfig(uploader.current);
    }
    if (data is Map && data['bluetooth'] is Map) {
      uploader.linkBluetooth({
        for (final MapEntry(:key, :value) in (data['bluetooth'] as Map).entries)
          if (key is String && value is int) key: value,
      });
      _saveConfig(uploader.current);
    }
  }

  @override
  Future<void> onDestroy(DateTime timestamp, bool isTimeout) async {
    await _car?.cancel();
    await _bluetooth?.cancel();
    await _gps?.cancel();
    // Without its configuration the sharing was turned off: nothing more is sent nor kept. A
    // reboot or an update of the app keep it: the last fixes are sent, or wait on file
    _uploader?.stop(discard: await _readConfig() == null);
    await _uploader?.flush();
    await _uploader?.saved();
  }
}

class ForegroundPhoneService implements PhoneService {
  ForegroundPhoneService({required String channelName}) {
    if (!supported) return;
    FlutterForegroundTask.initCommunicationPort();
    FlutterForegroundTask.addTaskDataCallback((data) {
      if (data is Map) _status.add(PhoneStatus.fromJson(data));
    });
    FlutterForegroundTask.init(
      androidNotificationOptions: AndroidNotificationOptions(channelId: 'phone_position', channelName: channelName, onlyAlertOnce: true),
      iosNotificationOptions: const IOSNotificationOptions(showNotification: false),
      foregroundTaskOptions: ForegroundTaskOptions(
        eventAction: ForegroundTaskEventAction.nothing(),
        autoRunOnBoot: true,
        autoRunOnMyPackageReplaced: true,
        allowWakeLock: true,
        allowAutoRestart: true,
        stopWithTask: false,
      ),
    );
  }

  final _status = StreamController<PhoneStatus>.broadcast();

  @override
  bool get supported => !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  @override
  Future<String?> requestPermissions() async {
    if (!await Geolocator.isLocationServiceEnabled()) return 'disabled';
    var permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied) permission = await Geolocator.requestPermission();
    if (permission == LocationPermission.denied) return 'denied';
    if (permission == LocationPermission.deniedForever) return 'deniedForever';
    // Optional: without them the notification is hidden (Android 13+) and the system may
    // stop the service sooner
    if (await FlutterForegroundTask.checkNotificationPermission() != NotificationPermission.granted) {
      await FlutterForegroundTask.requestNotificationPermission();
    }
    if (!await FlutterForegroundTask.isIgnoringBatteryOptimizations) await FlutterForegroundTask.requestIgnoreBatteryOptimization();
    return null;
  }

  @override
  Future<bool> backgroundAllowed() async => await Geolocator.checkPermission() == LocationPermission.always;

  @override
  Future<bool> requestBackground() async {
    // Android 11+: "all the time" is chosen in the settings of the app
    if (await Geolocator.requestPermission() != LocationPermission.always) await Geolocator.openAppSettings();
    return backgroundAllowed();
  }

  @override
  Future<bool> start(PhoneConfig config, {required Map<String, String> labels}) async {
    await _saveConfig(config);
    await FlutterForegroundTask.saveData(key: _labelsKey, value: jsonEncode(labels));
    if (await FlutterForegroundTask.isRunningService) await FlutterForegroundTask.stopService();
    final result = await FlutterForegroundTask.startService(
      serviceId: _serviceId,
      serviceTypes: [ForegroundServiceTypes.location],
      notificationTitle: labels['title'] ?? '',
      notificationText: labels['text'] ?? '',
      notificationButtons: [NotificationButton(id: 'pause', text: labels['pause'] ?? 'Pause')],
      callback: phoneTaskStart,
    );
    return result is ServiceRequestSuccess;
  }

  /// Stopped by the user or at the logout: the upload token is forgotten as well
  @override
  Future<void> stop() async {
    await _forgetConfig();
    await FlutterForegroundTask.stopService();
    // The fixes not sent go with the sharing
    if (supported) await (await _queueStore()).delete();
  }

  @override
  Future<bool> running() async => supported && await FlutterForegroundTask.isRunningService;

  @override
  Future<PhoneConfig?> config() async {
    if (!supported) return null;
    return _readConfig();
  }

  @override
  Stream<PhoneStatus> get status => _status.stream;

  @override
  void refresh() => FlutterForegroundTask.sendDataToTask('status');

  @override
  void pause(Duration? duration) => FlutterForegroundTask.sendDataToTask({'pause': duration?.inSeconds});

  @override
  void drive(int? vehicleId) => FlutterForegroundTask.sendDataToTask({'vehicle': vehicleId});

  @override
  void carVehicle(int? vehicleId) => FlutterForegroundTask.sendDataToTask({'carVehicle': vehicleId});

  @override
  void linkBluetooth(Map<String, int> vehicles) => FlutterForegroundTask.sendDataToTask({'bluetooth': vehicles});

  @override
  void onlyInCar(bool value) => FlutterForegroundTask.sendDataToTask({'onlyInCar': value});

  @override
  Future<bool> requestBluetooth() => cars.requestBluetooth();

  @override
  Future<List<PairedDevice>> pairedDevices() => cars.pairedDevices();
}
