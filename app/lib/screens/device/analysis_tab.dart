import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:latlong2/latlong.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/models.dart';
import '../../core/providers.dart';
import '../../l10n/app_localizations.dart';
import '../../theme.dart';
import '../../widgets/base_map.dart';
import '../../widgets/charts.dart';
import '../../widgets/track_layers.dart';

double? _num(dynamic value) => value == null ? null : (value as num).toDouble();

/// Analysis of the period: trips and distances, driving data, quality of LTE signal
/// and GNSS fix (also on a coverage map), vehicle battery, data used on the SIM.
class AnalysisTab extends ConsumerWidget {
  const AnalysisTab({super.key, required this.device, required this.period});

  final Device device;
  final Period period;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final trips = ref.watch(analysisProvider(('trips', period)));
    // Phones: only the trips; vehicles fed by a phone: also the statistics (no modem data)
    final empty = AsyncValue.data(const <String, dynamic>{});
    final stats = device.isPhone ? empty : ref.watch(analysisProvider(('stats', period)));
    final distribution = device.isTracker ? ref.watch(analysisProvider(('distribution', period))) : empty;
    final coverage = device.isTracker ? ref.watch(analysisProvider(('coverage', period))) : empty;
    final traffic = device.isTracker ? ref.watch(analysisProvider(('traffic', period))) : empty;

