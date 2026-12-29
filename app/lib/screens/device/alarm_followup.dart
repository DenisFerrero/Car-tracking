import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:latlong2/latlong.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/models.dart';
import '../../core/providers.dart';
import '../../core/recent_login.dart';
import '../../theme.dart';
import 'live_tab.dart' show placeProvider;

// Alarms that wait for an answer: the banner of the live map with "seen it", the settings of who
// is told when the owner doesn't answer and of the places where the tracker loses the network.

/// The alarm of the car on top of its live map, for the owner and for the person told in their
/// place: seen (nobody else is told), or followed live. The car alarm sounding shows also to the
/// other viewers, without buttons.
class AlarmBanner extends ConsumerStatefulWidget {
  const AlarmBanner({super.key, required this.device, required this.busy, required this.onFollow, required this.onChanged});

  final Device device;
  final bool busy;
  final VoidCallback onFollow;

  /// The alarm has its answer
  final VoidCallback onChanged;

  @override
  ConsumerState<AlarmBanner> createState() => _AlarmBannerState();
}

class _AlarmBannerState extends ConsumerState<AlarmBanner> {
  bool _busy = false;

  Device get device => widget.device;

  Future<void> _run(Future<void> Function() work) async {
    setState(() => _busy = true);
    try {
      await work();
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _seen(Incident incident) => _run(() async {
        final l = context.l10n;
        final result = await ref.read(apiProvider).post('/api/alarms/${incident.id}/seen') as Map<String, dynamic>;
        if (!mounted) return;
        final by = result['by'] as String?;
        showMessage(context, result['closed'] == true || by == null ? l.alarmSeenDone : l.alarmSeenBefore(by));
        widget.onChanged();
      });

  Future<void> _quiet() => _run(() async {
        final l = context.l10n;
        final done = await withRecentLogin(context, ref, () => ref.read(apiProvider).post('/api/devices/${device.id}/quiet-places'));
        if (!done || !mounted) return;
        ref.invalidate(quietPlacesProvider(device.id));
        showMessage(context, l.quietHereDone);
        widget.onChanged();
      });

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final incident = device.incident;
    final busy = _busy || widget.busy;
    final note = incident == null
        ? null
        : !device.isOwner
            ? l.incidentOwnerSilent(device.ownerName ?? '')
            : incident.contactTold
                ? l.incidentContactTold
                : null;
    final light = TextButton.styleFrom(foregroundColor: Colors.white, disabledForegroundColor: Colors.white54);
    return Material(
      key: const Key('carAlarmBanner'),
      color: Colors.red.shade700,
      elevation: 6,
      borderRadius: BorderRadius.circular(4),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(mainAxisSize: MainAxisSize.min, children: [
            const Icon(Icons.campaign, color: Colors.white),
            const SizedBox(width: 8),
            Flexible(
              child: Text(
                device.carAlarmActive
                    ? l.carAlarmBanner(formatTime(device.carAlarmSince!))
                    : l.incidentAt(alarmTitle(l, incident!.kind, device.name, incident.at), formatTime(incident.at)),
                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w600),
              ),
            ),
          ]),
          if (note != null)
            Padding(
              padding: const EdgeInsets.only(left: 32, top: 2),
              child: Text(note, key: const Key('incidentNote'), style: const TextStyle(color: Colors.white)),
            ),
          if (incident != null || (device.isOwner && !device.isLive))
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Wrap(spacing: 8, runSpacing: 4, children: [
                if (incident != null)
                  FilledButton(
                    key: const Key('incidentSeen'),
                    style: FilledButton.styleFrom(backgroundColor: Colors.white, foregroundColor: Colors.red.shade900),
                    onPressed: busy ? null : () => _seen(incident),
                    child: Text(l.alarmSeenAction),
                  ),
                if (device.isOwner && !device.isLive)
                  TextButton(
                    key: const Key('carAlarmFollowLive'),
                    style: light,
                    onPressed: busy ? null : widget.onFollow,
                    child: Text(l.carAlarmFollow),
                  ),
                if (device.isOwner && incident?.kind == 'silence')
                  TextButton(key: const Key('quietHere'), style: light, onPressed: busy ? null : _quiet, child: Text(l.quietHere)),
              ]),
            ),
        ]),
      ),
    );
  }
}

final alarmFollowupProvider = FutureProvider.autoDispose.family<Map<String, dynamic>, int>((ref, id) async =>
    await ref.watch(apiProvider).get('/api/devices/$id/alarm-followup') as Map<String, dynamic>);

final quietPlacesProvider = FutureProvider.autoDispose.family<List<Map<String, dynamic>>, int>((ref, id) async {
  final body = await ref.watch(apiProvider).get('/api/devices/$id/quiet-places') as Map<String, dynamic>;
  return (body['places'] as List).cast<Map<String, dynamic>>();
});

