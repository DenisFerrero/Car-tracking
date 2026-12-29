import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';

import '../../core/api.dart';
import '../../core/format.dart';
import '../../core/providers.dart';
import '../../l10n/app_localizations.dart';
import '../summary_screen.dart' show monthName;
import 'documents_screen.dart' show ReceiptButton;

/// Expenses and refuels of a year of a vehicle; year null = the current one
final expensesProvider = FutureProvider.autoDispose.family<Map<String, dynamic>, (int id, int? year)>(
  (ref, key) async => await ref.watch(apiProvider).get('/api/devices/${key.$1}/expenses', {if (key.$2 != null) 'year': '${key.$2}'})
      as Map<String, dynamic>,
);

/// Categories of the backend, in the order of the dialog
const expenseCategories = ['tolls', 'parking', 'fines', 'insurance', 'tax', 'maintenance', 'tyres', 'washing', 'other'];

String expenseCategoryLabel(AppLocalizations l, String category) => switch (category) {
      'tolls' => l.expTolls,
      'parking' => l.expParking,
      'fines' => l.expFines,
      'insurance' => l.mkInsurance,
      'tax' => l.mkTax,
      'maintenance' => l.expMaintenance,
      'tyres' => l.expTyres,
      'washing' => l.expWashing,
      _ => l.expOther,
    };

IconData _icon(String category) => switch (category) {
      'tolls' => Icons.toll,
      'parking' => Icons.local_parking,
      'fines' => Icons.gavel,
      'insurance' => Icons.shield_outlined,
      'tax' => Icons.account_balance,
      'maintenance' => Icons.build,
      'tyres' => Icons.tire_repair,
      'washing' => Icons.local_car_wash,
      _ => Icons.receipt_long,
    };

/// Parts of the bar: few enough to tell their colors apart. A part keeps its color whatever the
/// others are; the colors are checked for color blindness on the surface of each theme
enum _Group {
  fuel(Color(0xFFC27C00), Color(0xFFD28E05), {}),
  cover(Color(0xFF257DE0), Color(0xFF338CED), {'insurance', 'tax'}),
  upkeep(Color(0xFF00917A), Color(0xFF00A888), {'maintenance', 'tyres', 'washing'}),
  road(Color(0xFF6A4CE2), Color(0xFF9887EF), {'tolls', 'parking'}),
  other(Color(0xFFD4558F), Color(0xFFE24D8B), {'fines', 'other'});

  const _Group(this.light, this.dark, this.categories);

  final Color light;
  final Color dark;
  final Set<String> categories;

  Color color(BuildContext context) => Theme.of(context).brightness == Brightness.dark ? dark : light;

  String label(AppLocalizations l, bool electric) => switch (this) {
        fuel => electric ? l.charges : l.refuels,
        cover => l.expGroupCover,
        upkeep => l.expGroupUpkeep,
        road => l.expGroupRoad,
        other => l.expGroupOther,
      };
}

double? _parse(TextEditingController controller) => double.tryParse(controller.text.trim().replaceAll(',', '.'));

/// Amount of an expense as the backend accepts it, null when it's not one
double? parseAmount(TextEditingController controller) {
  final value = _parse(controller);
  return value != null && value >= 0.01 && value <= 100000 ? value : null;
}

/// What a vehicle really cost in a year: refuels and other expenses, what they went into, per km
/// driven, month by month. Apart from the costs of the trips, which are an estimate.
class ExpensesScreen extends ConsumerStatefulWidget {
  const ExpensesScreen({super.key, required this.deviceId});

  final int deviceId;

  @override
  ConsumerState<ExpensesScreen> createState() => _ExpensesScreenState();
}

class _ExpensesScreenState extends ConsumerState<ExpensesScreen> {
  int? _year;

  /// The answers of the changes tell the year where the expense went
  Future<void> _edit(Map<String, dynamic> state, [Map<String, dynamic>? expense]) async {
    final l = context.l10n;
    final result = await showDialog<Object>(
      context: context,
      builder: (_) => _ExpenseDialog(deviceId: widget.deviceId, expense: expense, odometerKm: state['odometerKm'] as int?),
    );
    if (result == null || !mounted) return;
    final api = ref.read(apiProvider);
    try {
      final answer = (result == _delete
          ? await api.delete('/api/expenses/${expense!['id']}')
          : expense == null
              ? await api.post('/api/devices/${widget.deviceId}/expenses', result)
              : await api.patch('/api/expenses/${expense['id']}', result)) as Map<String, dynamic>;
      if (!mounted) return;
      setState(() => _year = answer['year'] as int);
      ref.invalidate(expensesProvider);
      showMessage(context, result == _delete ? l.expenseDeleted : l.expenseSaved);
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    }
  }

