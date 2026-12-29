import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/format.dart';
import '../../core/providers.dart';
import '../../l10n/app_localizations.dart';
import '../../theme.dart';

/// Stations near the car: fuel and radius of the search
typedef StationsQuery = ({int deviceId, String? fuel, int radius});

final stationsProvider = FutureProvider.autoDispose.family<Map<String, dynamic>, StationsQuery>((ref, query) async {
  final params = {'radius': '${query.radius}', if (query.fuel != null) 'fuel': query.fuel!};
  return await ref.watch(apiProvider).get('/api/devices/${query.deviceId}/stations', params) as Map<String, dynamic>;
});

String fuelName(AppLocalizations l, String fuel) => switch (fuel) {
      'diesel' => l.fuelDiesel,
      'lpg' => l.fuelLpg,
      _ => l.fuelPetrol,
    };

/// Fuel stations near the last position of the car with the prices of its fuel (open data of
/// the Ministry, communicated by the stations): the cheapest first or the nearest first; a
/// station opens the maps app of the phone
class StationsScreen extends ConsumerStatefulWidget {
  const StationsScreen({super.key, required this.deviceId});

  final int deviceId;

  @override
  ConsumerState<StationsScreen> createState() => _StationsScreenState();
}

class _StationsScreenState extends ConsumerState<StationsScreen> {
  String? _fuel;
  int _radius = 5;
  bool _byPrice = true;

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final data = ref.watch(stationsProvider((deviceId: widget.deviceId, fuel: _fuel, radius: _radius)));
    return Scaffold(
      appBar: AppBar(title: Text(l.fuelStations)),
      body: data.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (error, _) => Center(child: Text(errorText(l, error))),
        data: (state) {
          final fuel = state['fuel'] as String?;
          final stations = [...(state['stations'] as List).cast<Map<String, dynamic>>()];
          double? price(Map<String, dynamic> station) => ((station['self'] ?? station['served']) as num?)?.toDouble();
          if (_byPrice) {
            stations.sort((a, b) => (price(a) ?? double.infinity).compareTo(price(b) ?? double.infinity));
          }
          final cheapest = stations.map(price).whereType<double>().fold<double?>(null, (min, value) => min == null || value < min ? value : min);
          final message = state['enabled'] != true
              ? l.stationsOff
              : fuel == null
                  ? l.stationsNoFuel
                  : state['position'] == null
                      ? l.stationsNoPosition
                      : stations.isEmpty
                          ? l.stationsEmpty('$_radius')
                          : null;
          return ListView(padding: readable(context, const EdgeInsets.all(8)), children: [
            Padding(
              padding: const EdgeInsets.all(8),
              child: Wrap(spacing: 8, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
                SegmentedButton<String>(
                  key: const Key('stationsFuel'),
                  segments: [
                    for (final value in ['petrol', 'diesel', 'lpg']) ButtonSegment(value: value, label: Text(fuelName(l, value))),
                  ],
                  selected: {_fuel ?? fuel ?? 'petrol'},
                  onSelectionChanged: (selection) => setState(() => _fuel = selection.first),
                ),
                DropdownButton<int>(
                  key: const Key('stationsRadius'),
                  value: _radius,
                  items: [for (final km in [2, 5, 10, 20]) DropdownMenuItem(value: km, child: Text(l.radiusKm(km)))],
                  onChanged: (value) => setState(() => _radius = value!),
                ),
                SegmentedButton<bool>(
                  key: const Key('stationsSort'),
                  segments: [
                    ButtonSegment(value: true, icon: const Icon(Icons.euro), label: Text(l.sortByPrice)),
                    ButtonSegment(value: false, icon: const Icon(Icons.near_me), label: Text(l.sortByDistance)),
                  ],
                  selected: {_byPrice},
                  onSelectionChanged: (selection) => setState(() => _byPrice = selection.first),
                ),
              ]),
            ),
            if (message != null)
              Padding(padding: const EdgeInsets.all(24), child: Center(child: Text(message, key: const Key('stationsMessage')))),
            for (final station in stations)
              Card(
                child: ListTile(
                  key: Key('station_${station['id']}'),
                  leading: Icon(Icons.local_gas_station, color: price(station) == cheapest ? context.appColors.good : null),
                  title: Text('${station['brand']} · ${station['name']}'),
                  subtitle: Text([
                    '${station['address']}, ${station['city']} · ${l.stationDistance(formatDecimal((station['distanceKm'] as num).toDouble(), 1))}',
                    [
                      if (station['self'] != null) l.stationSelf(formatEuro(station['self'] as num, digits: 3)),
                      if (station['served'] != null) l.stationServed(formatEuro(station['served'] as num, digits: 3)),
                      if (station['updatedAt'] != null) l.stationUpdated(formatDay(DateTime.parse(station['updatedAt'] as String).toLocal())),
                    ].join(' · '),
                    if (price(station) == cheapest) l.stationCheapest,
                  ].join('\n')),
                  trailing: const Icon(Icons.directions),
                  onTap: () => _open(station),
                ),
              ),
            if (state['extracted'] != null && stations.isNotEmpty)
              Padding(
                padding: const EdgeInsets.all(8),
                child: Text(l.stationsSource(formatDay(DateTime.parse(state['extracted'] as String))),
                    style: Theme.of(context).textTheme.bodySmall),
              ),
          ]);
        },
      ),
    );
  }

  /// The station in the maps app of the phone (geo:), else on OpenStreetMap in the browser
  Future<void> _open(Map<String, dynamic> station) async {
    final at = '${station['lat']},${station['lon']}';
    if (!ref.read(apiProvider).web) {
      final label = Uri.encodeComponent('${station['brand']} ${station['name']}');
      final opened = await ref.read(urlOpenerProvider)(Uri.parse('geo:$at?q=$at($label)')).catchError((Object _) => false);
      if (opened || !mounted) return;
    }
    await openLink(context, ref, Uri.parse('https://www.openstreetmap.org/?mlat=${station['lat']}&mlon=${station['lon']}#map=17/${station['lat']}/${station['lon']}'));
  }
}
