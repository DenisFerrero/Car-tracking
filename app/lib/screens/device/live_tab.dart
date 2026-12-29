import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:latlong2/latlong.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/live.dart';
import '../../core/models.dart';
import '../../core/providers.dart';
import '../../core/recent_login.dart';
import '../../theme.dart';
import '../../widgets/base_map.dart';
import 'alarm_followup.dart';
import 'parking.dart';
import 'theft_screen.dart' show theftRed;

/// Realtime map. For the owner, opening it asks the tracker for live tracking (one
/// point every few seconds) while it stays open; a parked tracker receives the request
/// when it wakes up. Viewers see the points the tracker sends anyway (no extra data on
/// the SIM of the owner). A phone sends its position by itself: no commands.
class LiveTab extends ConsumerStatefulWidget {
  const LiveTab({super.key, required this.device});

  final Device device;

  @override
  ConsumerState<LiveTab> createState() => _LiveTabState();
}

class _LiveTabState extends ConsumerState<LiveTab> with AutomaticKeepAliveClientMixin {
  final _map = MapController();
  final _panelKey = GlobalKey();
  final _trail = <Position>[];
  StreamSubscription<Map<String, dynamic>>? _events;
  StreamSubscription<Map<String, dynamic>>? _resync;
  late final LiveChannel _live;
  bool _follow = true;
  bool _busy = false;
  bool _mapReady = false;

