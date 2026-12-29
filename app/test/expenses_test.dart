import 'dart:convert';

import 'package:car_tracking/core/format.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

// Expenses of a vehicle: total of the year with the refuels, what it went into, months, dialog,
// amount of a deadline done, summary of the month

Map<String, dynamic> expenseJson(int id, String day, String category, num amount, {int? km, String note = ''}) =>
    {'id': id, 'day': day, 'category': category, 'amount': amount, 'odometerKm': km, 'note': note};

Map<String, dynamic> yearJson(int year, {bool empty = false, String energy = 'l'}) => {
      'year': year,
      'firstYear': 2025,
      'lastYear': 2026,
      'expenses': empty
          ? []
          : [
              expenseJson(1, '$year-03-10', 'tolls', 12.4, km: 21000, note: 'Milano'),
              expenseJson(2, '$year-01-20', 'insurance', 400),
              expenseJson(3, '$year-01-10', 'fines', 42),
            ],
      'total': empty ? null : 554.4,
      'fuel': empty ? null : 100,
      'categories': empty
          ? []
          : [
              {'category': 'tolls', 'amount': 12.4},
              {'category': 'fines', 'amount': 42},
              {'category': 'insurance', 'amount': 400},
            ],
      'distanceKm': 5000,
      'perKm': empty ? null : 0.111,
      'months': empty
          ? []
          : [
              {'month': '$year-03', 'total': 112.4, 'refuels': {'count': 2, 'cost': 100}},
              {'month': '$year-02', 'total': null, 'refuels': {'count': 1, 'cost': null}},
              {'month': '$year-01', 'total': 442, 'refuels': {'count': 0, 'cost': null}},
            ],
      'energyUnit': energy,
      'odometerKm': 21480,
    };

FakeBackend expensesBackend() => fullBackend()
  ..on('GET', '/api/devices/1/expenses', (request) => yearJson(int.parse(request.url.queryParameters['year'] ?? '2026')))
  ..on('POST', '/api/devices/1/expenses', (request) => yearJson(int.parse((jsonDecode(request.body)['day'] as String).substring(0, 4))))
  ..on('PATCH', '/api/expenses/1', (_) => yearJson(2026))
  ..on('DELETE', '/api/expenses/3', (_) => yearJson(2026));