    Widget section(AsyncValue<Map<String, dynamic>> value, List<Widget> Function(Map<String, dynamic>) builder) =>
        value.when(
          loading: () => const Padding(padding: EdgeInsets.all(24), child: Center(child: CircularProgressIndicator())),
          error: (error, _) => Padding(padding: const EdgeInsets.all(16), child: Text(errorText(context.l10n, error))),
          data: (data) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: builder(data)),
        );

    return RefreshIndicator(
      onRefresh: () async {
        for (final endpoint in ['stats', 'trips', 'distribution', 'coverage', 'traffic']) {
          ref.invalidate(analysisProvider((endpoint, period)));
        }
      },
      child: ListView(
        padding: const EdgeInsets.all(8),
        children: [
          // Pages of the device: statistics over time, costs, deadlines (trackers)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
            child: Wrap(spacing: 8, runSpacing: 4, children: [
              ActionChip(
                key: const Key('openTrends'),
                avatar: const Icon(Icons.bar_chart, size: 18),
                label: Text(context.l10n.trends),
                onPressed: () => context.push('/devices/${device.id}/trends'),
              ),
              ActionChip(
                key: const Key('openCosts'),
                avatar: const Icon(Icons.euro, size: 18),
                label: Text(context.l10n.tripCosts),
                onPressed: () => context.push('/devices/${device.id}/costs'),
              ),
              if (!device.isPhone)
                ActionChip(
                  key: const Key('openRefuels'),
                  avatar: const Icon(Icons.local_gas_station, size: 18),
                  label: Text(context.l10n.refuels),
                  onPressed: () => context.push('/devices/${device.id}/refuels'),
                ),
              if (!device.isPhone)
                ActionChip(
                  key: const Key('openExpenses'),
                  avatar: const Icon(Icons.receipt_long, size: 18),
                  label: Text(context.l10n.expenses),
                  onPressed: () => context.push('/devices/${device.id}/expenses'),
                ),
              if (!device.isPhone && ref.watch(sessionProvider).config?.documents == true)
                ActionChip(
                  key: const Key('openDocuments'),
                  avatar: const Icon(Icons.folder_open, size: 18),
                  label: Text(context.l10n.documents),
                  onPressed: () => context.push('/devices/${device.id}/documents'),
                ),
              if (!device.isPhone)
                ActionChip(
                  key: const Key('openMaintenance'),
                  avatar: const Icon(Icons.build, size: 18),
                  label: Text(context.l10n.maintenance),
                  onPressed: () => context.push('/devices/${device.id}/maintenance'),
                ),
            ]),
          ),
          _ExportBar(period: period),
          section(trips, (data) => _trips(context, ref, data)),
          if (!device.isPhone) section(stats, (data) => _series(context, data)),
          if (device.isTracker) ...[
            section(distribution, (data) => _quality(context, data)),
            section(coverage, (data) => [_coverage(context, data)]),
            section(traffic, (data) => _traffic(context, data)),
          ],
        ],
      ),
    );
  }

  // --- Trips: totals, distance and driving time per day, list
  List<Widget> _trips(BuildContext context, WidgetRef ref, Map<String, dynamic> data) {
    final l = context.l10n;
    final totals = data['totals'] as Map<String, dynamic>;
    final days = (data['days'] as List).cast<Map<String, dynamic>>();
    final trips = (data['trips'] as List).cast<Map<String, dynamic>>();
    final drivers = (data['drivers'] as List? ?? const []).cast<Map<String, dynamic>>();
    final cost = totals['cost'] as Map<String, dynamic>?;
    final energy = data['energyUnit'] as String? ?? 'l';
    final score = totals['score'] as int?;
    final harsh = ['harshBrakes', 'harshAccels', 'harshTurns'].fold<int>(0, (sum, key) => sum + (totals[key] as int? ?? 0));
    final crashes = totals['crashes'] as int? ?? 0;
    return [
      _KpiGrid(children: [
        _Kpi(icon: Icons.route, label: l.kpiDistance, value: '${formatDecimal(_num(totals['distanceKm'])!, 1)} km'),
        _Kpi(icon: Icons.timer, label: l.kpiDriving, value: formatDuration(l, totals['drivingMin'] as int)),
        _Kpi(icon: Icons.speed, label: l.kpiMaxSpeed, value: '${totals['maxSpeed']} km/h'),
        _Kpi(icon: Icons.flag, label: l.kpiTrips, value: '${totals['trips']}'),
        // Costs when the owner entered consumption or wear
        if (cost?['cost'] != null)
          _Kpi(icon: Icons.euro, label: l.kpiCost, value: formatEuro(cost!['cost'] as num))
        else if (cost?['fuelL'] != null)
          _Kpi(
              icon: energy == 'kWh' ? Icons.bolt : Icons.local_gas_station,
              label: energy == 'kWh' ? l.mEnergy : l.kpiFuel,
              value: '${formatDecimal((cost!['fuelL'] as num).toDouble(), 1)} $energy'),
        // Driving style of the trips: score, harsh manoeuvres, crashes
        if (score != null) ...[
          _Kpi(icon: Icons.emoji_events, label: l.kpiDrivingScore, value: l.drivingScoreValue(score)),
          _Kpi(icon: Icons.warning_amber, label: l.kpiHarsh, value: '$harsh'),
        ],
        if (crashes > 0) _Kpi(icon: Icons.minor_crash, label: l.kpiCrashes, value: '$crashes'),
      ]),
      if (score != null)
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
          child: Text(l.drivingStyleHint, style: Theme.of(context).textTheme.bodySmall),
        ),
      // Who drove in the period, when a driver is known
      if (drivers.any((driver) => driver['id'] != null))
        Card(
          key: const Key('drivers'),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            ListTile(leading: const Icon(Icons.people), title: Text(l.drivers)),
            for (final driver in drivers)
              ListTile(
                dense: true,
                leading: Icon(driver['id'] == null ? Icons.person_outline : Icons.person),
                title: Text(driver['name'] as String? ?? l.driverUnknown),
                subtitle: Text(l.driverTotals(
                  driver['trips'] as int,
                  formatDecimal(_num(driver['distanceKm'])!, 1),
                  driver['score'] == null ? '-' : l.drivingScoreValue(driver['score'] as int),
                )),
              ),
          ]),
        ),
      if (days.length > 1)
        ChartCard(
          title: l.kmPerDay,
          child: Bars(
            labels: [for (final d in days) (d['day'] as String).substring(5).split('-').reversed.join('/')],
            values: [for (final d in days) _num(d['distanceKm'])!],
            unit: ' km',
          ),
        ),
      if (days.length > 1)
        ChartCard(
          title: l.drivingPerDay,
          child: Bars(
            labels: [for (final d in days) (d['day'] as String).substring(5).split('-').reversed.join('/')],
            values: [for (final d in days) (d['drivingMin'] as int).toDouble()],
            unit: ' min',
            color: context.appColors.teal,
          ),
        ),
      if (trips.isNotEmpty)
        Card(
          child: ExpansionTile(
            leading: const Icon(Icons.list),
            title: Text(l.tripsList(trips.length)),
            children: [
              for (final trip in trips.reversed.take(100))
                ListTile(
                  dense: true,
                  leading: IconButton(
                    key: Key('tag${trip['start']}'),
                    tooltip: l.tripPurpose,
                    icon: Icon(switch (trip['purpose']) {
                      'business' => Icons.work,
                      'personal' => Icons.home,
                      _ => Icons.label_outline,
                    }),
                    onPressed: () => _tag(context, ref, trip),
                  ),
                  trailing: const Icon(Icons.map_outlined),
                  onTap: () => showTripMap(context, device, DateTime.parse(trip['start'] as String), DateTime.parse(trip['end'] as String)),
                  title: Text('${formatDayTime(DateTime.parse(trip['start'] as String).toLocal())} – '
                      '${formatTime(DateTime.parse(trip['end'] as String).toLocal())}'),
                  subtitle: Text([
                    // Where from and where to, when the server knows the addresses
                    if (trip['startAddress'] != null || trip['endAddress'] != null)
                      '${trip['startAddress'] ?? '…'} – ${trip['endAddress'] ?? '…'}',
                    l.tripDetail(
                      formatDecimal(_num(trip['distanceKm'])!, 1),
                      formatDuration(l, trip['durationMin'] as int),
                      '${trip['avgSpeed']}',
                      '${trip['maxSpeed']}',
                    ),
                    if (trip['cost'] != null) costText(l, trip['cost'] as Map<String, dynamic>, energy: energy),
                    if (trip['score'] != null) _style(l, trip),
                    if (trip['driver'] != null) _driver(l, trip['driver'] as Map<String, dynamic>),
                    if ((trip['note'] as String? ?? '').isNotEmpty) trip['note'] as String,
                  ].join('\n')),
                ),
            ],
          ),
        ),
    ];
  }

  /// Score of a trip, its harsh manoeuvres and a crash
  static String _style(AppLocalizations l, Map<String, dynamic> trip) {
    final counts = [for (final key in ['harshBrakes', 'harshAccels', 'harshTurns']) trip[key] as int? ?? 0];
    return [
      l.tripStyle(trip['score'] as int),
      if (counts.any((count) => count > 0)) l.harshDetail('${counts[0]}', '${counts[1]}', '${counts[2]}'),
      if ((trip['crashes'] as int? ?? 0) > 0) l.tripCrash,
    ].join(' · ');
  }

  static String _driver(AppLocalizations l, Map<String, dynamic> driver) =>
      driver['source'] == 'phone' ? l.tripDriverPhone(driver['name'] as String) : l.tripDriver(driver['name'] as String);

  /// Trip log: business or personal, with a note and the driver (the people who can drive it)
  Future<void> _tag(BuildContext context, WidgetRef ref, Map<String, dynamic> trip) async {
    final api = ref.read(apiProvider);
    final List<({int id, String name})> drivers;
    try {
      final body = await api.get('/api/devices/${device.id}/drivers') as Map<String, dynamic>;
      drivers = [
        for (final user in (body['drivers'] as List).cast<Map<String, dynamic>>()) (id: user['id'] as int, name: user['name'] as String),
      ];
    } on ApiException catch (error) {
      if (context.mounted) showError(context, error);
      return;
    }
    if (!context.mounted) return;
    final driver = trip['driver'] as Map<String, dynamic>?;
    final result = await showDialog<({String? purpose, String note, int? driverId})>(
      context: context,
      builder: (_) => _TagDialog(
        purpose: trip['purpose'] as String?,
        note: trip['note'] as String? ?? '',
        drivers: drivers,
        driverId: driver?['source'] == 'manual' ? driver!['id'] as int : null,
      ),
    );
    if (result == null) return;
    try {
      await api.put('/api/devices/${device.id}/trips/tag', {
        'start': trip['start'],
        'purpose': result.purpose,
        'note': result.note,
        'driverId': result.driverId,
      });
      ref.invalidate(analysisProvider(('trips', period)));
    } on ApiException catch (error) {
      if (context.mounted) showError(context, error);
    }
  }

  // --- Time series
  List<Widget> _series(BuildContext context, Map<String, dynamic> data) {
    final l = context.l10n;
    final rows = (data['series'] as List).cast<Map<String, dynamic>>();
    if (rows.isEmpty) return [Card(child: Padding(padding: const EdgeInsets.all(24), child: Text(l.noData)))];
    double x(Map<String, dynamic> row) => DateTime.parse(row['bucket'] as String).millisecondsSinceEpoch.toDouble();
    List<FlSpot> spots(String key) => [
          for (final row in rows) row[key] == null ? FlSpot.nullSpot : FlSpot(x(row), _num(row[key])!),
        ];
    final bucket = {
          '2 minutes': l.bucket2m,
          '10 minutes': l.bucket10m,
          '1 hour': l.bucket1h,
          '6 hours': l.bucket6h,
          '1 day': l.bucket1d,
        }[data['bucket']] ??
        data['bucket'] as String;
    final from = period.from, to = period.to;
    final hasClimate = rows.any((row) => row['temperature'] != null);
    final hasVoltage = rows.any((row) => row['voltage'] != null);

    return [
      ChartCard(
        title: l.chartSpeed,
        subtitle: l.chartSpeedSub(bucket),
        child: TimeChart(from: from, to: to, unit: ' km/h', minY: 0, series: [
          Series(l.seriesMax, context.appColors.bad, spots('max_speed')),
          Series(l.seriesAvgMoving, context.appColors.blue, spots('avg_speed'), area: true),
        ]),
      ),
      ChartCard(
        title: l.chartSignal,
        subtitle: l.chartSignalSub,
        child: TimeChart(
          from: from,
          to: to,
          unit: ' dBm',
          series: [
            Series(l.seriesAvg, context.appColors.indigo, spots('avg_signal')),
            Series(l.seriesMin, context.appColors.warning, spots('min_signal'), dashed: true),
          ],
          thresholds: [(y: -105, label: l.thresholdPoor, color: context.appColors.bad)],
        ),
      ),
      ChartCard(
        title: l.chartSatellites,
        subtitle: l.chartSatellitesSub,
        child: TimeChart(
          from: from,
          to: to,
          minY: 0,
          series: [
            Series(l.seriesAvg, context.appColors.good, spots('avg_satellites')),
            Series(l.seriesMin, context.appColors.warning, spots('min_satellites'), dashed: true),
          ],
          thresholds: [(y: 6, label: l.thresholdWeakFix, color: context.appColors.warning)],
        ),
      ),
      ChartCard(
        title: l.chartAltitude,
        child: TimeChart(from: from, to: to, unit: ' m', series: [Series(l.chartAltitude, context.appColors.brown, spots('altitude'), area: true)]),
      ),
      if (hasVoltage)
        ChartCard(
          title: l.chartBattery,
          subtitle: l.chartBatterySub,
          child: TimeChart(
            from: from,
            to: to,
            unit: ' V',
            series: [
              Series(l.seriesAvg, context.appColors.teal, spots('voltage')),
              Series(l.seriesMin, context.appColors.bad, spots('min_voltage'), dashed: true),
            ],
            thresholds: [(y: 11.8, label: '11.8 V', color: context.appColors.bad)],
          ),
        ),
      if (hasClimate)
        ChartCard(
          title: l.chartTemperature,
          child: TimeChart(from: from, to: to, unit: ' °C', series: [Series(l.chartTemperature, context.appColors.rust, spots('temperature'))]),
        ),
      if (rows.any((row) => row['pressure'] != null))
        ChartCard(
          title: l.chartPressure,
          child: TimeChart(from: from, to: to, unit: ' hPa', series: [Series(l.chartPressure, context.appColors.neutral, spots('pressure'))]),
        ),
      ChartCard(
        title: l.chartPoints,
        subtitle: l.chartPointsSub,
        child: TimeChart(from: from, to: to, minY: 0, series: [
          Series(l.seriesPoints, context.appColors.blue, spots('points'), area: true),
          Series(l.seriesNoFix, context.appColors.bad, spots('stale_points')),
        ]),
      ),
    ];
  }

  // --- Distributions and fix quality
  List<Widget> _quality(BuildContext context, Map<String, dynamic> data) {
    final l = context.l10n;
    final quality = data['quality'] as Map<String, dynamic>;
    final total = (quality['total'] as int).toDouble();
    if (total == 0) return const [];
    final stale = (quality['stale'] as int).toDouble();
    final weakFix = (quality['weak_fix'] as int).toDouble();
    final signal = (data['signal'] as List).cast<Map<String, dynamic>>();
    final satellites = (data['satellites'] as List).cast<Map<String, dynamic>>();
    final speed = (data['speed'] as List).cast<Map<String, dynamic>>();
    return [
      ChartCard(
        title: l.chartFixQuality,
        height: 150,
        child: Donut(items: [
          (label: l.fixGood, value: total - stale - weakFix, color: context.appColors.good),
          (label: l.fixWeak, value: weakFix, color: context.appColors.warning),
          (label: l.seriesNoFix, value: stale, color: context.appColors.bad),
        ]),
      ),
      ChartCard(
        title: l.chartSignalDistribution,
        subtitle: l.weakSignalShare((quality['weak_signal'] as int) * 100 ~/ total),
        child: Bars(
          labels: [for (final row in signal) '${row['value']}'],
          values: [for (final row in signal) (row['count'] as int).toDouble()],
          colors: [for (final row in signal) signalQuality(l, row['value'] as int, context.appColors).color],
        ),
      ),
      ChartCard(
        title: l.chartSatelliteDistribution,
        child: Bars(
          labels: [for (final row in satellites) '${row['value']}'],
          values: [for (final row in satellites) (row['count'] as int).toDouble()],
          colors: [for (final row in satellites) satelliteQuality(l, row['value'] as int, context.appColors).color],
        ),
      ),
      if (speed.isNotEmpty)
        ChartCard(
          title: l.chartSpeedDistribution,
          subtitle: l.chartSpeedDistributionSub,
          child: Bars(
            labels: [for (final row in speed) '${row['value']}'],
            values: [for (final row in speed) (row['count'] as int).toDouble()],
            color: context.appColors.blue,
          ),
        ),
    ];
  }

  // --- Coverage map: grid of about 100 m colored by the average signal
  Widget _coverage(BuildContext context, Map<String, dynamic> data) {
    final l = context.l10n;
    final cells = (data['cells'] as List).cast<Map<String, dynamic>>();
    if (cells.isEmpty) return const SizedBox.shrink();
    return ChartCard(
      title: l.chartCoverage,
      subtitle: l.chartCoverageSub,
      height: 280,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(8),
        child: BaseMap(
          fit: [for (final c in cells) LatLng(_num(c['lat'])!, _num(c['lon'])!)],
          layers: [
            CircleLayer(circles: [
              for (final c in cells)
                CircleMarker(
                  point: LatLng(_num(c['lat'])!, _num(c['lon'])!),
                  radius: 60,
                  useRadiusInMeter: true,
                  color: (c['avg_signal'] == null
                          ? context.appColors.neutral
                          : signalQuality(l, c['avg_signal'] as int, context.appColors).color)
                      .withValues(alpha: 0.55),
                ),
            ]),
          ],
        ),
      ),
    );
  }

  // --- Data on the SIM: per day and projection of the month against the plan
  List<Widget> _traffic(BuildContext context, Map<String, dynamic> data) {
    final l = context.l10n;
    final daily = (data['daily'] as List).cast<Map<String, dynamic>>();
    final budget = _num(data['budgetBytes'])!;
    final month = data['month'] as Map<String, dynamic>;
    final used = _num(month['estimatedBytes'])!;
    final projected = _num(month['projectedBytes'])!;
    final ratio = budget > 0 ? projected / budget : 0.0;
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(l.simMonth, style: Theme.of(context).textTheme.titleMedium),
            const SizedBox(height: 8),
            LinearProgressIndicator(
              value: (used / budget).clamp(0, 1),
              minHeight: 10,
              color: ratio > 1 ? context.appColors.bad : (ratio > 0.8 ? context.appColors.warning : context.appColors.good),
              borderRadius: BorderRadius.circular(5),
            ),
            const SizedBox(height: 8),
            Text(l.simUsed(formatBytes(used), formatBytes(budget), formatBytes(projected), (ratio * 100).round())),
            Text(l.simEstimate, style: Theme.of(context).textTheme.bodySmall),
          ]),
        ),
      ),
      if (daily.isNotEmpty)
        ChartCard(
          title: l.dataPerDay,
          subtitle: l.dataPerDaySub,
          child: Bars(
            labels: [for (final d in daily) (d['day'] as String).substring(5).split('-').reversed.join('/')],
            values: [for (final d in daily) _num(d['estimatedBytes'])! / 1024],
            unit: ' KB',
            color: context.appColors.purple,
            limit: budget / 30 / 1024,
            limitLabel: l.budget,
          ),
        ),
    ];
  }
}

