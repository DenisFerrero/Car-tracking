import 'dart:math' as math;

import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/providers.dart';
import '../../l10n/app_localizations.dart';
import '../../theme.dart';
import '../../widgets/charts.dart';

final vehicleProvider = FutureProvider.autoDispose.family<Map<String, dynamic>, int>(
  (ref, id) async => await ref.watch(apiProvider).get('/api/devices/$id/vehicle') as Map<String, dynamic>,
);

/// Allowed values, as the backend checks them (consumption in the unit of the owner)
const consumptionRange = {'l_per_100km': (min: 1.0, max: 50.0), 'km_per_l': (min: 2.0, max: 100.0)};
const _priceRange = (min: 0.0, max: 10.0);
const _wearRange = (min: 0.0, max: 10.0);
const _reimbursementRange = (min: 0.0, max: 10.0);

const fuelTypes = ['petrol', 'diesel', 'lpg', 'hybrid', 'electric'];

String _text(Object? value) => value == null ? '' : NumberFormat('0.###', Intl.getCurrentLocale()).format(value as num);
double? _parse(TextEditingController controller) => double.tryParse(controller.text.trim().replaceAll(',', '.'));
String _day(DateTime date) => '${date.year}-${date.month.toString().padLeft(2, '0')}-${date.day.toString().padLeft(2, '0')}';

String fuelTypeLabel(AppLocalizations l, String? type) => switch (type) {
      'petrol' => l.fuelPetrol,
      'diesel' => l.fuelDiesel,
      'lpg' => l.fuelLpg,
      'hybrid' => l.fuelHybrid,
      'electric' => l.fuelElectric,
      _ => l.fuelOther,
    };

/// One of the values over time: price of the fuel (or of the kWh), consumption, wear, mileage
/// allowance
class _Rate {
  const _Rate(this.kind, this.icon);

  final String kind;
  final IconData icon;

  Color color(AppColors colors) => switch (kind) {
        'price' => colors.warning,
        'consumption' => colors.blue,
        'reimbursement' => colors.teal,
        _ => colors.purple,
      };

  String title(AppLocalizations l, [String energy = 'l']) => switch (kind) {
        'price' => energy == 'kWh' ? l.energyPrices : l.fuelPrices,
        'consumption' => l.consumption,
        'reimbursement' => l.reimbursementRate,
        _ => l.wearPerKm,
      };

  String unit(String fuelUnit, [String energy = 'l']) => switch (kind) {
        'price' => '€/$energy',
        'consumption' => fuelUnit == 'l_per_100km' ? '$energy/100 km' : 'km/$energy',
        _ => '€/km',
      };

  ({double min, double max}) range(String fuelUnit) => switch (kind) {
        'price' => _priceRange,
        'consumption' => consumptionRange[fuelUnit]!,
        'reimbursement' => _reimbursementRange,
        _ => _wearRange,
      };

  /// Stored in l/100 km, shown in the unit of the owner
  double shown(num value, String fuelUnit) =>
      kind == 'consumption' && fuelUnit == 'km_per_l' ? double.parse((100 / value).toStringAsFixed(1)) : value.toDouble();

  String format(num value, String fuelUnit, [String energy = 'l']) => switch (kind) {
        'price' => '${formatEuro(value, digits: 3)}/$energy',
        'wear' || 'reimbursement' => '${formatEuro(value, digits: 3)}/km',
        _ => '${_text(shown(value, fuelUnit))} ${unit(fuelUnit, energy)}',
      };
}

const _rates = [
  _Rate('price', Icons.local_gas_station),
  _Rate('consumption', Icons.speed),
  _Rate('wear', Icons.tire_repair),
  _Rate('reimbursement', Icons.work),
];

/// Costs of the trips: price of the fuel, consumption (l/100 km or km/l) and wear per km,
/// each with its history (each trip uses the values of its day). The price can follow the
/// weekly national average (MASE); wear and mileage allowance can come from the ACI tables
/// loaded on the server once a year: the owner picks the model and confirms the value.
class CostsScreen extends ConsumerWidget {
  const CostsScreen({super.key, required this.deviceId});

  final int deviceId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    return Scaffold(
      appBar: AppBar(title: Text(l.tripCosts)),
      body: ref.watch(vehicleProvider(deviceId)).when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (error, _) => Center(child: Text(errorText(l, error))),
            data: (data) => _CostsForm(deviceId: deviceId, profile: data),
          ),
    );
  }
}