void main() {
  testWidgets('expenses: total, groups, months, years, file', (tester) async {
    final backend = expensesBackend()..on('GET', '/api/devices/1/expenses/export', (_) => 'Data;Categoria');
    final app = TestApp(backend);
    await app.start(tester);
    app.go(tester, '/devices/1?tab=2');
    await settle(tester);
    await tapAndSettle(tester, find.byKey(const Key('openExpenses')));

    expect(find.text(it.spentInYear('2026')), findsOneWidget);
    expect(tester.widget<Text>(find.byKey(const Key('expensesTotal'))).data, formatEuro(554.4));
    expect(find.text(it.expensesPerKm(formatEuro(0.111), formatInt(5000))), findsOneWidget);
    // Only the groups with an amount, each with its own
    expect(find.byKey(const Key('group_upkeep')), findsNothing);
    for (final (group, amount) in [('fuel', 100), ('cover', 400), ('road', 12.4), ('other', 42)]) {
      expect(find.descendant(of: find.byKey(Key('group_$group')), matching: find.text(formatEuro(amount))), findsOneWidget);
    }
    expect(find.textContaining('Milano'), findsOneWidget);
    expect(find.text('marzo 2026'), findsOneWidget);

    await tapAndSettle(tester, find.byKey(const Key('expensesCsv')));
    expect(backend.calls('/api/devices/1/expenses/export').single.url.queryParameters, {'year': '2026'});
    expect(tester.widget<IconButton>(find.byKey(const Key('expensesNext'))).onPressed, isNull);
    await tapAndSettle(tester, find.byKey(const Key('expensesPrevious')));
    expect(find.text(it.spentInYear('2025')), findsOneWidget);
    expect(tester.widget<IconButton>(find.byKey(const Key('expensesPrevious'))).onPressed, isNull);
    await tapAndSettle(tester, find.byKey(const Key('expensesNext')));
    expect(find.text(it.spentInYear('2026')), findsOneWidget);

    backend.on('GET', '/api/devices/1/expenses/export', (_) => Reply.error(404, 'not_found'));
    await tapAndSettle(tester, find.byKey(const Key('expensesCsv')));
    expect(find.byType(SnackBar), findsOneWidget);
    await clearSnackbars(tester);

    // The refuels of a month open their page
    backend.on('GET', '/api/devices/1/refuels', (_) => Reply.error(404, 'not_found'));
    await tester.ensureVisible(find.byKey(const Key('refuels_2026-03')));
    await tester.pumpAndSettle();
    await tapAndSettle(tester, find.byKey(const Key('refuels_2026-03')));
    expect(backend.calls('/api/devices/1/refuels'), hasLength(1));
  });

  testWidgets('expenses: added, changed, deleted, errors', (tester) async {
    final backend = expensesBackend();
    final app = TestApp(backend);
    await app.start(tester);
    app.go(tester, '/devices/1/expenses');
    await settle(tester);

    await tapAndSettle(tester, find.byKey(const Key('addExpense')));
    await tester.enterText(find.byKey(const Key('expenseOdometer')), 'tanti');
    await tapAndSettle(tester, find.byKey(const Key('expenseSave')));
    expect(find.text(it.expenseAmountInvalid), findsOneWidget);
    expect(find.text(it.expenseCategoryMissing), findsOneWidget);
    expect(find.text(it.invalidNumber), findsOneWidget);
    await tester.enterText(find.byKey(const Key('expenseAmount')), '35,50');
    await tester.enterText(find.byKey(const Key('expenseOdometer')), '');
    await tester.enterText(find.byKey(const Key('expenseNote')), ' Lavaggio a mano ');
    await tapAndSettle(tester, find.byKey(const Key('expenseCategory')));
    await tapAndSettle(tester, find.text(it.expWashing).last);
    await tapAndSettle(tester, find.byKey(const Key('expenseDate')));
    await tapAndSettle(tester, find.text('OK'));
    await tapAndSettle(tester, find.byKey(const Key('expenseSave')));
    final now = DateTime.now();
    expect(backend.lastBody('/api/devices/1/expenses', 'POST'), {
      'category': 'washing',
      'day': '${now.year}-${now.month.toString().padLeft(2, '0')}-${now.day.toString().padLeft(2, '0')}',
      'amount': 35.5,
      'odometerKm': null,
      'note': 'Lavaggio a mano',
    });
    expect(find.text(it.expenseSaved), findsOneWidget);
    await clearSnackbars(tester);

    Future<void> open(int id) async {
      await reveal(tester, find.byKey(Key('expense_$id')));
      await tester.ensureVisible(find.byKey(Key('expense_$id')));
      await tester.pumpAndSettle();
      await tapAndSettle(tester, find.byKey(Key('expense_$id')));
    }

    await open(1);
    expect(find.text(it.editExpense), findsOneWidget);
    expect(find.text('12,4'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('expenseAmount')), '13');
    await tapAndSettle(tester, find.byKey(const Key('expenseSave')));
    expect(backend.lastBody('/api/expenses/1', 'PATCH')['amount'], 13);
    await clearSnackbars(tester);

    await open(3);
    await tapAndSettle(tester, find.byKey(const Key('expenseDelete')));
    expect(backend.calls('/api/expenses/3', 'DELETE'), hasLength(1));
    expect(find.text(it.expenseDeleted), findsOneWidget);
    await clearSnackbars(tester);

    backend.on('PATCH', '/api/expenses/1', (_) => Reply.error(400, 'expense_future'));
    await open(1);
    await tapAndSettle(tester, find.byKey(const Key('expenseSave')));
    expect(find.text(it.errExpenseFuture), findsOneWidget);
    await clearSnackbars(tester);
    await open(1);
    await tapAndSettle(tester, find.text(it.cancel));
    expect(backend.calls('/api/expenses/1', 'PATCH'), hasLength(2));
  });

  testWidgets('expenses: first year empty, electric vehicle, every category named', (tester) async {
    final backend = expensesBackend()..on('GET', '/api/devices/1/expenses', (_) => yearJson(2026, empty: true));
    final app = TestApp(backend);
    await app.start(tester);
    app.go(tester, '/devices/1/expenses');
    await settle(tester);
    expect(find.byKey(const Key('expensesEmpty')), findsOneWidget);
    expect(find.byKey(const Key('expensesTotal')), findsNothing);

    backend.on('GET', '/api/devices/1/expenses', (_) => {
          ...yearJson(2026, energy: 'kWh'),
          'expenses': [
            for (final (index, category) in ['parking', 'tax', 'maintenance', 'tyres', 'washing', 'other'].indexed)
              expenseJson(index + 10, '2026-03-0${index + 1}', category, 5),
          ],
          'categories': [
            {'category': 'tyres', 'amount': 5},
          ],
        });
    await tester.drag(find.byType(ListView).last, const Offset(0, 400));
    await settle(tester);
    expect(find.text(it.expGroupUpkeep), findsOneWidget);
    expect(find.text(it.charges), findsWidgets);
    for (final id in [10, 11, 12, 13, 14, 15]) {
      await reveal(tester, find.byKey(Key('expense_$id')));
    }

    backend.on('GET', '/api/devices/1/expenses', (_) => Reply.error(404, 'not_found'));
    app.go(tester, '/devices/1');
    await settle(tester);
    app.go(tester, '/devices/1/expenses');
    await settle(tester);
    expect(find.byKey(const Key('addExpense')), findsNothing);
  });

  testWidgets('a deadline done with its amount', (tester) async {
    final backend = fullBackend()
      ..on('GET', '/api/devices/1/maintenance', (_) => {
            'odometerKm': null,
            'kmPerDay': null,
            'items': [
              {
                'id': 1, 'kind': 'insurance', 'title': '', 'dueDate': '2026-12-01', 'dueKm': null, 'everyMonths': 12, 'everyKm': null,
                'remindDays': 30, 'remindKm': 1000, 'note': '', 'state': 'due', 'remainingDays': -3, 'remainingKm': null, 'expectedDate': null,
              },
            ],
            'log': [
              {'id': 1, 'kind': 'tax', 'title': '', 'doneOn': '2026-10-01', 'km': 48000, 'note': '', 'cost': 210.5},
            ],
          })
      ..on('POST', '/api/maintenance/1/done', (_) => {'next': null});
    final app = TestApp(backend);
    await app.start(tester);
    app.go(tester, '/devices/1/maintenance');
    await settle(tester);
    expect(find.textContaining(formatEuro(210.5)), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('deadlineMenu1')));
    await tapAndSettle(tester, find.text(it.deadlineDone));
    await tester.enterText(find.byKey(const Key('doneCost')), 'x');
    await tapAndSettle(tester, find.byKey(const Key('numberSave')));
    expect(find.text(it.invalidNumber), findsOneWidget);
    expect(find.text(it.expenseAmountInvalid), findsOneWidget);
    await tester.enterText(find.byKey(const Key('numberField')), '50.100');
    await tester.enterText(find.byKey(const Key('doneCost')), '380,50');
    await tapAndSettle(tester, find.byKey(const Key('numberSave')));
    expect(backend.lastBody('/api/maintenance/1/done'), {'km': 50100, 'cost': 380.5});
  });
}