/// Tiles in 2 or more columns that fill the width
class _KpiGrid extends StatelessWidget {
  const _KpiGrid({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (context, constraints) {
        final most = (constraints.maxWidth / 190).floor().clamp(2, 6);
        // As many rows as needed, the tiles spread over them: none is left alone after a full row
        final columns = (children.length / (children.length / most).ceil()).ceil();
        return Column(children: [
          for (var i = 0; i < children.length; i += columns)
            Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              for (final child in children.skip(i).take(columns)) Expanded(child: child),
            ]),
        ]);
      });
}

class _Kpi extends StatelessWidget {
  const _Kpi({required this.icon, required this.label, required this.value});

  final IconData icon;
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: ListTile(
        leading: Icon(icon),
        title: Text(value, style: Theme.of(context).textTheme.titleMedium),
        subtitle: Text(label),
      ),
    );
  }
}

/// Files of the period: GPX (a track per trip, for maps and navigation apps) or CSV
/// (every point, for spreadsheets)
class _ExportBar extends ConsumerStatefulWidget {
  const _ExportBar({required this.period});

  final Period period;

  @override
  ConsumerState<_ExportBar> createState() => _ExportBarState();
}

class _ExportBarState extends ConsumerState<_ExportBar> {
  bool _busy = false;

  Future<void> _export(String format) async {
    setState(() => _busy = true);
    try {
      if (format == 'logbook') {
        // Month of the end of the period
        final to = widget.period.to.toLocal();
        await downloadFile(ref, '/api/devices/${widget.period.deviceId}/logbook', 'text/csv',
            {'month': '${to.year}-${to.month.toString().padLeft(2, '0')}'});
        return;
      }
      await downloadFile(ref, '/api/devices/${widget.period.deviceId}/export', format == 'gpx' ? 'application/gpx+xml' : 'text/csv',
          {...periodQuery(widget.period), 'format': format});
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return Card(
      child: Column(children: [
        ListTile(
          leading: const Icon(Icons.download),
          title: Text(l.exportPeriod),
          subtitle: Text(l.exportHint),
          trailing: Wrap(spacing: 4, children: [
            OutlinedButton(onPressed: _busy ? null : () => _export('gpx'), child: const Text('GPX')),
            OutlinedButton(onPressed: _busy ? null : () => _export('csv'), child: const Text('CSV')),
          ]),
        ),
        ListTile(
          leading: const Icon(Icons.receipt_long),
          title: Text(l.logbook),
          subtitle: Text(l.logbookHint),
          trailing: OutlinedButton(
            key: const Key('exportLogbook'),
            onPressed: _busy ? null : () => _export('logbook'),
            child: const Text('CSV'),
          ),
        ),
      ]),
    );
  }
}

class _TagDialog extends StatefulWidget {
  const _TagDialog({required this.purpose, required this.note, this.drivers = const [], this.driverId});