  Future<void> _download(int year) async {
    try {
      await downloadFile(ref, '/api/devices/${widget.deviceId}/expenses/export', 'text/csv', {'year': '$year'});
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final data = ref.watch(expensesProvider((widget.deviceId, _year)));
    final state = data.value;
    return Scaffold(
      appBar: AppBar(title: Text(l.expenses), actions: [
        if (state != null)
          IconButton(
            key: const Key('expensesCsv'),
            tooltip: l.expensesDownload,
            icon: const Icon(Icons.download),
            onPressed: () => _download(state['year'] as int),
          ),
      ]),
      floatingActionButton: state == null
          ? null
          : FloatingActionButton.extended(
              key: const Key('addExpense'),
              onPressed: () => _edit(state),
              icon: const Icon(Icons.add),
              label: Text(l.addExpense),
            ),
      body: data.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (error, _) => Center(child: Text(errorText(l, error))),
        data: (state) => RefreshIndicator(
          onRefresh: () => ref.refresh(expensesProvider((widget.deviceId, _year)).future),
          child: ListView(padding: readable(context, const EdgeInsets.fromLTRB(16, 8, 16, 96)), children: [
            _YearBar(state: state, onYear: (year) => setState(() => _year = year)),
            _Total(state: state),
            ..._months(context, state),
          ]),
        ),
      ),
    );
  }

  List<Widget> _months(BuildContext context, Map<String, dynamic> state) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final electric = state['energyUnit'] == 'kWh';
    final expenses = (state['expenses'] as List).cast<Map<String, dynamic>>();
    return [
      for (final month in (state['months'] as List).cast<Map<String, dynamic>>()) ...[
        Padding(
          padding: const EdgeInsets.only(top: 24, bottom: 4),
          child: Row(children: [
            Expanded(child: Text(monthName(month['month'] as String), style: theme.textTheme.titleMedium)),
            if (month['total'] != null) Text(formatEuro(month['total'] as num), style: theme.textTheme.titleMedium),
          ]),
        ),
        const Divider(height: 1),
        // The refuels of the month on one line: they have their own page
        if ((month['refuels'] as Map<String, dynamic>)['count'] as int > 0)
          _Row(
            key: Key('refuels_${month['month']}'),
            icon: electric ? Icons.ev_station : Icons.local_gas_station,
            title: electric ? l.charges : l.refuels,
            subtitle: l.expenseRefuelCount((month['refuels'] as Map<String, dynamic>)['count'] as int),
            amount: (month['refuels'] as Map<String, dynamic>)['cost'] as num?,
            onTap: () => context.push('/devices/${widget.deviceId}/refuels'),
          ),
        for (final expense in expenses.where((item) => (item['day'] as String).startsWith(month['month'] as String)))
          _Row(
            key: Key('expense_${expense['id']}'),
            icon: _icon(expense['category'] as String),
            title: expenseCategoryLabel(l, expense['category'] as String),
            subtitle: [
              formatDay(DateTime.parse(expense['day'] as String)),
              if (expense['odometerKm'] != null) '${formatInt(expense['odometerKm'] as int)} km',
              if ((expense['note'] as String).isNotEmpty) expense['note'] as String,
            ].join(', '),
            amount: expense['amount'] as num,
            onTap: () => _edit(state, expense),
          ),
      ],
    ];
  }
}

class _Row extends StatelessWidget {
  const _Row({super.key, required this.icon, required this.title, required this.subtitle, required this.amount, required this.onTap});

  final IconData icon;
  final String title;
  final String subtitle;
  final num? amount;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => ListTile(
        contentPadding: EdgeInsets.zero,
        leading: Icon(icon),
        title: Text(title),
        subtitle: Text(subtitle),
        trailing: Text(amount == null ? '-' : formatEuro(amount!), style: Theme.of(context).textTheme.bodyLarge),
        onTap: onTap,
      );
}