/// Settings of the owner: told again, who else is told, the places without network
class AlarmFollowup extends ConsumerWidget {
  const AlarmFollowup({super.key, required this.deviceId});

  final int deviceId;

  Future<void> _guard(BuildContext context, WidgetRef ref, Future<void> Function() action) async {
    try {
      await withRecentLogin(context, ref, action);
    } on ApiException catch (error) {
      if (context.mounted) showError(context, error);
    }
  }

  Future<void> _change(BuildContext context, WidgetRef ref, Map<String, dynamic> body) => _guard(context, ref, () async {
        await ref.read(apiProvider).patch('/api/devices/$deviceId/alarm-followup', body);
        ref.invalidate(alarmFollowupProvider(deviceId));
      });

  Future<void> _chooseContact(BuildContext context, WidgetRef ref, List<Share> shares, int? current) async {
    final l = context.l10n;
    final choice = await showDialog<({int? id})>(
      context: context,
      builder: (context) => SimpleDialog(title: Text(l.followupContact), children: [
        Padding(padding: const EdgeInsets.fromLTRB(24, 0, 24, 8), child: Text(l.followupContactHint, style: Theme.of(context).textTheme.bodySmall)),
        for (final (id, name) in [(null, l.followupNobody), for (final share in shares) (share.userId, share.name)])
          ListTile(
            key: Key('contact-$id'),
            contentPadding: const EdgeInsets.symmetric(horizontal: 24),
            title: Text(name),
            trailing: id == current ? const Icon(Icons.check) : null,
            selected: id == current,
            onTap: () => Navigator.pop(context, (id: id)),
          ),
      ]),
    );
    if (choice == null || choice.id == current || !context.mounted) return;
    await _change(context, ref, {'contactId': choice.id});
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    final shares = ref.watch(sharesProvider(deviceId)).value ?? const <Share>[];
    final places = ref.watch(quietPlacesProvider(deviceId)).value ?? const [];
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      ...ref.watch(alarmFollowupProvider(deviceId)).when(
            loading: () => [const LinearProgressIndicator()],
            error: (error, _) => [ListTile(title: Text(errorText(l, error)))],
            data: (settings) {
              final contact = settings['contactId'] as int?;
              final name = shares.where((share) => share.userId == contact).firstOrNull?.name;
              return [
                SwitchListTile(
                  key: const Key('followupRepeat'),
                  title: Text(l.followupRepeat),
                  value: settings['repeat'] == true,
                  onChanged: (value) => _change(context, ref, {'repeat': value}),
                ),
                ListTile(
                  key: const Key('followupContact'),
                  title: Text(l.followupContact),
                  subtitle: Text(shares.isEmpty ? l.followupNoViewers : name ?? l.followupNobody),
                  enabled: shares.isNotEmpty,
                  onTap: () => _chooseContact(context, ref, shares, contact),
                ),
                SwitchListTile(
                  key: const Key('followupMotion'),
                  title: Text(l.followupMotion),
                  value: settings['motion'] == true,
                  onChanged: (value) => _change(context, ref, {'motion': value}),
                ),
              ];
            },
          ),
      if (places.isNotEmpty) ...[
        ListTile(leading: const Icon(Icons.garage_outlined), title: Text(l.quietPlaces), subtitle: Text(l.quietPlacesHint)),
        for (final place in places)
          _QuietPlace(
            place: place,
            onDelete: () => _guard(context, ref, () async {
              await ref.read(apiProvider).delete('/api/devices/$deviceId/quiet-places/${place['id']}');
              ref.invalidate(quietPlacesProvider(deviceId));
            }),
          ),
      ],
    ]);
  }
}

class _QuietPlace extends ConsumerWidget {
  const _QuietPlace({required this.place, required this.onDelete});

  final Map<String, dynamic> place;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    final point = LatLng((place['lat'] as num).toDouble(), (place['lon'] as num).toDouble());
    // Where it is in words, when the server knows the addresses
    final address = ref.watch(placeProvider((lat: (point.latitude * 1e4).round(), lon: (point.longitude * 1e4).round()))).value;
    final date = formatDate(DateTime.parse(place['createdAt'] as String).toLocal());
    return ListTile(
      dense: true,
      contentPadding: const EdgeInsets.only(left: 56, right: 16),
      title: Text(address ?? '${point.latitude.toStringAsFixed(4)}, ${point.longitude.toStringAsFixed(4)}'),
      subtitle: Text(place['learned'] == true ? l.quietLearned(date) : l.quietChosen(date)),
      trailing: IconButton(
        tooltip: l.delete,
        icon: Icon(Icons.delete_outline, color: context.appColors.neutral),
        onPressed: onDelete,
      ),
    );
  }
}
