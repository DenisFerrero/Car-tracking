import 'dart:async';
import 'dart:convert';

import 'package:car_connection/car_connection.dart' show PairedDevice;
import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../l10n/app_localizations.dart';
import 'api.dart';
import 'phone_uploader.dart';
import 'session.dart';

export 'package:car_connection/car_connection.dart' show PairedDevice;
export 'phone_uploader.dart' show Fix, PhoneConfig, PhoneStatus;

/// The Bluetooth of a car (address and name) linked to a vehicle of the user
typedef BluetoothLink = ({String address, String name, int vehicleId});

/// Background service that reads the position and sends it (Android: a foreground
/// service with its notification, also with the app closed and after a reboot; a fake
/// in the tests)
abstract class PhoneService {
  /// Only the Android app: a browser can't share the position in the background
  bool get supported;

  /// null when the position can be read, otherwise 'disabled', 'denied' or 'deniedForever'.
  /// Also asks for the notifications and to ignore the battery optimizations.
  Future<String?> requestPermissions();

  /// Position allowed "all the time": the sharing restarts by itself after a reboot
  Future<bool> backgroundAllowed();
  Future<bool> requestBackground();

  /// [labels]: texts of the notification (title, text, pause, resume, paused with {time})
  Future<bool> start(PhoneConfig config, {required Map<String, String> labels});
  Future<void> stop();
  Future<bool> running();

  /// Configuration of the running (or last) service
  Future<PhoneConfig?> config();

  /// State sent by the service; [refresh] asks for the current one
  Stream<PhoneStatus> get status;
  void refresh();

  /// No positions for [duration], null: sharing again
  void pause(Duration? duration);

  /// Positions of this vehicle of the user from now on, null: of the person
  void drive(int? vehicleId);

  /// Positions of this vehicle while Android Auto is connected, null: no change in the car
  void carVehicle(int? vehicleId);

  /// Positions of these vehicles while the Bluetooth of their car is connected
  void linkBluetooth(Map<String, int> vehicles);

  /// Positions only while a car is recognized (GPS off otherwise), or always
  void onlyInCar(bool value);

  /// The permission "Nearby devices" (Android 12+), asked when missing; true when granted
  Future<bool> requestBluetooth();

  /// The Bluetooth devices paired with the phone
  Future<List<PairedDevice>> pairedDevices();
}

/// Pause chosen from the notification or from the app
const phonePause = Duration(hours: 1);

/// Shares the position of this phone, without a tracker. The phone is a device of the
/// user (POST /api/phones) with its own upload token: the background service sends the
/// positions with it, without the app (PhoneUploader).
///
/// The choice is kept per user on the phone: the logout, or a session that the server says is
/// over, stops the service, the login starts it again. A server that doesn't answer doesn't.
class PhoneTracker extends ChangeNotifier {
  PhoneTracker(this._api, this._session, this._service) {
    _session.addListener(_onSession);
    _statusSubscription = _service.status.listen(_onStatus);
  }

  final ApiClient _api;
  final Session _session;
  final PhoneService _service;

  int? _userId;

  /// The server of [_userId], null until the session is known
  String? _server;
  int? deviceId;
  bool sharing = false;
  PhoneStatus status = const PhoneStatus();
  bool background = false;

  /// The phone was deleted (or shared from another phone): sharing stopped
  bool gone = false;

  late final StreamSubscription<PhoneStatus> _statusSubscription;

  bool get supported => _service.supported;

  String get _deviceKey => 'phone.$_userId.device';
  String get _sharingKey => 'phone.$_userId.sharing';
  String get _vehicleKey => 'phone.$_userId.vehicle';
  String get _carKey => 'phone.$_userId.car';
  String get _bluetoothKey => 'phone.$_userId.bluetooth';
  String get _onlyInCarKey => 'phone.$_userId.onlyInCar';

  /// Shared from this vehicle of the user, null: the position of the person
  int? vehicleId;

  /// Shared from this vehicle while Android Auto is connected, null: no change in the car
  int? carVehicleId;

  /// Android Auto connected now (while sharing)
  bool get inCar => sharing && status.inCar;

  /// The Bluetooth of the cars linked to the vehicles
  List<BluetoothLink> bluetoothLinks = const [];

  /// Positions only while a car is recognized: its Bluetooth or Android Auto
  bool onlyInCar = false;

  /// A car can be recognized: a Bluetooth linked or a vehicle for Android Auto
  bool get canRecognizeCar => bluetoothLinks.isNotEmpty || carVehicleId != null;

  /// Sharing only in the car and no car recognized now: nothing sent, the GPS off
  bool get waiting => sharing && status.waiting;

  /// The vehicle recognized now (Bluetooth of a car, Android Auto), while sharing
  int? get autoVehicleId => sharing ? status.autoVehicleId : null;