class _CostsForm extends ConsumerStatefulWidget {
  const _CostsForm({required this.deviceId, required this.profile});

  final int deviceId;
  final Map<String, dynamic> profile;

  @override
  ConsumerState<_CostsForm> createState() => _CostsFormState();
}

class _CostsFormState extends ConsumerState<_CostsForm> {
  late Map<String, dynamic> _profile = widget.profile;
  late String _unit = _profile['fuelUnit'] as String;
  late String? _fuelType = _profile['fuelType'] as String?;
  late bool _auto = _profile['fuelPriceAuto'] as bool;
  late bool _fromRefuels = _profile['ratesFromRefuels'] as bool? ?? true;
  late final _model = TextEditingController(text: _profile['model'] as String);
  bool _busy = false;

  /// kWh for an electric vehicle (as saved), litres otherwise
  String get _energy => _profile['energyUnit'] as String? ?? 'l';

  /// No national average for the electric ones
  bool get _canAuto => _fuelType != null && _fuelType != 'electric';

  @override
  void dispose() {
    _model.dispose();
    super.dispose();
  }

  /// A request that returns the profile: shown, with a message
  Future<void> _send(Future<Object?> Function() request, String done) async {
    setState(() => _busy = true);
    try {
      final profile = await request() as Map<String, dynamic>;
      setState(() => _profile = profile);
      if (mounted) showMessage(context, done);
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _save() => _send(
        () => ref.read(apiProvider).put('/api/devices/${widget.deviceId}/vehicle', {
          'model': _model.text.trim(),
          'fuelUnit': _unit,
          'fuelType': _fuelType,
          'fuelPriceAuto': _canAuto && _auto,
          'ratesFromRefuels': _fromRefuels,
        }),
        context.l10n.costsSaved,
      );

  Future<void> _addRate(_Rate rate, {double? value}) async {
    final entry = await showDialog<({String validFrom, double value})>(
      context: context,
      builder: (_) => _RateDialog(
          title: rate.title(context.l10n, _energy),
          unit: rate.unit(_unit, _energy),
          range: rate.range(_unit),
          positive: rate.kind == 'price',
          initial: value),
    );
    if (entry == null || !mounted) return;
    await _send(
      () => ref.read(apiProvider).post('/api/devices/${widget.deviceId}/rates',
          {'kind': rate.kind, 'validFrom': entry.validFrom, 'value': entry.value, if (rate.kind == 'consumption') 'unit': _unit}),
      context.l10n.costsSaved,
    );
  }

  /// Wear or total cost per km of a model of the ACI tables, proposed as a new value; the wear
  /// is the cost less the fuel of today (consumption and price) when the table has none
  Future<void> _searchAci(_Rate rate) async {
    final current = _profile['current'] as Map<String, dynamic>;
    final consumption = current['consumption'] as num?;
    final price = current['price'] as num?;
    final value = await showDialog<double>(
      context: context,
      builder: (_) => _AciDialog(
        wear: rate.kind == 'wear',
        fuelPerKm: consumption == null || price == null ? null : consumption / 100 * price,
        query: _model.text.trim(),
        fuelType: _fuelType,
      ),
    );
    if (value != null && mounted) await _addRate(rate, value: value);
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final costPerKm = _profile['costPerKm'] as num?;
    final current = _profile['current'] as Map<String, dynamic>;
    final average = _profile['average'] as Map<String, dynamic>?;
    final rates = _profile['rates'] as Map<String, dynamic>;
    final values = {for (final rate in _rates) rate.kind: ((rates[rate.kind] as List?) ?? const []).cast<Map<String, dynamic>>()};

    return ListView(padding: readable(context, const EdgeInsets.all(16)), children: [
      Card(
        key: const Key('costPerKm'),
        margin: EdgeInsets.zero,
        child: ListTile(
          leading: const Icon(Icons.euro),
          title: Text(costPerKm == null ? l.costPerKmUnset : l.costPerKm(formatEuro(costPerKm, digits: 3))),
          subtitle: Text(l.costsIntro),
        ),
      ),
      const SizedBox(height: 16),

      // The vehicle: model, fuel (for the national average), unit of the consumption
      TextField(
        key: const Key('vehicleModel'),
        controller: _model,
        maxLength: 60,
        decoration: InputDecoration(labelText: l.vehicleModel, hintText: l.vehicleModelHint),
      ),
      DropdownButtonFormField<String?>(
        key: const Key('fuelType'),
        initialValue: _fuelType,
        decoration: InputDecoration(labelText: l.fuelType),
        items: [
          for (final type in [...fuelTypes, null]) DropdownMenuItem(value: type, child: Text(fuelTypeLabel(l, type))),
        ],
        onChanged: (value) => setState(() => _fuelType = value),
      ),
      const SizedBox(height: 12),
      Text(l.consumptionUnit, style: theme.textTheme.labelLarge),
      const SizedBox(height: 8),
      SegmentedButton<String>(
        key: const Key('fuelUnit'),
        segments: [
          ButtonSegment(value: 'l_per_100km', label: Text('$_energy/100 km')),
          ButtonSegment(value: 'km_per_l', label: Text('km/$_energy')),
        ],
        selected: {_unit},
        onSelectionChanged: (selection) => setState(() => _unit = selection.first),
      ),
      SwitchListTile(
        key: const Key('fuelPriceAuto'),
        contentPadding: EdgeInsets.zero,
        title: Text(l.fuelPriceAuto),
        subtitle: Text(switch (_fuelType) { null => l.fuelPriceAutoNeedsType, 'electric' => l.nationalAverageNone, _ => l.fuelPriceAutoHint }),
        value: _canAuto && _auto,
        onChanged: _canAuto ? (value) => setState(() => _auto = value) : null,
      ),
      SwitchListTile(
        key: const Key('ratesFromRefuels'),
        contentPadding: EdgeInsets.zero,
        title: Text(_energy == 'kWh' ? l.chargeRatesFrom : l.ratesFromRefuels),
        subtitle: Text(l.ratesFromRefuelsHint),
        value: _fromRefuels,
        onChanged: (value) => setState(() => _fromRefuels = value),
      ),
      FilledButton(key: const Key('vehicleSave'), onPressed: _busy ? null : _save, child: Text(l.save)),
      if (average != null)
        Card(
          key: const Key('average'),
          margin: const EdgeInsets.only(top: 16),
          child: ListTile(
            leading: const Icon(Icons.public),
            title: Text(l.nationalAverage(fuelTypeLabel(l, _profile['fuelType'] as String?), formatEuro(average['price'] as num, digits: 3))),
            subtitle: Text(l.nationalAverageWeek(formatDay(DateTime.parse(average['week'] as String)))),
            trailing: TextButton(
              key: const Key('useAverage'),
              onPressed: _busy ? null : () => _addRate(_rates.first, value: (average['price'] as num).toDouble()),
              child: Text(l.useAverage),
            ),
          ),
        ),
      const SizedBox(height: 8),
      Text(l.ratesHint, style: theme.textTheme.bodySmall),

      for (final rate in _rates) ...[
        const SizedBox(height: 16),
        Row(children: [
          Icon(rate.icon, color: rate.color(context.appColors)),
          const SizedBox(width: 8),
          Expanded(child: Text(rate.title(l, _energy), style: theme.textTheme.titleMedium)),
          TextButton.icon(
            key: Key('add_${rate.kind}'),
            icon: const Icon(Icons.add),
            label: Text(l.addValue),
            onPressed: _busy ? null : () => _addRate(rate),
          ),
        ]),
        Text(current[rate.kind] == null ? l.rateUnset : l.rateNow(rate.format(current[rate.kind] as num, _unit, _energy))),
        if (rate.kind == 'reimbursement') Text(l.reimbursementHint, style: theme.textTheme.bodySmall),
        if (rate.kind == 'wear' || rate.kind == 'reimbursement')
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(
              key: Key('searchAci_${rate.kind}'),
              icon: const Icon(Icons.search),
              label: Text(l.searchAci),
              onPressed: _busy ? null : () => _searchAci(rate),
            ),
          ),
        if (values[rate.kind]!.length > 1) _RateChart(rate: rate, values: values[rate.kind]!, unit: _unit, energy: _energy),
        for (final item in values[rate.kind]!)
          ListTile(
            dense: true,
            contentPadding: EdgeInsets.zero,
            title: Text(rate.format(item['value'] as num, _unit, _energy)),
            subtitle: Text([
              l.validFrom(formatDay(DateTime.parse(item['validFrom'] as String))),
              if (item['source'] == 'refuel') l.rateFromRefuel,
              if (item['source'] == 'auto') l.rateFromAverage,
            ].join(' · ')),
            // The values of the refuels change with the refuels
            trailing: item['source'] == 'refuel' ? null : IconButton(
              key: Key('delete_${rate.kind}_${item['validFrom']}'),
              tooltip: l.delete,
              icon: const Icon(Icons.delete_outline),
              onPressed: _busy
                  ? null
                  : () => _send(
                      () => ref.read(apiProvider).delete('/api/devices/${widget.deviceId}/rates/${rate.kind}/${item['validFrom']}'),
                      l.costsSaved),
            ),
          ),
      ],
    ]);
  }
}

/// A value over time, up to today
class _RateChart extends StatelessWidget {
  const _RateChart({required this.rate, required this.values, required this.unit, required this.energy});

