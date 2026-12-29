import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:latlong2/latlong.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/live.dart';
import '../../core/models.dart';
import '../../core/providers.dart';
import '../../core/recent_login.dart';
import '../../theme.dart';
import '../../widgets/base_map.dart';
import '../../widgets/licence_plate.dart';
import 'live_links.dart';
import 'live_tab.dart' show PlaceText;

/// Theft of a vehicle, plate, links for the police and past thefts (owner)
final theftProvider = FutureProvider.autoDispose.family<Map<String, dynamic>, int>(
  (ref, id) async => await ref.watch(apiProvider).get('/api/devices/$id/theft') as Map<String, dynamic>,
);

/// Hours of a link for the police
const _linkHours = [12, 24, 48, 72];

/// The export takes 92 days at most
const _exportDays = Duration(days: 91);

/// Plate and chassis number, on the report and on the link for the police
Future<bool> editPlate(BuildContext context, WidgetRef ref, Device device) async {
  final changed = await showDialog<({String plate, String vin})>(context: context, builder: (_) => _PlateDialog(device: device));
  if (changed == null || !context.mounted) return false;
  try {
    await ref.read(apiProvider).patch('/api/devices/${device.id}', {'plate': changed.plate, 'vin': changed.vin});
    device
      ..plate = changed.plate
      ..vin = changed.vin;
    ref.invalidate(theftProvider(device.id));
    return true;
  } on ApiException catch (error) {
    if (context.mounted) showError(context, error);
    return false;
  }
}

class _PlateDialog extends StatefulWidget {
  const _PlateDialog({required this.device});

  final Device device;

  @override
  State<_PlateDialog> createState() => _PlateDialogState();
}

class _PlateDialogState extends State<_PlateDialog> {
  late final _plate = TextEditingController(text: widget.device.plate);
  late final _vin = TextEditingController(text: widget.device.vin);
  String? _wrongPlate;
  String? _wrongVin;

  @override
  void dispose() {
    _plate.dispose();
    _vin.dispose();
    super.dispose();
  }

  void _save() {
    final l = context.l10n;
    final plate = _plate.text.trim().toUpperCase();
    final vin = _vin.text.trim().toUpperCase();
    setState(() {
      _wrongPlate = RegExp(r'^[\p{L}\p{N} -]{0,12}$', unicode: true).hasMatch(plate) ? null : l.plateInvalid;
      _wrongVin = RegExp(r'^([A-HJ-NPR-Z0-9]{17})?$').hasMatch(vin) ? null : l.vinInvalid;
    });
    if (_wrongPlate == null && _wrongVin == null) Navigator.pop(context, (plate: plate, vin: vin));
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(l.plateAndVin),
      content: SingleChildScrollView(
        padding: const EdgeInsets.only(top: 8),
        child: Column(mainAxisSize: MainAxisSize.min, spacing: 16, children: [
          TextField(
            key: const Key('plateField'),
            controller: _plate,
            autofocus: true,
            textCapitalization: TextCapitalization.characters,
            decoration: InputDecoration(labelText: l.plate, errorText: _wrongPlate),
          ),
          TextField(
            key: const Key('vinField'),
            controller: _vin,
            textCapitalization: TextCapitalization.characters,
            decoration: InputDecoration(labelText: l.vin, helperText: l.vinHint, helperMaxLines: 2, errorText: _wrongVin, errorMaxLines: 2),
          ),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
        FilledButton(key: const Key('plateSave'), onPressed: _save, child: Text(l.save)),
      ],
    );
  }
}

/// Stolen car: declared here, then followed on its map until found, with what the police need:
/// a link that shows where it is and a report to print
class TheftScreen extends ConsumerStatefulWidget {
  const TheftScreen({super.key, required this.deviceId});

  final int deviceId;

  @override
  ConsumerState<TheftScreen> createState() => _TheftScreenState();
}

class _TheftScreenState extends ConsumerState<TheftScreen> {
  final _map = MapController();
  final _track = <Position>[];
  late final LiveChannel _live;
  StreamSubscription<Map<String, dynamic>>? _events;
  StreamSubscription<Map<String, dynamic>>? _resync;
  Timer? _clock;
  bool _busy = false;
  bool _mapReady = false;

  /// Start of the route loaded
  DateTime? _since;

  int get id => widget.deviceId;

  @override
  void initState() {
    super.initState();
    _live = ref.read(liveProvider);
    _live.watch(id);
    _events = _live.device(id).listen(_onEvent);
    _resync = _live.events.where((event) => event['type'] == 'resync').listen((_) {
      _since = null;
      ref.invalidate(theftProvider(id));
    });
    // "3 min ago"
    _clock = Timer.periodic(const Duration(minutes: 1), (_) => setState(() {}));
  }