  /// The Bluetooth by which the car is recognized now, while sharing
  String? get bluetoothDevice => sharing ? status.bluetoothDevice : null;

  Map<String, int> get _bluetoothVehicles => {for (final link in bluetoothLinks) link.address: link.vehicleId};

  static const _serverKey = 'phone.server';

  /// Changes of the session one at a time: a logout during a start stops what it started
  Future<void> _following = Future.value();

  void _onSession() => _following = _following.then((_) => _follow());

  int? get _sessionUser => _session.loggedIn ? _session.user?.id : null;

  /// The session is still the one being followed (it can change at each await)
  bool get _same => _sessionUser == _userId && _api.baseUrl == _server;

  /// The choices are of the users of one server: another one has other users and devices with
  /// the same numbers
  Future<void> _forgetOtherServer(SharedPreferences prefs, String server) async {
    final before = prefs.getString(_serverKey);
    if (before == server) return;
    if (before != null) {
      for (final key in prefs.getKeys().where(RegExp(r'^phone\.\d+\.').hasMatch).toList()) {
        await prefs.remove(key);
      }
    }
    await prefs.setString(_serverKey, server);
  }

  Future<void> _follow() async {
    if (!supported || !_session.ready || _session.unreachable) return;
    final user = _sessionUser;
    final server = _api.baseUrl;
    if (user == _userId && server == _server) return;
    _userId = user;
    _server = server;
    deviceId = null;
    sharing = false;
    status = const PhoneStatus();
    final config = await _service.config();
    if (user == null) {
      // Logout: the service stops, the choice stays for the next login. Also with the service
      // not running: its token would start it again after a reboot of the phone
      await _service.stop();
      notifyListeners();
      return;
    }
    final prefs = await SharedPreferences.getInstance();
    await _forgetOtherServer(prefs, server);
    deviceId = prefs.getInt(_deviceKey);
    final same = config != null && config.server == server && config.userId == user && config.deviceId == deviceId;
    vehicleId = prefs.getInt(_vehicleKey);
    carVehicleId = prefs.getInt(_carKey);
    bluetoothLinks = _readLinks(prefs.getString(_bluetoothKey));
    onlyInCar = prefs.getBool(_onlyInCarKey) ?? false;
    if (await _service.running()) {
      if (same) {
        sharing = true;
        _service.refresh();
      } else {
        // Started by another user of this phone, or for another server
        await _service.stop();
      }
    }
    if (!sharing && deviceId != null && prefs.getBool(_sharingKey) == true && await _service.requestPermissions() == null && _same) {
      try {
        await _start(same ? config.token : null);
      } on ApiException catch (error) {
        // Of another session meanwhile: it says nothing about this phone
        if (error.status == 404 && _same) await _gone();
      }
    }
    background = await _service.backgroundAllowed();
    notifyListeners();
  }

  void _onStatus(PhoneStatus next) {
    status = next;
    if (next.gone && deviceId != null) {
      _gone();
    } else {
      notifyListeners();
    }
  }

  Future<void> _gone() async {
    gone = true;
    await forget();
  }

  /// Starts the service, with a new upload token when [token] is null
  Future<void> _start(String? token) async {
    final id = deviceId!;
    token ??= (await _api.post('/api/phones/$id/token', {}) as Map<String, dynamic>)['uploadToken'] as String;
    // Logged out while asking: nothing to start
    if (!_same) return;
    final l = lookupAppLocalizations(Locale(_session.language));
    final config = PhoneConfig(
        server: _api.baseUrl,
        userId: _userId!,
        deviceId: id,
        token: token,
        vehicleId: vehicleId,
        carVehicleId: carVehicleId,
        bluetoothVehicles: _bluetoothVehicles,
        onlyInCar: onlyInCar);
    sharing = await _service.start(config, labels: {
      'title': l.phoneNotificationTitle,
      'text': l.phoneNotificationText,
      'pause': l.phonePauseHour,
      'resume': l.phoneResume,
      'paused': l.phonePausedUntil('{time}'),
      'waiting': l.phoneNotificationWaiting,
    });
  }

  bool get paused => status.pausedUntil?.isAfter(DateTime.now()) ?? false;

  /// One hour without positions (null: sharing again now)
  void pause(Duration? duration) => _service.pause(duration);

  /// Shares from the vehicle [id] (null: as a person), also while sharing; kept for the
  /// next times
  Future<void> drive(int? id) async {
    vehicleId = id;
    final prefs = await SharedPreferences.getInstance();
    if (id == null) {
      await prefs.remove(_vehicleKey);
    } else {
      await prefs.setInt(_vehicleKey, id);
    }
    if (sharing) _service.drive(id);
    notifyListeners();
  }