  final _Rate rate;
  final List<Map<String, dynamic>> values;
  final String unit;
  final String energy;

  @override
  Widget build(BuildContext context) {
    final oldest = values.reversed.toList();
    final now = DateTime.now();
    final last = DateTime.parse(oldest.last['validFrom'] as String);
    double y(Map<String, dynamic> item) => rate.shown(item['value'] as num, unit);
    final spots = [
      for (final item in oldest) FlSpot(DateTime.parse(item['validFrom'] as String).millisecondsSinceEpoch.toDouble(), y(item)),
      if (last.isBefore(now)) FlSpot(now.millisecondsSinceEpoch.toDouble(), y(oldest.last)),
    ];
    return ChartCard(
      title: context.l10n.rateTrend,
      height: 160,
      child: TimeChart(
        from: DateTime.parse(oldest.first['validFrom'] as String),
        to: last.isBefore(now) ? now : last,
        unit: ' ${rate.unit(unit, energy)}',
        series: [Series(rate.title(context.l10n, energy), rate.color(context.appColors), spots)],
      ),
    );
  }
}

/// Models of the latest ACI table (make and model, the fuel of the vehicle first): the wear or
/// the total cost per km of the one picked; a web search when the model isn't there
class _AciDialog extends ConsumerStatefulWidget {
  const _AciDialog({required this.wear, required this.fuelPerKm, required this.query, required this.fuelType});

