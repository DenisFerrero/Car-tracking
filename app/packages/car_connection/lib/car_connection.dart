import 'package:flutter/services.dart';

/// Android Auto on this phone: true while it projects on the screen of a car (wired or
/// wireless), then every change. False without Android Auto; nothing on other platforms.
Stream<bool> carConnected() =>
    const EventChannel('car_tracking/car_connection').receiveBroadcastStream().map((value) => value == true).distinct();

/// A Bluetooth device paired with the phone; [car]: it says it's a car (car audio, hands-free)
typedef PairedDevice = ({String address, String name, bool car});

const _bluetooth = MethodChannel('car_tracking/car_bluetooth');

/// Addresses of the Bluetooth devices connected now, then every change (empty without the
/// permission or with the Bluetooth off)
Stream<Set<String>> bluetoothConnected() => const EventChannel('car_tracking/car_bluetooth/connected')
    .receiveBroadcastStream()
    .map((value) => {for (final address in value as List) address as String});

/// The permission "Nearby devices" (Android 12+) granted
Future<bool> bluetoothAllowed() async => await _bluetooth.invokeMethod<bool>('allowed') ?? false;

/// Asks for the permission when missing; true when granted
Future<bool> requestBluetooth() async => await _bluetooth.invokeMethod<bool>('request') ?? false;

/// The devices paired with the phone, empty without the permission
Future<List<PairedDevice>> pairedDevices() async => [
      for (final device in await _bluetooth.invokeListMethod<Map<dynamic, dynamic>>('paired') ?? const <Map<dynamic, dynamic>>[])
        (address: device['address'] as String, name: device['name'] as String, car: device['car'] == true),
    ];