/// Year shown, with the arrows between the first amount entered and today
class _YearBar extends StatelessWidget {
  const _YearBar({required this.state, required this.onYear});

  final Map<String, dynamic> state;
  final ValueChanged<int> onYear;

  @override
  Widget build(BuildContext context) {
    final year = state['year'] as int;
    return Row(children: [
      Expanded(child: Text(context.l10n.spentInYear('$year'), style: Theme.of(context).textTheme.titleMedium)),
      IconButton(
        key: const Key('expensesPrevious'),
        tooltip: context.l10n.previousYear,
        icon: const Icon(Icons.chevron_left),
        onPressed: year > (state['firstYear'] as int) ? () => onYear(year - 1) : null,
      ),
      IconButton(
        key: const Key('expensesNext'),
        tooltip: context.l10n.nextYear,
        icon: const Icon(Icons.chevron_right),
        onPressed: year < (state['lastYear'] as int) ? () => onYear(year + 1) : null,
      ),
    ]);
  }
}

/// Total of the year, per km, and the bar of what it went into with its amounts
class _Total extends StatelessWidget {
  const _Total({required this.state});

  final Map<String, dynamic> state;

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final total = state['total'] as num?;
    if (total == null) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 24),
        child: Text(l.expensesEmpty, key: const Key('expensesEmpty'), style: theme.textTheme.bodyLarge),
      );
    }
    final byCategory = {
      for (final item in (state['categories'] as List).cast<Map<String, dynamic>>()) item['category'] as String: item['amount'] as num,
    };
    final amounts = {
      for (final group in _Group.values)
        group: group == _Group.fuel ? state['fuel'] as num? ?? 0 : group.categories.fold<num>(0, (sum, key) => sum + (byCategory[key] ?? 0)),
    }..removeWhere((_, amount) => amount <= 0);
    final electric = state['energyUnit'] == 'kWh';
    String share(num amount) => NumberFormat.decimalPercentPattern(locale: Intl.getCurrentLocale(), decimalDigits: 0).format(amount / total);
    final perKm = state['perKm'] as num?;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(formatEuro(total), key: const Key('expensesTotal'), style: theme.textTheme.displaySmall?.copyWith(fontWeight: FontWeight.w600)),
      if (perKm != null)
        Text(l.expensesPerKm(formatEuro(perKm), formatInt((state['distanceKm'] as num).round())), style: theme.textTheme.bodyLarge),
      const SizedBox(height: 16),
      if (amounts.isNotEmpty) ...[
        // The rows below say the same with words: the bar is skipped by a screen reader
        ExcludeSemantics(
          child: ClipRRect(
            borderRadius: BorderRadius.circular(4),
            child: SizedBox(
              height: 16,
              child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                for (final (index, entry) in amounts.entries.indexed) ...[
                  if (index > 0) const SizedBox(width: 2),
                  Expanded(
                    // At least a visible sliver for the smallest part
                    flex: (entry.value / total * 1000).round().clamp(8, 1000),
                    child: Tooltip(
                      message: '${entry.key.label(l, electric)}: ${formatEuro(entry.value)}',
                      child: ColoredBox(color: entry.key.color(context)),
                    ),
                  ),
                ],
              ]),
            ),
          ),
        ),
        const SizedBox(height: 8),
        for (final entry in amounts.entries)
          Padding(
            key: Key('group_${entry.key.name}'),
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: Row(children: [
              Container(
                width: 12,
                height: 12,
                decoration: BoxDecoration(color: entry.key.color(context), borderRadius: BorderRadius.circular(2)),
              ),
              const SizedBox(width: 8),
              Expanded(child: Text(entry.key.label(l, electric))),
              Text(share(entry.value), style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
              SizedBox(width: 104, child: Text(formatEuro(entry.value), textAlign: TextAlign.end)),
            ]),
          ),
      ],
      const SizedBox(height: 8),
      Text(l.expensesHint, style: theme.textTheme.bodySmall),
    ]);
  }
}

/// Result of the dialog that deletes the expense
const _delete = 'delete';