  /// The wear, otherwise the total cost (mileage allowance)
  final bool wear;

  /// €/km of fuel of the vehicle today, to estimate the wear from the total cost
  final double? fuelPerKm;
  final String query;
  final String? fuelType;

  @override
  ConsumerState<_AciDialog> createState() => _AciDialogState();
}

class _AciDialogState extends ConsumerState<_AciDialog> {
  late final _query = TextEditingController(text: widget.query);
  late Future<Map<String, dynamic>> _result = _search();

  /// The error goes to the FutureBuilder, even when it arrives before the next frame
  Future<Map<String, dynamic>> _search() {
    final result = ref
        .read(apiProvider)
        .get('/api/aci-costs', {'q': _query.text.trim(), if (widget.fuelType != null) 'fuelType': widget.fuelType!})
        .then((body) => body as Map<String, dynamic>);
    return result..ignore();
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  Widget _results(AppLocalizations l, Map<String, dynamic> result) {
    final items = (result['items'] as List).cast<Map<String, dynamic>>().where((item) => (widget.wear ? item['wear'] ?? item['cost'] : item['cost']) != null).toList();
    if (result['year'] == null) return Text(l.aciNoTable);
    if (_query.text.trim().isEmpty) return Text(l.aciTypeModel);
    if (items.isEmpty) return Text(l.aciNoResults);
    String perKm(num value) => '${formatEuro(value, digits: 3)}/km';
    // Wear of the table, or estimated: total cost less the fuel (never below 0)
    double? estimate(Map<String, dynamic> item) {
      final cost = item['cost'] as num?;
      if (item['wear'] != null || cost == null || widget.fuelPerKm == null) return (item['wear'] as num?)?.toDouble();
      return double.parse(math.max(0, cost - widget.fuelPerKm!).toStringAsFixed(4));
    }

    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(l.aciYear('${result['year']}')),
      if (widget.wear) Text(widget.fuelPerKm == null ? l.aciWearNeedsFuel : l.aciWearHint(perKm(widget.fuelPerKm!)), style: Theme.of(context).textTheme.bodySmall),
      for (final item in items)
        Builder(builder: (context) {
          final value = widget.wear ? estimate(item) : (item['cost'] as num).toDouble();
          return ListTile(
            key: Key('aci_${item['id']}'),
            dense: true,
            enabled: value != null,
            contentPadding: EdgeInsets.zero,
            title: Text('${item['make']} ${item['model']}'),
            subtitle: Text([
              if (item['fuelType'] != null) fuelTypeLabel(l, item['fuelType'] as String),
              if (item['cost'] != null) l.aciCost(perKm(item['cost'] as num)),
              if (widget.wear && value != null) item['wear'] != null ? l.costWear(perKm(value)) : l.aciWearEstimated(perKm(value)),
            ].join(' · ')),
            onTap: value == null ? null : () => Navigator.pop(context, value),
          );
        }),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(l.searchAci),
      content: SizedBox(
        width: 480,
        child: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            TextField(
              key: const Key('aciQuery'),
              controller: _query,
              maxLength: 60,
              textInputAction: TextInputAction.search,
              decoration: InputDecoration(
                labelText: l.aciQuery,
                suffixIcon: IconButton(
                  key: const Key('aciSearch'),
                  icon: const Icon(Icons.search),
                  onPressed: () => setState(() { _result = _search(); }),
                ),
              ),
              onSubmitted: (_) => setState(() { _result = _search(); }),
            ),
            FutureBuilder(
              future: _result,
              builder: (context, snapshot) => snapshot.hasError
                  ? Text(errorText(l, snapshot.error!))
                  : snapshot.hasData
                      ? _results(l, snapshot.data!)
                      : const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator())),
            ),
          ]),
        ),
      ),
      actions: [
        TextButton(
          key: const Key('aciWeb'),
          onPressed: () => openLink(
            context,
            ref,
            Uri.https('www.google.com', '/search', {'q': 'ACI costi chilometrici ${_query.text.trim()}'.trim()}),
          ),
          child: Text(l.aciSearchWeb),
        ),
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
      ],
    );
  }
}