  @override
  void dispose() {
    _clock?.cancel();
    _events?.cancel();
    _resync?.cancel();
    _live.unwatch(id);
    super.dispose();
  }

  void _onEvent(Map<String, dynamic> event) {
    if (event['type'] == 'theft') ref.invalidate(theftProvider(id));
    if (event['type'] != 'position' || _since == null) return;
    final position = Position.fromJson(event['position'] as Map<String, dynamic>);
    setState(() => _track
      ..add(position)
      ..sort((a, b) => a.time.compareTo(b.time)));
    if (_mapReady && _track.last == position && position.point != null) _map.move(position.point!, _map.camera.zoom);
  }

  Future<void> _loadTrack(DateTime since) async {
    _since = since;
    final now = DateTime.now();
    final from = now.difference(since) > _exportDays ? now.subtract(_exportDays) : since;
    try {
      final data = await ref.read(apiProvider).get('/api/devices/$id/positions', {
        'from': from.toUtc().toIso8601String(),
        'to': now.add(const Duration(minutes: 1)).toUtc().toIso8601String(),
      }) as Map<String, dynamic>;
      if (!mounted || _since != since) return;
      final points = withNewer([for (final item in data['positions'] as List) Position.fromJson(item as Map<String, dynamic>)], _track);
      setState(() => _track
        ..clear()
        ..addAll(points));
      _frame();
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    }
  }

  List<LatLng> get _points => [for (final item in _track) if (item.lat != null && !item.stale) LatLng(item.lat!, item.lon!)];

  void _frame() {
    final points = _points;
    if (!_mapReady || points.isEmpty) return;
    if (points.length == 1) {
      _map.move(points.first, 16);
    } else {
      _map.fitCamera(CameraFit.bounds(bounds: LatLngBounds.fromPoints(points), padding: const EdgeInsets.all(48), maxZoom: 16));
    }
  }