  final String? purpose;
  final String note;

  /// Who can be chosen; the driver chosen (null: from the phones)
  final List<({int id, String name})> drivers;
  final int? driverId;

  @override
  State<_TagDialog> createState() => _TagDialogState();
}

class _TagDialogState extends State<_TagDialog> {
  late String? _purpose = widget.purpose;
  late final _note = TextEditingController(text: widget.note);
  late int? _driver = widget.driverId;

  @override
  void dispose() {
    _note.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(l.tripPurpose),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        SegmentedButton<String>(
          key: const Key('purpose'),
          segments: [
            ButtonSegment(value: 'business', label: Text(l.purposeBusiness), icon: const Icon(Icons.work)),
            ButtonSegment(value: 'personal', label: Text(l.purposePersonal), icon: const Icon(Icons.home)),
            ButtonSegment(value: 'none', label: Text(l.purposeNone)),
          ],
          selected: {_purpose ?? 'none'},
          onSelectionChanged: (selection) => setState(() => _purpose = selection.first == 'none' ? null : selection.first),
        ),
        TextField(
          key: const Key('tripNote'),
          controller: _note,
          maxLength: 200,
          decoration: InputDecoration(labelText: l.tripNote),
        ),
        DropdownButtonFormField<int?>(
          key: const Key('tripDriver'),
          initialValue: widget.drivers.any((driver) => driver.id == _driver) ? _driver : null,
          isExpanded: true,
          decoration: InputDecoration(labelText: l.tripDriverLabel),
          items: [
            DropdownMenuItem(value: null, child: Text(l.tripDriverAuto)),
            for (final driver in widget.drivers) DropdownMenuItem(value: driver.id, child: Text(driver.name)),
          ],
          onChanged: (value) => setState(() => _driver = value),
        ),
      ]),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
        FilledButton(
          key: const Key('tagSave'),
          onPressed: () => Navigator.pop(context, (purpose: _purpose, note: _note.text.trim(), driverId: _driver)),
          child: Text(l.save),
        ),
      ],
    );
  }
}