  Device get device => widget.device;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _live = ref.read(liveProvider);
    _live.watch(device.id);
    _events = _live.device(device.id).listen(_onEvent);
    // The points of an interruption of the channel
    _resync = _live.events.where((event) => event['type'] == 'resync').listen((_) => _loadTrail());
    _loadTrail();
  }

  /// The device read again: its answer can be older than the points arrived meanwhile
  @override
  void didUpdateWidget(LiveTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.device, device)) _newest();
  }

  void _newest() {
    final last = _trail.lastOrNull;
    if (last != null && (device.lastPosition == null || last.time.isAfter(device.lastPosition!.time))) device.lastPosition = last;
  }

  @override
  void dispose() {
    _events?.cancel();
    _resync?.cancel();
    _live.unwatch(device.id);
    super.dispose();
  }

  /// Last two hours as the trail behind the marker (viewers: since the share started)
  Future<void> _loadTrail() async {
    final now = DateTime.now();
    try {
      final data = await ref.read(apiProvider).get('/api/devices/${device.id}/positions', {
        'from': now.subtract(const Duration(hours: 2)).toUtc().toIso8601String(),
        'to': now.add(const Duration(minutes: 1)).toUtc().toIso8601String(),
      }) as Map<String, dynamic>;
      if (!mounted) return;
      final points = withNewer([for (final item in data['positions'] as List) Position.fromJson(item as Map<String, dynamic>)], _trail);
      setState(() {
        _trail
          ..clear()
          ..addAll(points);
        // Read after the device is watched: a point stored between the device read by the
        // screen and the watch reaches the page here
        _newest();
      });
    } on ApiException catch (_) {
      // The trail is optional
    }
  }

  void _onEvent(Map<String, dynamic> event) {
    switch (event['type']) {
      case 'position':
        final position = Position.fromJson(event['position'] as Map<String, dynamic>);
        setState(() {
          _trail.add(position);
          _trail.sort((a, b) => a.time.compareTo(b.time));
          if (device.lastPosition == null || !position.time.isBefore(device.lastPosition!.time)) device.lastPosition = position;
          device.lastSeenAt = DateTime.now();
        });
        _center();
      case 'device':
        setState(() => device.applyEvent(event));
      case 'car_alarm':
        setState(() => device.applyCarAlarm(event));
      case 'incident':
        setState(() => device.applyIncident(event));
      case 'theft':
        setState(() => device.applyTheft(event));
      case 'command':
        ref.invalidate(deviceProvider(device.id));
    }
  }

  /// Followed: in the middle of the map left free by the panel, which on a phone covers the
  /// center of the whole map
  void _center() {
    final point = device.lastPosition?.point;
    if (!mounted || !_follow || !_mapReady || point == null) return;
    final panel = _panelKey.currentContext?.size?.height ?? 0;
    _map.move(point, _map.camera.zoom, offset: Offset(0, -(panel + 8) / 2));
  }

  /// The panel has its height only once laid out
  void _centerAfterLayout() => WidgetsBinding.instance.addPostFrameCallback((_) => _center());

  Future<void> _command(String type, [int seconds = 0]) async {
    final l = context.l10n;
    setState(() => _busy = true);
    try {
      // The pause of the antitheft needs a recent login
      final sent = await withRecentLogin(
          context, ref, () => ref.read(apiProvider).post('/api/devices/${device.id}/commands', {'type': type, 'seconds': seconds}));
      if (sent && mounted) showMessage(context, device.connected ? l.commandSent : l.commandQueued);
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final l = context.l10n;
    final p = device.lastPosition;
    final trail = [for (final item in _trail) if (item.lat != null && !item.stale) LatLng(item.lat!, item.lon!)];
    // Where the owner parked it
    final parking = device.isOwner && !device.isPhone ? (ref.watch(parkingProvider(device.id)).value?['parking'] as Map<String, dynamic>?) : null;
    return Stack(children: [
      BaseMap(
        controller: _map,
        center: p?.point,
        zoom: 16,
        // The panel covers the bottom of the map; on the left on top the banner of the alarm
        attributionAlignment: device.alarming ? Alignment.topRight : Alignment.topLeft,
        attributionPadding: EdgeInsets.fromLTRB(4, _bannerSpace, 4, 4),
        onReady: () {
          _mapReady = true;
          _centerAfterLayout();
        },
        layers: [
          if (trail.length > 1) PolylineLayer(polylines: [Polyline(points: trail, color: device.color, strokeWidth: 4)]),
          if (p?.fromCell == true && p?.cellAccuracy != null)
            CircleLayer(circles: [
              CircleMarker(
                point: p!.point!,
                radius: p.cellAccuracy!.toDouble(),
                useRadiusInMeter: true,
                color: device.color.withValues(alpha: 0.15),
                borderColor: device.color,
                borderStrokeWidth: 1,
              ),
            ]),
          if (parking?['lat'] != null)
            MarkerLayer(markers: [
              Marker(
                key: const Key('parkingMarker'),
                point: LatLng((parking!['lat'] as num).toDouble(), (parking['lon'] as num).toDouble()),
                width: 32,
                height: 32,
                child: const Icon(Icons.local_parking, color: Colors.white, shadows: [Shadow(blurRadius: 4)]),
              ),
            ]),
          if (p?.point != null)
            MarkerLayer(markers: [Marker(point: p!.point!, width: 44, height: 44, child: DeviceMarker(device: device))]),
        ],
      ),
      Positioned(
        right: 12,
        top: 12,
        child: FloatingActionButton.small(
          heroTag: 'follow',
          tooltip: _follow ? l.followOn : l.followOff,
          onPressed: () {
            setState(() => _follow = !_follow);
            _center();
          },
          child: Icon(_follow ? Icons.gps_fixed : Icons.gps_not_fixed),
        ),
      ),
      Positioned(
        left: 8,
        right: 8,
        bottom: 8,
        child: Align(
          alignment: Alignment.bottomLeft,
          child: NotificationListener<SizeChangedLayoutNotification>(
            onNotification: (_) {
              _centerAfterLayout();
              return true;
            },
            child: SizeChangedLayoutNotifier(
              key: _panelKey,
              child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 720), child: _panel(context, p)),
            ),
          ),
        ),
      ),
      // Over the panel, that is tall on a small screen: the alarm comes first
      if (device.alarming)
        Positioned(
          left: 8,
          right: 64,
          top: 12,
          child: Align(
            alignment: Alignment.topLeft,
            child: AlarmBanner(
              device: device,
              busy: _busy,
              onFollow: () => _command('live', 1800),
              onChanged: () => setState(() => device.incident = null),
            ),
          ),
        ),
    ]);
  }

  /// Room on top for the banner of the alarm, with its buttons on one or two rows on a phone
  double get _bannerSpace => switch (device.incident?.kind) {
        'silence' => 160,
        _ when device.incident != null => device.incident!.contactTold ? 116 : 96,
        _ => device.carAlarmActive ? 96 : 4,
      };

  Widget _panel(BuildContext context, Position? p) {
    final l = context.l10n;
    final signal = signalQuality(l, p?.signal, context.appColors);
    final satellites = satelliteQuality(l, p?.satellites, context.appColors);
    final theme = Theme.of(context);
    // Walking directions to the car or to a friend (not to one's own phone)
    final walk = p?.point == null || (device.isPhone && device.isOwner)
        ? null
        : ActionChip(
            key: const Key('walkTo'),
            avatar: const Icon(Icons.directions_walk, size: 18),
            label: Text(l.walkTo),
            onPressed: () => _walkTo(p!.point!),
          );
    return AccentCard(
      elevation: 6,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (!device.isOwner) ...[
            Text(
              l.viewerNotice(
                device.ownerName ?? '',
                device.shareExpiresAt == null ? '' : l.viewerUntil(formatDate(device.shareExpiresAt!)),
              ),
              style: theme.textTheme.labelMedium,
            ),
            const SizedBox(height: 6),
          ],
          Row(children: [
            Icon(Icons.circle, size: 12, color: device.connected ? context.appColors.good : context.appColors.neutral),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                [
                  if (device.isPaused)
                    l.phonePausedUntil(formatTime(device.pausedUntil!))
                  else
                    device.connected
                        ? (device.isPhone ? l.sharingActive : device.isVehicle ? l.vehicleDriving : (device.isLive ? l.liveUntil(formatTime(device.liveUntil!)) : l.connected))
                        : l.notConnected(formatAgo(l, device.lastSeenAt)),
                  if (device.battery != null) l.battery(device.battery!),
                ].join(' · '),
                style: theme.textTheme.bodySmall,
              ),
            ),
            if (p?.speed != null && p?.status == TrackStatus.moving) Text('${p!.speed} km/h', style: theme.textTheme.titleLarge),
          ]),
          const SizedBox(height: 6),
          Text(
            p == null
                ? l.noPositionReceived
                : [
                    statusLabel(l, p.status),
                    formatDayTime(p.time),
                    if (p.stale) p.fromCell ? l.cellEstimate('${p.cellAccuracy ?? '?'}') : l.noFix,
                    // Licence of the positions of the cells (OpenCelliD, CC BY-SA)
                    if (p.stale && p.fromCell && ref.read(sessionProvider).config?.cellAttribution != null)
                      l.cellSource(ref.read(sessionProvider).config!.cellAttribution!),
                  ].join(' · '),
          ),
          // Where it is, with a fix (an estimate from the cell has no address)
          if (p?.point != null && !p!.stale) PlaceText(point: p.point!),
          if (p != null && !device.isTracker && device.isOwner) ...[
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 4, children: [
              if (p.accuracy != null) _chip(Icons.gps_fixed, l.accuracyMeters('${p.accuracy}'), null),
              if (p.altitude != null) _chip(Icons.terrain, '${p.altitude} m', null),
            ]),
          ],
          if (p != null && device.isOwner && device.isTracker) ...[
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 4, children: [
              _chip(Icons.signal_cellular_alt, p.signal == null ? signal.label : '${p.signal} dBm', signal.color),
              _chip(Icons.satellite_alt, p.satellites == null ? satellites.label : '${p.satellites} sat', satellites.color),
              if (p.voltage != null) _chip(Icons.battery_std, '${formatDecimal(p.voltage!, 1)} V', p.voltage! < 11.8 ? context.appColors.bad : null),
              if (p.temperature != null) _chip(Icons.thermostat, '${formatDecimal(p.temperature!, 1)} °C', null),
              if (p.altitude != null) _chip(Icons.terrain, '${p.altitude} m', null),
              for (final event in eventLabels(l, p.events)) _chip(Icons.warning_amber, event, context.appColors.bad),
            ]),
          ],
          if (walk != null && !(device.isOwner && device.isTracker) && !(device.isOwner && device.isVehicle)) ...[
            const SizedBox(height: 8),
            walk,
          ],
          if (device.isOwner && device.isVehicle) ...[
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 8, children: [?walk, ParkingChip(deviceId: device.id)]),
          ],
          if (device.isOwner && device.isTracker) ...[
            const Divider(height: 20),
            Wrap(spacing: 8, runSpacing: 8, children: [
              ?walk,
              ParkingChip(deviceId: device.id),
              ActionChip(
                avatar: const Icon(Icons.play_arrow, size: 18),
                label: Text(l.live30),
                onPressed: _busy ? null : () => _command('live', 1800),
              ),
              if (device.isLive)
                ActionChip(
                  avatar: const Icon(Icons.stop, size: 18),
                  label: Text(l.stopLive),
                  onPressed: _busy ? null : () => _command('live', 0),
                ),
              ActionChip(
                avatar: const Icon(Icons.my_location, size: 18),
                label: Text(l.locate),
                onPressed: _busy ? null : () => _command('locate'),
              ),
              if (device.theft == null)
                _antitheftChip()
              else
                FilledButton(
                  key: const Key('theftOpenActive'),
                  style: FilledButton.styleFrom(backgroundColor: theftRed, foregroundColor: Colors.white),
                  onPressed: () => context.go('/devices/${device.id}/theft'),
                  child: Text(l.theftOpenActive),
                ),
            ]),
          ],
        ]),
      ),
    );
  }

  /// Walking route to the position, no Google services: on Android the maps app of the phone
  /// (geo:, e.g. OsmAnd or Organic Maps, the route from there), on the web or without such an
  /// app the walking directions of OpenStreetMap in the browser
  Future<void> _walkTo(LatLng point) async {
    final at = '${point.latitude},${point.longitude}';
    if (!ref.read(apiProvider).web) {
      final label = device.name.isEmpty ? '' : '(${Uri.encodeComponent(device.name)})';
      final opened = await ref.read(urlOpenerProvider)(Uri.parse('geo:$at?q=$at$label')).catchError((Object _) => false);
      if (opened || !mounted) return;
    }
    await openLink(context, ref, Uri.parse('https://www.openstreetmap.org/directions?engine=fossgis_osrm_foot&route=;$at'));
  }

  Widget _antitheftChip() {
    final l = context.l10n;
    final paused = device.antitheftPausedUntil != null && device.antitheftPausedUntil!.isAfter(DateTime.now());
    if (paused) {
      return ActionChip(
        avatar: const Icon(Icons.shield, size: 18),
        label: Text(l.resumeAntitheft(formatDayTime(device.antitheftPausedUntil!))),
        onPressed: _busy ? null : () => _command('antitheft', 0),
      );
    }
    return PopupMenuButton<int>(
      enabled: !_busy,
      tooltip: l.pauseAntitheftTooltip,
      onSelected: (seconds) => _command('antitheft', seconds),
      itemBuilder: (context) => [
        // The car alarm is never paused
        if (device.carAlarmInput) PopupMenuItem(enabled: false, child: Text(l.pauseKeepsCarAlarm)),
        PopupMenuItem(value: 3600, child: Text(l.pause1h)),
        PopupMenuItem(value: 86400, child: Text(l.pause24h)),
        PopupMenuItem(value: 7 * 86400, child: Text(l.pause7d)),
      ],
      child: Chip(avatar: const Icon(Icons.shield_outlined, size: 18), label: Text(l.pauseAntitheft)),
    );
  }

  Widget _chip(IconData icon, String label, Color? color) => Chip(
        visualDensity: VisualDensity.compact,
        // Not a button: no room for the finger around it
        materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
        avatar: Icon(icon, size: 16, color: color),
        label: Text(label, style: const TextStyle(fontSize: 12)),
      );
}

/// Address of a point, about 10 m (the server rounds it the same way); null: not known
final placeProvider = FutureProvider.autoDispose.family<String?, ({int lat, int lon})>((ref, point) async {
  final body = await ref.watch(apiProvider).get('/api/places', {'lat': '${point.lat / 1e4}', 'lon': '${point.lon / 1e4}'}) as Map<String, dynamic>;
  return body['address'] as String?;
});

/// The address of a point, when the server knows it (GEOCODING_URL); nothing otherwise
class PlaceText extends ConsumerWidget {
  const PlaceText({super.key, required this.point});

  final LatLng point;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final address = ref.watch(placeProvider((lat: (point.latitude * 1e4).round(), lon: (point.longitude * 1e4).round()))).value;
    if (address == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Row(children: [
        const Icon(Icons.place, size: 16),
        const SizedBox(width: 4),
        Expanded(child: Text(address, key: const Key('placeText'), style: Theme.of(context).textTheme.bodyMedium)),
      ]),
    );
  }
}
