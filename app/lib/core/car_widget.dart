import 'package:car_widget/car_widget.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../l10n/app_localizations.dart';
import 'api.dart';
import 'format.dart';
import 'models.dart';

export 'package:car_widget/car_widget.dart' show CarWidgetState;

/// The widget of the home screen of Android: its state written by the app, the page asked by a
/// tap on it. Null on the web.
typedef CarWidgetHost = ({Future<void> Function(CarWidgetState? state) update, Future<String?> Function() takeRoute});

final carWidgetHostProvider = Provider<CarWidgetHost?>((ref) =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android ? (update: updateCarWidget, takeRoute: takeCarWidgetRoute) : null);

const carWidgetDeviceKey = 'carWidget.device';

/// The car shown by the widget on this phone (null: none chosen)
final carWidgetDeviceProvider = FutureProvider<int?>((ref) async => (await SharedPreferences.getInstance()).getInt(carWidgetDeviceKey));

/// Shows [id] in the widget (null: none)
Future<void> chooseCarWidgetDevice(WidgetRef ref, int? id) async {
  final prefs = await SharedPreferences.getInstance();
  if (id == null) {
    await prefs.remove(carWidgetDeviceKey);
  } else {
    await prefs.setInt(carWidgetDeviceKey, id);
  }
  ref.invalidate(carWidgetDeviceProvider);
}

/// What the widget shows of a car. Moving: the speed, then where it is. Standing: where it is
/// (or since when, without the address), then since when and the parking with the end of the
/// ticket, or the time of the last update. The alarm of the car first of all.
CarWidgetState carWidgetState(AppLocalizations l, Device device, Map<String, dynamic>? parking, DateTime now, {String? address}) {
  final position = device.lastPosition;
  final moving = position != null && position.status == TrackStatus.moving && now.difference(position.time) < const Duration(minutes: 10);
  final stopped = position == null ? null : l.widgetStopped(formatTime(position.time));
  final end = parking?['expiresAt'] == null ? null : DateTime.parse(parking!['expiresAt'] as String).toLocal();
  final updated = device.lastSeenAt ?? position?.time;
  final when = parking != null
      ? end != null && end.isAfter(now)
          ? l.widgetParkingUntil(formatTime(end))
          : l.widgetParked
      : updated == null
          ? null
          : l.widgetUpdated(formatTime(updated));
  final String status;
  final List<String?> detail;
  if (device.carAlarmActive) {
    status = l.widgetCarAlarm;
    detail = [address, when];
  } else if (position == null) {
    status = l.widgetNoPosition;
    detail = [when];
  } else if (moving) {
    status = l.widgetMoving('${position.speed ?? 0}');
    detail = [address ?? when];
  } else if (address != null) {
    status = address;
    detail = [stopped, parking != null ? when : null];
  } else {
    status = stopped!;
    detail = [when];
  }
  return (
    name: device.name,
    status: status,
    detail: detail.whereType<String>().join(' · '),
    alarm: device.carAlarmActive,
    route: '/devices/${device.id}',
  );
}

/// The state of the car of the widget from the server, with the address of its position; null
/// when the car is gone (removed, share ended)
Future<CarWidgetState?> readCarWidget(ApiClient api, AppLocalizations l, int id, [DateTime? now]) async {
  try {
    final device = Device.fromJson(await api.get('/api/devices/$id') as Map<String, dynamic>);
    final parking = device.isPhone ? null : (await api.get('/api/devices/$id/parking') as Map<String, dynamic>)['parking'] as Map<String, dynamic>?;
    final position = device.lastPosition;
    String? address;
    if (position?.lat != null && position?.lon != null) {
      try {
        final place = await api.get('/api/places', {'lat': '${position!.lat}', 'lon': '${position.lon}'}) as Map<String, dynamic>;
        address = place['address'] as String?;
      } on ApiException {
        // Only a help: the state without it
      }
    }
    return carWidgetState(l, device, parking, now ?? DateTime.now(), address: address);
  } on ApiException catch (error) {
    if (error.status == 403 || error.status == 404) return null;
    rethrow;
  }
}

/// At the end of the session: the widget shows nothing more of the account, the next one chooses its car
Future<void> clearCarWidget(Future<void> Function(CarWidgetState? state) update) async {
  await (await SharedPreferences.getInstance()).remove(carWidgetDeviceKey);
  await update(null);
}

/// The widget drawn again from the server with the app closed, at a silent push for [deviceId]
/// (push_io.dart); nothing when the widget shows another car
Future<void> refreshCarWidget(ApiClient api, AppLocalizations l, int deviceId, Future<void> Function(CarWidgetState? state) update) async {
  final id = (await SharedPreferences.getInstance()).getInt(carWidgetDeviceKey);
  if (id != deviceId || !api.hasServer) return;
  try {
    await update(await readCarWidget(api, l, id!));
  } on ApiException catch (error) {
    // The session ended with the app closed: the position isn't shown any more
    if (error.status != 401) rethrow;
    await update(null);
  }
}