/// New or changed expense: amount, category, day; odometer and note if wanted
class _ExpenseDialog extends StatefulWidget {
  const _ExpenseDialog({required this.deviceId, this.expense, this.odometerKm});

  final int deviceId;
  final Map<String, dynamic>? expense;
  final int? odometerKm;

  @override
  State<_ExpenseDialog> createState() => _ExpenseDialogState();
}

class _ExpenseDialogState extends State<_ExpenseDialog> {
  late final _amount = TextEditingController(
      text: widget.expense == null ? '' : NumberFormat('0.##', Intl.getCurrentLocale()).format(widget.expense!['amount'] as num));
  late final _odometer = TextEditingController(
      text: '${widget.expense == null ? widget.odometerKm ?? '' : widget.expense!['odometerKm'] ?? ''}');
  late final _note = TextEditingController(text: widget.expense?['note'] as String?);
  late String? _category = widget.expense?['category'] as String?;
  late DateTime _date = widget.expense == null ? DateTime.now() : DateTime.parse(widget.expense!['day'] as String);
  String? _amountError;
  String? _categoryError;
  String? _odometerError;

  @override
  void dispose() {
    for (final controller in [_amount, _odometer, _note]) {
      controller.dispose();
    }
    super.dispose();
  }

  void _submit() {
    final l = context.l10n;
    final amount = parseAmount(_amount);
    final odometer = parseWhole(_odometer.text);
    setState(() {
      _amountError = amount == null ? l.expenseAmountInvalid : null;
      _categoryError = _category == null ? l.expenseCategoryMissing : null;
      _odometerError = _odometer.text.trim().isNotEmpty && odometer == null ? l.invalidNumber : null;
    });
    if (_amountError != null || _categoryError != null || _odometerError != null) return;
    Navigator.pop(context, {
      'category': _category,
      'day': DateFormat('yyyy-MM-dd', 'en').format(_date),
      'amount': amount,
      'odometerKm': odometer,
      'note': _note.text.trim(),
    });
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(widget.expense == null ? l.addExpense : l.editExpense),
      content: SingleChildScrollView(
        // The floating label of the first field stays inside the scroll area
        padding: const EdgeInsets.only(top: 8),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
          TextField(
            key: const Key('expenseAmount'),
            controller: _amount,
            autofocus: widget.expense == null,
            keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration: InputDecoration(labelText: l.refuelCost, suffixText: '€', errorText: _amountError),
          ),
          DropdownButtonFormField<String>(
            key: const Key('expenseCategory'),
            initialValue: _category,
            isExpanded: true,
            decoration: InputDecoration(labelText: l.expenseCategory, errorText: _categoryError),
            items: [
              for (final category in expenseCategories)
                DropdownMenuItem(
                  value: category,
                  child: Row(spacing: 12, children: [
                    Icon(_icon(category), size: 20),
                    Expanded(child: Text(expenseCategoryLabel(l, category), overflow: TextOverflow.ellipsis)),
                  ]),
                ),
            ],
            onChanged: (value) => setState(() => _category = value),
          ),
          OutlinedButton.icon(
            key: const Key('expenseDate'),
            icon: const Icon(Icons.event),
            label: Text(DateFormat.yMMMEd().format(_date)),
            onPressed: () async {
              final picked = await showDatePicker(context: context, initialDate: _date, firstDate: DateTime(2000), lastDate: DateTime.now());
              if (picked != null) setState(() => _date = picked);
            },
          ),
          TextField(
            key: const Key('expenseOdometer'),
            controller: _odometer,
            keyboardType: TextInputType.number,
            decoration: InputDecoration(labelText: l.expenseOdometer, suffixText: 'km', errorText: _odometerError),
          ),
          TextField(key: const Key('expenseNote'), controller: _note, maxLength: 200, decoration: InputDecoration(labelText: l.expenseNote)),
          if (widget.expense != null) ReceiptButton(deviceId: widget.deviceId, link: 'expenseId', id: widget.expense!['id'] as int),
        ]),
      ),
      actions: [
        if (widget.expense != null)
          TextButton(key: const Key('expenseDelete'), onPressed: () => Navigator.pop(context, _delete), child: Text(l.delete)),
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
        FilledButton(key: const Key('expenseSave'), onPressed: _submit, child: Text(l.save)),
      ],
    );
  }
}
