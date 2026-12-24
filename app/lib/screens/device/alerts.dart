import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/models.dart';
import '../../core/providers.dart';
import '../../core/recent_login.dart';
import '../../l10n/app_localizations.dart';
import 'areas_tab.dart' show scheduleText, weekdayName;

// Alerts of the logged user on a device they see, owner or viewer: long stop outside their
// areas, speed and hours of the trips; low battery of a phone shared with them; alarm of the car
// of a tracker shared with them (the owner can't turn it off)

/// Hours of the long stop notification
const stopAlertChoices = [1, 2, 4, 8, 12, 24, 48];

/// Battery (%) of the low battery notification
const batteryAlertChoices = [10, 15, 20, 30, 40, 50];

/// Speed (km/h) of the speed alert
const speedAlertChoices = [50, 70, 90, 110, 130, 150];

String stopAlertText(AppLocalizations l, int? hours) => switch (hours) {
      null => l.stopAlertOff,
      1 => l.stopAlertAfterOne,
      _ => l.stopAlertAfter(hours),
    };

String batteryAlertText(AppLocalizations l, int? percent) => percent == null ? l.stopAlertOff : l.batteryAlertAt(percent);

String speedAlertText(AppLocalizations l, int? speed) => speed == null ? l.stopAlertOff : l.speedAlertAbove(speed);

String usageAlertText(AppLocalizations l, AreaSchedule? schedule) =>
    schedule == null ? l.stopAlertOff : l.usageAlertOn(scheduleText(l, schedule));

/// Asks the long stop hours and saves them; false when dismissed or failed
Future<bool> chooseStopAlert(BuildContext context, WidgetRef ref, Device device) async {
  final l = context.l10n;
  final hours = await _pick(context, l.stopAlert, 'stop', stopAlertChoices, (value) => stopAlertText(l, value));
  if (hours == null || !context.mounted) return false;
  final saved = await _save(context, ref, device, {'stopAlertHours': hours.value});
  if (saved) device.stopAlertHours = hours.value;
  return saved;
}

/// Asks the speed of the speed alert and saves it
Future<bool> chooseSpeedAlert(BuildContext context, WidgetRef ref, Device device) async {
  final l = context.l10n;
  final speed = await _pick(context, l.speedAlert, 'speed', speedAlertChoices, (value) => speedAlertText(l, value));
  if (speed == null || !context.mounted) return false;
  final saved = await _save(context, ref, device, {'speedAlert': speed.value});
  if (saved) device.speedAlert = speed.value;
  return saved;
}

/// Asks the days and hours in which a trip is notified (or off) and saves them
Future<bool> chooseUsageAlert(BuildContext context, WidgetRef ref, Device device) async {
  final picked = await showDialog<({AreaSchedule? value})>(context: context, builder: (_) => _UsageDialog(initial: device.usageSchedule));
  if (picked == null || !context.mounted) return false;
  final saved = await _save(context, ref, device, {'usageSchedule': picked.value?.toJson()});
  if (saved) device.usageSchedule = picked.value;
  return saved;
}

/// Days and hours of the usage alert, the night by default
class _UsageDialog extends StatefulWidget {
  const _UsageDialog({required this.initial});

  final AreaSchedule? initial;

  @override
  State<_UsageDialog> createState() => _UsageDialogState();
}

class _UsageDialogState extends State<_UsageDialog> {
  late AreaSchedule _schedule = widget.initial ??
      const AreaSchedule(days: [1, 2, 3, 4, 5, 6, 7], from: TimeOfDay(hour: 23, minute: 0), to: TimeOfDay(hour: 6, minute: 0));

  Future<void> _pickTime(bool start) async {
    final time = await showTimePicker(context: context, initialTime: start ? _schedule.from : _schedule.to);
    if (time == null) return;
    setState(() => _schedule = AreaSchedule(days: _schedule.days, from: start ? time : _schedule.from, to: start ? _schedule.to : time));
  }

  void _toggleDay(int day, bool selected) {
    final days = {..._schedule.days};
    selected ? days.add(day) : days.remove(day);
    // At least one day
    if (days.isEmpty) return;
    setState(() => _schedule = AreaSchedule(days: days.toList()..sort(), from: _schedule.from, to: _schedule.to));
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(l.usageAlert),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(l.usageAlertHint, style: Theme.of(context).textTheme.bodySmall),
          const SizedBox(height: 8),
          Wrap(spacing: 4, children: [
            for (var day = 1; day <= 7; day++)
              FilterChip(
                key: Key('usageDay$day'),
                label: Text(weekdayName(day)),
                selected: _schedule.days.contains(day),
                onSelected: (selected) => _toggleDay(day, selected),
              ),
          ]),
          Wrap(children: [
            TextButton.icon(
              key: const Key('usageFrom'),
              icon: const Icon(Icons.schedule),
              label: Text(l.areaFrom(_schedule.fromText)),
              onPressed: () => _pickTime(true),
            ),
            TextButton.icon(
              key: const Key('usageTo'),
              icon: const Icon(Icons.schedule),
              label: Text(l.areaTo(_schedule.toText)),
              onPressed: () => _pickTime(false),
            ),
          ]),
        ]),
      ),
      actions: [
        if (widget.initial != null)
          TextButton(key: const Key('usageOff'), onPressed: () => Navigator.pop(context, (value: null)), child: Text(l.alertTurnOff)),
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
        FilledButton(key: const Key('usageSave'), onPressed: () => Navigator.pop(context, (value: _schedule)), child: Text(l.save)),
      ],
    );
  }
}

/// Asks the low battery threshold of a shared phone and saves it
Future<bool> chooseBatteryAlert(BuildContext context, WidgetRef ref, Device device) async {
  final l = context.l10n;
  final percent = await _pick(context, l.batteryAlert, 'battery', batteryAlertChoices, (value) => batteryAlertText(l, value));
  if (percent == null || !context.mounted) return false;
  final saved = await _save(context, ref, device, {'batteryAlert': percent.value});
  if (saved) device.batteryAlert = percent.value;
  return saved;
}

/// Car alarm of a tracker shared with the user, on or off: off needs a recent login
Future<bool> toggleCarAlarmNotify(BuildContext context, WidgetRef ref, Device device) async {
  final on = !(device.carAlarmNotify ?? true);
  try {
    return await withRecentLogin(context, ref, () async {
      await ref.read(apiProvider).patch('/api/devices/${device.id}/alerts', {'carAlarm': on});
      device.carAlarmNotify = on;
      ref.invalidate(devicesProvider);
    });
  } on ApiException catch (error) {
    if (context.mounted) showError(context, error);
    return false;
  }
}

/// Off or one of the choices; null when dismissed
Future<({int? value})?> _pick(BuildContext context, String title, String key, List<int> choices, String Function(int?) label) =>
    showDialog<({int? value})>(
      context: context,
      builder: (context) => SimpleDialog(
        title: Text(title),
        children: [
          for (final value in [null, ...choices])
            SimpleDialogOption(
              key: Key('$key${value ?? 0}'),
              onPressed: () => Navigator.pop(context, (value: value)),
              child: Text(label(value)),
            ),
        ],
      ),
    );

Future<bool> _save(BuildContext context, WidgetRef ref, Device device, Map<String, dynamic> body) async {
  try {
    // Off, or less than now: a recent login, asked by the server
    return await withRecentLogin(context, ref, () async {
      await ref.read(apiProvider).patch('/api/devices/${device.id}/alerts', body);
      ref.invalidate(devicesProvider);
    });
  } on ApiException catch (error) {
    if (context.mounted) showError(context, error);
    return false;
  }
}