/// New value from a day (default today)
class _RateDialog extends StatefulWidget {
  const _RateDialog({required this.title, required this.unit, required this.range, this.positive = false, this.initial});

  final String title;
  final String unit;
  final ({double min, double max}) range;

  /// Above the minimum (the price), not equal
  final bool positive;
  final double? initial;

  @override
  State<_RateDialog> createState() => _RateDialogState();
}

class _RateDialogState extends State<_RateDialog> {
  late final _value = TextEditingController(text: _text(widget.initial));
  DateTime _date = DateTime.now();
  String? _error;

  @override
  void dispose() {
    _value.dispose();
    super.dispose();
  }

  void _submit() {
    final value = _parse(_value);
    final range = widget.range;
    // The price must be above 0, the other values can be 0
    final valid = value != null && value <= range.max && (widget.positive ? value > range.min : value >= range.min);
    if (!valid) return setState(() => _error = context.l10n.valueRange(_text(range.min), _text(range.max)));
    Navigator.pop(context, (validFrom: _day(_date), value: value));
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(widget.title),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        TextField(
          key: const Key('rateValue'),
          controller: _value,
          autofocus: true,
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          decoration: InputDecoration(labelText: widget.title, suffixText: widget.unit, errorText: _error),
          onSubmitted: (_) => _submit(),
        ),
        const SizedBox(height: 8),
        Wrap(crossAxisAlignment: WrapCrossAlignment.center, children: [
          Text(l.validFrom(formatDay(_date))),
          TextButton.icon(
            key: const Key('rateDate'),
            icon: const Icon(Icons.event),
            label: Text(l.priceDate),
            onPressed: () async {
              final picked = await showDatePicker(context: context, initialDate: _date, firstDate: DateTime(2000), lastDate: DateTime.now());
              if (picked != null) setState(() => _date = picked);
            },
          ),
        ]),
      ]),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
        FilledButton(key: const Key('rateSave'), onPressed: _submit, child: Text(l.save)),
      ],
    );
  }
}