/// Track of a trip on a map, in a sheet
void showTripMap(BuildContext context, Device device, DateTime start, DateTime end) {
  showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    builder: (context) => SizedBox(
      height: MediaQuery.sizeOf(context).height * 0.7,
      child: _TripMap(period: (deviceId: device.id, from: start, to: end), color: device.color),
    ),
  );
}

class _TripMap extends ConsumerWidget {
  const _TripMap({required this.period, required this.color});

  final Period period;
  final Color color;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    return ref.watch(positionsProvider(period)).when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, _) => Center(child: Text(errorText(l, error))),
          data: (data) {
            final points = [for (final p in data.positions) if (p.point != null) p.point!];
            if (points.isEmpty) return Center(child: Text(l.noPositions));
            return Column(children: [
              ListTile(
                title: Text('${formatDayTime(period.from.toLocal())} – ${formatTime(period.to.toLocal())}'),
                trailing: IconButton(icon: const Icon(Icons.close), onPressed: () => Navigator.pop(context)),
              ),
              Expanded(
                child: BaseMap(
                  fit: points,
                  center: points.length == 1 ? points.first : null,
                  layers: [
                    PolylineLayer(polylines: trackPolylines(data.positions, TrackColoring.plain, color)),
                    MarkerLayer(markers: [
                      Marker(point: points.first, child: Icon(Icons.trip_origin, color: context.appColors.good)),
                      Marker(point: points.last, child: Icon(Icons.flag, color: context.appColors.bad)),
                    ]),
                  ],
                ),
              ),
            ]);
          },
        );
  }
}