  /// true: done
  Future<bool> _run(Future<void> Function() work) async {
    setState(() => _busy = true);
    try {
      return await withRecentLogin(context, ref, work);
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
      return false;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<bool> _confirm(String title, String body, String action, {bool danger = false}) async =>
      await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(title),
          content: Text(body),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: Text(context.l10n.cancel)),
            FilledButton(
              key: const Key('theftConfirm'),
              style: danger ? _redButton : null,
              onPressed: () => Navigator.pop(context, true),
              child: Text(action),
            ),
          ],
        ),
      ) ==
      true;

  void _changed() {
    ref.invalidate(theftProvider(id));
    ref.invalidate(deviceProvider(id));
    ref.invalidate(devicesProvider);
  }

  Future<void> _declare(Device device) async {
    final l = context.l10n;
    if (!await _confirm(l.theftDeclareTitle(device.name), l.theftDeclareBody, l.theftDeclare, danger: true) || !mounted) return;
    if (await _run(() => ref.read(apiProvider).post('/api/devices/$id/theft', <String, dynamic>{}))) _changed();
  }

  Future<void> _found(Device device) async {
    final l = context.l10n;
    if (!await _confirm(l.theftFoundTitle(device.name), l.theftFoundBody, l.theftFound) || !mounted) return;
    if (!await _run(() => ref.read(apiProvider).delete('/api/devices/$id/theft'))) return;
    _since = null;
    _track.clear();
    _changed();
    if (mounted) showMessage(context, l.theftFoundDone);
  }

  Future<void> _changeSince(Theft theft) async {
    final day = await showDatePicker(
      context: context,
      firstDate: theft.startedAt.subtract(const Duration(days: 6)),
      lastDate: DateTime.now(),
      initialDate: theft.since,
    );
    if (day == null || !mounted) return;
    final time = await showTimePicker(context: context, initialTime: TimeOfDay.fromDateTime(theft.since));
    if (time == null || !mounted) return;
    final since = DateTime(day.year, day.month, day.day, time.hour, time.minute);
    if (await _run(() => ref.read(apiProvider).patch('/api/devices/$id/theft', {'since': since.toUtc().toIso8601String()}))) {
      ref.invalidate(theftProvider(id));
    }
  }

  Future<void> _report(int theftId) =>
      _run(() => downloadFile(ref, '/api/devices/$id/theft/$theftId/report', 'text/html', {'locale': context.l10n.localeName}));

  Future<void> _gpx(DateTime since) {
    final now = DateTime.now();
    final from = now.difference(since) > _exportDays ? now.subtract(_exportDays) : since;
    return _run(() => downloadFile(
        ref, '/api/devices/$id/export', 'application/gpx+xml', {'format': 'gpx', ...periodQuery((deviceId: id, from: from, to: now))}));
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final device = ref.watch(deviceProvider(id));
    final state = ref.watch(theftProvider(id));
    final error = device.error ?? state.error;
    final data = state.value;
    final car = device.value;
    final Widget body;
    if (data != null && car != null) {
      car
        ..plate = data['plate'] as String
        ..vin = data['vin'] as String;
      final theft = Theft.fromJson(data['theft'] as Map<String, dynamic>?);
      if (theft != null && _since != theft.since) unawaited(Future.microtask(() => _loadTrack(theft.since)));
      body = theft == null ? _calm(context, car, data) : _stolen(context, car, theft, data);
    } else {
      body = Center(
        child: error == null
            ? const CircularProgressIndicator()
            : Column(mainAxisSize: MainAxisSize.min, spacing: 12, children: [
                Text(errorText(l, error)),
                OutlinedButton(
                  onPressed: () {
                    ref.invalidate(theftProvider(id));
                    ref.invalidate(deviceProvider(id));
                  },
                  child: Text(l.retry),
                ),
              ]),
      );
    }
    return Scaffold(appBar: AppBar(title: Text(l.theftTitle)), body: body);
  }

  // --- Nothing happened

  Widget _calm(BuildContext context, Device device, Map<String, dynamic> data) {
    final l = context.l10n;
    final theme = Theme.of(context);
    return ListView(padding: readable(context, const EdgeInsets.all(16)), children: [
      Align(alignment: Alignment.centerLeft, child: _plateButton(device)),
      const SizedBox(height: 20),
      Text(l.theftCalmTitle(device.name), style: theme.textTheme.headlineSmall),
      const SizedBox(height: 8),
      ConstrainedBox(constraints: const BoxConstraints(maxWidth: 640), child: Text(l.theftCalmBody, style: theme.textTheme.bodyLarge)),
      const SizedBox(height: 20),
      if (device.isTracker)
        Align(
          alignment: Alignment.centerLeft,
          child: FilledButton(
            key: const Key('theftDeclare'),
            style: _redButton,
            onPressed: _busy ? null : () => _declare(device),
            child: Text(l.theftDeclare),
          ),
        )
      else
        Text(l.theftNoTracker),
      ..._past(context, data),
    ]);
  }

  List<Widget> _past(BuildContext context, Map<String, dynamic> data) {
    final l = context.l10n;
    final past = (data['past'] as List).cast<Map<String, dynamic>>();
    if (past.isEmpty) return const [];
    String day(Object? value) => formatDate(DateTime.parse(value as String).toLocal());
    return [
      const SizedBox(height: 28),
      Text(l.theftPast, style: Theme.of(context).textTheme.titleMedium),
      for (final item in past)
        ListTile(
          contentPadding: EdgeInsets.zero,
          title: Text(day(item['startedAt'])),
          subtitle: Text(l.theftPastFound(day(item['endedAt']))),
          trailing: IconButton(
            key: Key('theftReport-${item['id']}'),
            tooltip: l.theftReport,
            icon: const Icon(Icons.download),
            onPressed: _busy ? null : () => _report(item['id'] as int),
          ),
        ),
    ];
  }

  Widget _plateButton(Device device, {Color? foreground}) => Tooltip(
        message: context.l10n.plateAndVin,
        child: InkWell(
          key: const Key('plate'),
          borderRadius: BorderRadius.circular(4),
          onTap: () async {
            if (await editPlate(context, ref, device) && mounted) setState(() {});
          },
          child: device.plate.isEmpty
              ? Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    context.l10n.plateAdd,
                    style: TextStyle(
                      color: foreground ?? Theme.of(context).colorScheme.primary,
                      fontWeight: FontWeight.w600,
                      decoration: TextDecoration.underline,
                      decorationColor: foreground ?? Theme.of(context).colorScheme.primary,
                    ),
                  ),
                )
              : LicencePlate(plate: device.plate, height: 44),
        ),
      );

  // --- Stolen

  Widget _stolen(BuildContext context, Device device, Theft theft, Map<String, dynamic> data) {
    final wide = MediaQuery.sizeOf(context).width >= 1000;
    final map = _mapView(context, device);
    final panel = [
      _status(context, device, theft),
      Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: _details(context, device, theft, data)),
      ),
    ];
    if (wide) {
      return Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        SizedBox(width: 440, child: ListView(children: panel)),
        Expanded(child: map),
      ]);
    }
    return ListView(children: [
      panel.first,
      SizedBox(height: (MediaQuery.sizeOf(context).height * 0.4).clamp(220, 420), child: map),
      panel.last,
    ]);
  }

  /// The only red surface of the page
  Widget _status(BuildContext context, Device device, Theft theft) {
    final l = context.l10n;
    const white = TextStyle(color: Colors.white);
    return Container(
      key: const Key('theftStatus'),
      color: theftRed,
      padding: const EdgeInsets.all(16),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Wrap(spacing: 16, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
          _plateButton(device, foreground: Colors.white),
          Text(l.theftActiveTitle(device.name), style: Theme.of(context).textTheme.titleLarge?.merge(white)),
        ]),
        const SizedBox(height: 8),
        Text(l.theftDeclared(formatAgo(l, theft.startedAt)), style: white),
        const SizedBox(height: 4),
        Text(
          switch (theft.state) { 'active' => l.theftStateActive, 'outdated' => l.theftStateOutdated, _ => l.theftStateWaiting },
          key: const Key('theftState'),
          style: white,
        ),
      ]),
    );
  }

  Widget _mapView(BuildContext context, Device device) {
    final points = _points;
    final last = _track.where((item) => item.point != null).lastOrNull ?? device.lastPosition;
    return BaseMap(
      controller: _map,
      center: last?.point,
      zoom: 16,
      fit: points,
      onReady: () {
        _mapReady = true;
        _frame();
      },
      layers: [
        if (points.length > 1) PolylineLayer(polylines: [Polyline(points: points, color: context.appColors.bad, strokeWidth: 4)]),
        if (points.length > 1)
          CircleLayer(circles: [
            CircleMarker(point: points.first, radius: 7, color: Colors.white, borderColor: context.appColors.bad, borderStrokeWidth: 3),
          ]),
        if (last?.point != null)
          MarkerLayer(markers: [Marker(point: last!.point!, width: 44, height: 44, child: DeviceMarker(device: device, position: last))]),
      ],
    );
  }

  List<Widget> _details(BuildContext context, Device device, Theft theft, Map<String, dynamic> data) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final last = _track.where((item) => item.point != null).lastOrNull ?? device.lastPosition;
    final links = (data['links'] as List).cast<Map<String, dynamic>>();
    return [
      Text(
        last?.point == null
            ? l.noPositionReceived
            : [formatDayTime(last!.time), if (last.speed != null && last.status == TrackStatus.moving) '${last.speed} km/h'].join(', '),
        key: const Key('theftLast'),
        style: theme.textTheme.titleMedium,
      ),
      if (last?.point != null && !last!.stale) PlaceText(point: last.point!),
      const SizedBox(height: 4),
      Row(children: [
        Expanded(child: Text(l.theftSince(formatDayTime(theft.since)))),
        TextButton(key: const Key('theftSince'), onPressed: _busy ? null : () => _changeSince(theft), child: Text(l.change)),
      ]),
      const Divider(height: 24),
      Text(l.theftPolice, style: theme.textTheme.titleMedium),
      const SizedBox(height: 4),
      Text(l.theftPoliceHint),
      const SizedBox(height: 12),
      for (final link in links)
        LiveLinkTile(link: link, onRevoke: () async {
          if (await revokeLink(context, ref, link['id'] as int)) ref.invalidate(theftProvider(id));
        }),
      if (links.length < (data['maxLinks'] as int))
        FilledButton(
          key: const Key('theftLink'),
          onPressed: _busy
              ? null
              : () async {
                  await createLinkDialog(context, ref, path: '/api/devices/$id/theft/links', hours: _linkHours, initial: 72, created: () => ref.invalidate(theftProvider(id)));
                },
          child: Text(l.theftLink),
        ),
      const SizedBox(height: 8),
      OutlinedButton(key: const Key('theftReport'), onPressed: _busy ? null : () => _report(theft.id), child: Text(l.theftReport)),
      const SizedBox(height: 8),
      TextButton(key: const Key('theftGpx'), onPressed: _busy ? null : () => _gpx(theft.since), child: Text(l.theftGpx)),
      const Divider(height: 24),
      OutlinedButton(key: const Key('theftFound'), onPressed: _busy ? null : () => _found(device), child: Text(l.theftFound)),
      ..._past(context, data),
    ];
  }
}

/// White on it: 6:1
const theftRed = Color(0xFFB71C1C);
final _redButton = FilledButton.styleFrom(backgroundColor: theftRed, foregroundColor: Colors.white);
