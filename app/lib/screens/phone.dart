import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../core/api.dart';
import '../core/format.dart';
import '../core/models.dart';
import '../core/phone_tracker.dart';
import '../core/providers.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import 'add_device.dart' show deviceColors, freeDeviceColor;
import 'vehicle_dialog.dart';

/// Text of a refused location permission
String permissionText(AppLocalizations l, String reason) => switch (reason) {
      'disabled' => l.phoneLocationOff,
      'deniedForever' => l.phoneDeniedForever,
      _ => l.phoneDenied,
    };

/// Shares the position of this phone with friends, without a tracker
class PhoneScreen extends ConsumerStatefulWidget {
  const PhoneScreen({super.key});

  @override
  ConsumerState<PhoneScreen> createState() => _PhoneScreenState();
}

class _PhoneScreenState extends ConsumerState<PhoneScreen> {
  late final PhoneTracker _phone = ref.read(phoneTrackerProvider);
  // "All the time" is granted in the settings of the system: checked when back
  late final _lifecycle = AppLifecycleListener(onResume: _phone.checkBackground);
  final _name = TextEditingController();
  late Color _color = freeDeviceColor(ref.read(devicesProvider).value ?? const [], deviceColors[2]);
  bool _busy = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_name.text.isEmpty) _name.text = context.l10n.phoneDefaultName(ref.read(sessionProvider).user?.name ?? '');
  }

  @override
  void initState() {
    super.initState();
    _lifecycle;
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _name.dispose();
    super.dispose();
  }

  Future<void> _start() async {
    final l = context.l10n;
    final name = _name.text.trim();
    if (name.isEmpty) return;
    setState(() => _busy = true);
    try {
      final refused = await _phone.enable(name: name, color: colorToHex(_color));
      ref.invalidate(devicesProvider);
      if (refused != null && mounted) showMessage(context, permissionText(l, refused));
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _drive(int? id, String name) async {
    await _phone.drive(id);
    if (mounted && _phone.sharing) showMessage(context, context.l10n.shareAsChanged(name));
  }

  /// The person or one of the vehicles of the user: a vehicle gets the trips and the costs.
  /// The Bluetooth and Android Auto recognize any car the user sees: in a car with a tracker
  /// or of a friend the phone only tells who drives
  Widget _shareAs(BuildContext context) {
    final l = context.l10n;
    final devices = ref.watch(devicesProvider).value ?? const <Device>[];
    final vehicles = [
      for (final device in devices)
        if (device.isVehicle && device.isOwner && !device.archived) device,
    ];
    final cars = [
      for (final device in devices)
        if ((device.isVehicle || device.isTracker) && !device.archived) device,
    ];
    final current = vehicles.any((vehicle) => vehicle.id == _phone.vehicleId) ? _phone.vehicleId : null;
    Widget option(Key key, IconData icon, Color? color, String title, String subtitle, int? id) => ListTile(
          key: key,
          leading: CircleAvatar(backgroundColor: color, child: Icon(icon, color: color == null ? null : Colors.white)),
          title: Text(title),
          subtitle: Text(subtitle),
          selected: current == id,
          trailing: current == id ? const Icon(Icons.check_circle) : null,
          onTap: current == id ? null : () => _drive(id, title),
        );
    return Card(
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
          child: Text(l.shareAs, style: Theme.of(context).textTheme.titleSmall),
        ),
        option(const Key('shareAsPerson'), Icons.person, null, l.shareAsPerson, l.shareAsPersonSub, null),
        for (final vehicle in vehicles)
          option(Key('shareAs_${vehicle.id}'), Icons.directions_car_filled, vehicle.color, vehicle.name, l.shareAsVehicleSub, vehicle.id),
        Align(
          alignment: Alignment.centerLeft,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(8, 0, 8, 8),
            child: TextButton.icon(
              key: const Key('phoneAddVehicle'),
              icon: const Icon(Icons.add),
              label: Text(l.addVehicle),
              onPressed: () async {
                final id = await createVehicle(context, ref);
                if (id != null) await _phone.drive(id);
              },
            ),
          ),
        ),
        if (cars.isNotEmpty) ...[
          const Divider(height: 1),
          _bluetooth(context, cars),
          const Divider(height: 1),
          _androidAuto(context, cars),
          const Divider(height: 1),
          SwitchListTile(
            key: const Key('onlyInCar'),
            secondary: const Icon(Icons.directions_car),
            title: Text(l.onlyInCar),
            subtitle: Text(_phone.canRecognizeCar ? l.onlyInCarHint : l.onlyInCarNeedsCar),
            value: _phone.onlyInCar,
            onChanged: _phone.canRecognizeCar ? _phone.shareOnlyInCar : null,
          ),
        ],
      ]),
    );
  }

  /// The Bluetooth of the cars linked to the vehicles: connected, it chooses the vehicle
  Widget _bluetooth(BuildContext context, List<Device> vehicles) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final names = {for (final vehicle in vehicles) vehicle.id: vehicle.name};
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Text(l.bluetoothCars, style: theme.textTheme.titleSmall),
        for (final link in _phone.bluetoothLinks)
          if (names[link.vehicleId] case final vehicle?)
            Builder(builder: (context) {
              final now = _phone.bluetoothDevice == link.address;
              return ListTile(
                key: Key('bluetooth_${link.address}'),
                contentPadding: EdgeInsets.zero,
                leading: Icon(now ? Icons.bluetooth_connected : Icons.bluetooth, color: now ? context.appColors.good : null),
                title: Text(vehicle),
                subtitle: Text(now ? l.bluetoothConnectedNow(link.name) : l.bluetoothDevice(link.name)),
                trailing: IconButton(
                  key: Key('unlink_${link.address}'),
                  tooltip: l.bluetoothUnlink,
                  icon: const Icon(Icons.link_off),
                  onPressed: () => _phone.unlinkBluetooth(link.address),
                ),
              );
            }),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton.icon(
            key: const Key('bluetoothLink'),
            icon: const Icon(Icons.add_link),
            label: Text(l.bluetoothLink),
            onPressed: () => _linkBluetooth(vehicles),
          ),
        ),
        Text(l.bluetoothHint, style: theme.textTheme.bodySmall),
        if (vehicles.any((vehicle) => !vehicle.isVehicle || !vehicle.isOwner))
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(l.bluetoothTrackerHint, key: const Key('bluetoothTrackerHint'), style: theme.textTheme.bodySmall),
          ),
      ]),
    );
  }

  /// A paired device, then the vehicle (asked only with more than one)
  Future<void> _linkBluetooth(List<Device> vehicles) async {
    final l = context.l10n;
    final devices = await _phone.pairedDevices();
    if (!mounted) return;
    if (devices == null || devices.isEmpty) {
      showMessage(context, devices == null ? l.bluetoothDenied : l.bluetoothNonePaired);
      return;
    }
    final device = await showDialog<PairedDevice>(
      context: context,
      builder: (context) => SimpleDialog(title: Text(l.bluetoothPickDevice), children: [
        for (final device in devices)
          ListTile(
            key: Key('paired_${device.address}'),
            leading: Icon(device.car ? Icons.directions_car : Icons.bluetooth),
            title: Text(device.name),
            subtitle: device.car ? Text(l.bluetoothIsCar) : null,
            onTap: () => Navigator.pop(context, device),
          ),
      ]),
    );
    if (device == null || !mounted) return;
    final vehicle = vehicles.length == 1
        ? vehicles.single
        : await showDialog<Device>(
            context: context,
            builder: (context) => SimpleDialog(title: Text(l.bluetoothPickVehicle), children: [
              for (final vehicle in vehicles)
                ListTile(
                  key: Key('linkTo_${vehicle.id}'),
                  leading: CircleAvatar(backgroundColor: vehicle.color, child: const Icon(Icons.directions_car_filled, color: Colors.white)),
                  title: Text(vehicle.name),
                  onTap: () => Navigator.pop(context, vehicle),
                ),
            ]),
          );
    if (vehicle == null) return;
    await _phone.linkBluetooth(device, vehicle.id);
    if (mounted) showMessage(context, l.bluetoothLinked(device.name, vehicle.name));
  }

  /// The vehicle that gets the positions while Android Auto is connected
  Widget _androidAuto(BuildContext context, List<Device> vehicles) {
    final l = context.l10n;
    final car = vehicles.where((vehicle) => vehicle.id == _phone.carVehicleId).firstOrNull;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        DropdownButtonFormField<int?>(
          key: const Key('androidAutoVehicle'),
          initialValue: car?.id,
          decoration: InputDecoration(labelText: l.androidAuto, prefixIcon: const Icon(Icons.directions_car)),
          items: [
            DropdownMenuItem(value: null, child: Text(l.androidAutoOff)),
            for (final vehicle in vehicles) DropdownMenuItem(value: vehicle.id, child: Text(vehicle.name)),
          ],
          onChanged: (id) => _phone.driveInCar(id),
        ),
        const SizedBox(height: 4),
        Text(
          // The Bluetooth of a car wins over Android Auto
          _phone.inCar && car != null && _phone.bluetoothDevice == null ? l.androidAutoConnected(car.name) : l.androidAutoHint,
          key: const Key('androidAutoState'),
          style: Theme.of(context).textTheme.bodySmall,
        ),
      ]),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l.phoneTitle)),
      body: ListenableBuilder(
        listenable: _phone,
        builder: (context, _) {
          final fix = _phone.status.lastFix;
          final queued = _phone.status.queued;
          final paused = _phone.paused;
          final waiting = _phone.waiting;
          return ListView(padding: const EdgeInsets.all(16), children: [
            Text(l.phoneIntro),
            const SizedBox(height: 8),
            Text(_phone.supported ? l.phoneAndroidHint : l.phoneOnlyAndroid, style: theme.textTheme.bodySmall),
            const SizedBox(height: 16),
            if (!_phone.supported)
              const SizedBox.shrink()
            else ...[
            if (_phone.gone && !_phone.sharing)
              Padding(
                padding: const EdgeInsets.only(bottom: 16),
                child: Text(l.phoneGone, style: TextStyle(color: theme.colorScheme.error)),
              ),
            if (_phone.sharing) ...[
              Card(
                child: waiting
                    ? ListTile(
                        key: const Key('phoneWaitingCar'),
                        leading: const Icon(Icons.directions_car_outlined),
                        title: Text(l.phoneWaitingCar),
                        subtitle: Text([l.phoneWaitingCarSub, if (queued > 0) l.phoneQueued(queued)].join('\n')),
                      )
                    : ListTile(
                        leading: Icon(paused ? Icons.pause_circle : Icons.share_location, color: paused ? context.appColors.warning : context.appColors.good),
                        title: Text(paused ? l.phonePausedUntil(formatTime(_phone.status.pausedUntil!)) : l.phoneSharing),
                        subtitle: Text([
                          fix == null ? l.phoneWaitingFix : l.phoneLastFix(formatTime(fix.time), '${fix.accuracy.round()}'),
                          if (queued > 0) l.phoneQueued(queued),
                        ].join('\n')),
                        trailing: paused
                            ? TextButton(onPressed: () => _phone.pause(null), child: Text(l.phoneResume))
                            : TextButton(onPressed: () => _phone.pause(phonePause), child: Text(l.phonePauseHour)),
                      ),
              ),
              if (!_phone.background)
                Card(
                  child: ListTile(
                    leading: const Icon(Icons.restart_alt),
                    title: Text(l.phoneBackgroundHint, style: theme.textTheme.bodySmall),
                    trailing: TextButton(onPressed: _phone.allowBackground, child: Text(l.phoneBackgroundAllow)),
                  ),
                ),
              const SizedBox(height: 12),
              OverflowBar(spacing: 8, alignment: MainAxisAlignment.end, children: [
                OutlinedButton.icon(
                  icon: const Icon(Icons.group),
                  label: Text(l.phoneOpenDevice),
                  onPressed: () => context.go('/devices/${_phone.deviceId}?tab=4'),
                ),
                FilledButton.icon(icon: const Icon(Icons.stop), label: Text(l.phoneStop), onPressed: _phone.disable),
              ]),
            ] else ...[
              if (_phone.deviceId == null) ...[
                TextField(key: const Key('phoneName'), controller: _name, maxLength: 60, decoration: InputDecoration(labelText: l.phoneName)),
                Wrap(spacing: 8, children: [
                  for (final color in deviceColors)
                    InkWell(
                      onTap: () => setState(() => _color = color),
                      customBorder: const CircleBorder(),
                      child: CircleAvatar(
                        radius: 16,
                        backgroundColor: color,
                        child: _color.toARGB32() == color.toARGB32() ? const Icon(Icons.check, size: 16, color: Colors.white) : null,
                      ),
                    ),
                ]),
                const SizedBox(height: 16),
              ],
              Align(
                alignment: Alignment.centerRight,
                child: FilledButton.icon(
                  key: const Key('phoneStart'),
                  icon: const Icon(Icons.share_location),
                  label: Text(l.phoneStart),
                  onPressed: _busy ? null : _start,
                ),
              ),
            ],
            const SizedBox(height: 16),
            _shareAs(context),
            ],
          ]);
        },
      ),
    );
  }
}