  /// Shares from the vehicle [id] while Android Auto is connected (null: no change in the
  /// car), also while sharing; kept for the next times
  Future<void> driveInCar(int? id) async {
    carVehicleId = id;
    final prefs = await SharedPreferences.getInstance();
    if (id == null) {
      await prefs.remove(_carKey);
    } else {
      await prefs.setInt(_carKey, id);
    }
    if (sharing) _service.carVehicle(id);
    await _carStillRecognized();
    notifyListeners();
  }

  /// Shares only while a car is recognized (true) or always; kept for the next times
  Future<void> shareOnlyInCar(bool value) async {
    onlyInCar = value;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_onlyInCarKey, value);
    if (sharing) _service.onlyInCar(value);
    notifyListeners();
  }

  /// No car can be recognized any more: sharing only in the car would never send anything
  Future<void> _carStillRecognized() async {
    if (onlyInCar && !canRecognizeCar) await shareOnlyInCar(false);
  }

  /// The links saved on the phone, none when unreadable
  static List<BluetoothLink> _readLinks(String? text) {
    try {
      return [
        for (final item in jsonDecode(text ?? '[]') as List)
          if (item case {'address': final String address, 'name': final String name, 'vehicleId': final int vehicleId})
            (address: address, name: name, vehicleId: vehicleId),
      ];
    } on FormatException {
      return const [];
    }
  }

  Future<void> _saveLinks(List<BluetoothLink> links) async {
    bluetoothLinks = links;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_bluetoothKey,
        jsonEncode([for (final link in links) {'address': link.address, 'name': link.name, 'vehicleId': link.vehicleId}]));
    if (sharing) _service.linkBluetooth(_bluetoothVehicles);
    await _carStillRecognized();
    notifyListeners();
  }

  /// The devices paired with the phone, the cars first; null when the permission is refused
  Future<List<PairedDevice>?> pairedDevices() async {
    if (!await _service.requestBluetooth()) return null;
    final devices = await _service.pairedDevices();
    return [...devices.where((device) => device.car), ...devices.where((device) => !device.car)];
  }

  /// Shares from the vehicle [vehicleId] while the Bluetooth [device] is connected (one vehicle
  /// per Bluetooth: a new link replaces the old one); kept for the next times
  Future<void> linkBluetooth(PairedDevice device, int vehicleId) => _saveLinks([
        for (final link in bluetoothLinks)
          if (link.address != device.address) link,
        (address: device.address, name: device.name, vehicleId: vehicleId),
      ]);

  Future<void> unlinkBluetooth(String address) => _saveLinks([
        for (final link in bluetoothLinks)
          if (link.address != address) link,
      ]);

  /// A vehicle deleted: no choice nor link points to it any more
  Future<void> vehicleRemoved(int id) async {
    if (vehicleId == id) await drive(null);
    if (carVehicleId == id) await driveInCar(null);
    if (bluetoothLinks.any((link) => link.vehicleId == id)) {
      await _saveLinks([
        for (final link in bluetoothLinks)
          if (link.vehicleId != id) link,
      ]);
    }
  }

  /// Creates the phone at the first use, then starts the service. Returns the reason of
  /// a refused permission.
  Future<String?> enable({required String name, required String color}) async {
    final refused = await _service.requestPermissions();
    if (refused != null) return refused;
    final prefs = await SharedPreferences.getInstance();
    String? token;
    if (deviceId == null) {
      final created = await _api.post('/api/phones', {'name': name, 'color': color}) as Map<String, dynamic>;
      deviceId = created['id'] as int;
      token = created['uploadToken'] as String;
      await prefs.setInt(_deviceKey, deviceId!);
    }
    gone = false;
    try {
      await _start(token);
    } on ApiException catch (error) {
      // Deleted meanwhile from another device: a new phone at the next start
      if (error.status == 404 && _same) {
        await _gone();
        return null;
      }
      rethrow;
    }
    if (!_same) return null;
    await prefs.setBool(_sharingKey, true);
    background = await _service.backgroundAllowed();
    notifyListeners();
    return null;
  }

  /// "Allow all the time": the sharing restarts after a reboot
  Future<void> allowBackground() async {
    background = await _service.requestBackground();
    notifyListeners();
  }

  /// Back from the settings of the system
  Future<void> checkBackground() async {
    if (!supported) return;
    background = await _service.backgroundAllowed();
    notifyListeners();
  }

  Future<void> disable() async {
    await _service.stop();
    sharing = false;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_sharingKey, false);
    notifyListeners();
  }

  /// The phone was deleted: the next start creates a new one
  Future<void> forget() async {
    if (sharing || await _service.running()) await _service.stop();
    sharing = false;
    deviceId = null;
    status = const PhoneStatus();
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_deviceKey);
    await prefs.setBool(_sharingKey, false);
    notifyListeners();
  }

  @override
  void dispose() {
    _statusSubscription.cancel();
    _session.removeListener(_onSession);
    super.dispose();
  }
}
