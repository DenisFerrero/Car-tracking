import 'dart:convert';

import 'package:car_tracking/core/document_picker.dart';
import 'package:car_tracking/core/format.dart';
import 'package:car_tracking/widgets/licence_plate.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

import 'expenses_test.dart' show expensesBackend;
import 'support.dart';

// Documents of a vehicle: list, preview beside it or on its page, upload from the sources, changes,
// receipts of expenses, refuels and deadlines, server without documents

/// A white pixel
final png = base64Decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==');

String inDays(int days) => DateTime.now().add(Duration(days: days)).toIso8601String().substring(0, 10);

Map<String, dynamic> documentJson(int id, String kind,
        {String title = '', String? expires, bool remind = false, String mime = 'image/png', String note = '', Map<String, int> link = const {}}) =>
    {
      'id': id, 'kind': kind, 'title': title, 'note': note, 'expiresOn': expires, 'mime': mime, 'bytes': 2048, 'remind': remind,
      'expenseId': null, 'refuelId': null, 'maintenanceLogId': null, 'createdAt': '2026-11-02T10:00:00Z', ...link,
    };

/// Documents of the tracker 1 on top of another fake backend
FakeBackend withDocuments(FakeBackend backend, List<Map<String, dynamic>> documents, {String plate = 'AB123CD', int maxFileBytes = 1000}) {
  Map<String, dynamic> state() =>
      {'documents': [...documents], 'plate': plate, 'usedBytes': 4096, 'maxBytes': 200 * 1024 * 1024, 'maxFileBytes': maxFileBytes};
  backend
    ..on('GET', '/api/config', (_) => {'appName': 'Tracker', 'simBudgetMb': 200, 'documents': true})
    ..on('GET', '/api/devices/1/documents', (_) => state())
    ..on('POST', '/api/devices/1/documents', (request) {
      final details = jsonDecode(Uri.decodeComponent(request.headers['x-document']!)) as Map<String, dynamic>;
      documents.insert(0, {...documentJson(50 + documents.length, 'other'), ...details});
      return state();
    });
  for (final document in [...documents]) {
    final id = document['id'];
    backend
      ..on('GET', '/api/documents/$id/file', (_) => RawReply(png, {'content-disposition': 'attachment; filename="File%20$id.png"'}))
      ..on('PATCH', '/api/documents/$id', (request) {
        final index = documents.indexWhere((item) => item['id'] == id);
        documents[index] = {...documents[index], ...jsonDecode(request.body) as Map<String, dynamic>};
        return state();
      })
      ..on('DELETE', '/api/documents/$id', (_) {
        documents.removeWhere((item) => item['id'] == id);
        return state();
      });
  }
  return backend;
}

Map<String, dynamic> detailsOf(http.Request request) => jsonDecode(Uri.decodeComponent(request.headers['x-document']!)) as Map<String, dynamic>;

void main() {
  testWidgets('documents on a phone: list with expiries, preview, saved, changed, deleted', (tester) async {
    final backend = withDocuments(fullBackend(), [
      documentJson(1, 'registration'),
      documentJson(2, 'insurance', title: 'Polizza', expires: inDays(12), remind: true, note: 'Numero 42'),
      documentJson(3, 'inspection', expires: inDays(-5)),
      documentJson(4, 'tax', expires: inDays(300)),
      documentJson(5, 'receipt', title: 'Gomme', mime: 'application/pdf'),
      documentJson(6, 'other'),
    ]);
    final app = TestApp(backend);
    await app.start(tester);
    app.go(tester, '/devices/1?tab=2');
    await settle(tester);
    await tapAndSettle(tester, find.byKey(const Key('openDocuments')));

    expect(find.byType(LicencePlate), findsOneWidget);
    expect(find.text(it.docPapers), findsOneWidget);
    expect(find.text(it.docReceipts), findsOneWidget);
    expect(find.textContaining(it.inDays(12)), findsOneWidget);
    expect(find.byIcon(Icons.schedule), findsOneWidget);
    expect(find.byIcon(Icons.error_outline), findsOneWidget);
    expect(find.text(it.documentsHint(formatBytes(4096), formatBytes(200 * 1024 * 1024))), findsOneWidget);

    await tapAndSettle(tester, find.byKey(const Key('document_2')));
    expect(find.byKey(const Key('documentImage')), findsOneWidget);
    expect(find.text('Numero 42'), findsOneWidget);
    expect(find.text(it.docReminded), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('saveDocument')));
    expect([app.saved.single.name, app.saved.single.mimeType, app.saved.single.bytes], ['File 2.png', 'image/png', png]);

    // The expiry removed: no deadline either
    await tapAndSettle(tester, find.byKey(const Key('editDocument')));
    expect(find.text('Polizza'), findsWidgets);
    await tapAndSettle(tester, find.byKey(const Key('documentRemind')));
    await tapAndSettle(tester, find.byKey(const Key('documentNoExpiry')));
    expect(find.byKey(const Key('documentRemind')), findsNothing);
    await tester.enterText(find.byKey(const Key('documentTitle')), 'Polizza 2027');
    await tapAndSettle(tester, find.byKey(const Key('documentSave')));
    expect(backend.lastBody('/api/documents/2', 'PATCH'),
        {'kind': 'insurance', 'title': 'Polizza 2027', 'note': 'Numero 42', 'expiresOn': null, 'remind': false});
    expect(find.text('Polizza 2027'), findsWidgets);

    backend.on('PATCH', '/api/documents/2', (_) => Reply.error(400, 'too_many_deadlines'));
    await tapAndSettle(tester, find.byKey(const Key('editDocument')));
    await tapAndSettle(tester, find.byKey(const Key('documentSave')));
    expect(find.byType(SnackBar), findsOneWidget);
    await clearSnackbars(tester);
    await tapAndSettle(tester, find.byKey(const Key('editDocument')));
    await tapAndSettle(tester, find.text(it.cancel));

    // Deleted after a confirmation: back to the list
    await tapAndSettle(tester, find.byKey(const Key('deleteDocument')));
    await tapAndSettle(tester, find.text(it.cancel));
    expect(backend.calls('/api/documents/2', 'DELETE'), isEmpty);
    await tapAndSettle(tester, find.byKey(const Key('deleteDocument')));
    await tapAndSettle(tester, find.byKey(const Key('confirmDelete')));
    expect(find.byKey(const Key('document_1')), findsOneWidget);
    expect(find.byKey(const Key('document_2')), findsNothing);
    await clearSnackbars(tester);

    // A PDF opens in its app; a file lost on the server is told
    await tapAndSettle(tester, find.byKey(const Key('document_5')));
    await tapAndSettle(tester, find.byKey(const Key('openPdf')));
    expect(app.saved.last.mimeType, 'application/pdf');
    await tapAndSettle(tester, find.byType(BackButton));
    await settle(tester);
    backend
      ..on('GET', '/api/documents/6/file', (_) => Reply.error(410, 'document_lost'))
      ..on('DELETE', '/api/documents/6', (_) => Reply.error(404, 'not_found'));
    await tapAndSettle(tester, find.byKey(const Key('document_6')));
    expect(find.text(it.errDocumentLost), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('deleteDocument')));
    await tapAndSettle(tester, find.byKey(const Key('confirmDelete')));
    expect(find.byType(SnackBar), findsOneWidget);
  });

  testWidgets('documents: added from a file or a photo, refused, cancelled', (tester) async {
    final backend = withDocuments(fullBackend(), [], plate: '');
    final app = TestApp(backend);
    await app.start(tester);
    app.go(tester, '/devices/1/documents');
    await settle(tester);
    expect(find.byKey(const Key('documentsEmpty')), findsOneWidget);
    expect(find.byKey(const Key('addPlate')), findsOneWidget);

    Future<void> choose(String source) async {
      await tapAndSettle(tester, find.byKey(const Key('addDocument')));
      await tapAndSettle(tester, find.byKey(Key(source)));
    }

    // Nothing chosen, then a file over the limit
    await choose('sourcePhoto');
    app.picked = Uint8List(1001);
    await choose('sourceFile');
    expect(find.text(it.docTooBig(formatBytes(1000))), findsOneWidget);
    await clearSnackbars(tester);

    app.picked = png;
    await choose('sourceFile');
    await tapAndSettle(tester, find.byKey(const Key('documentKind')));
    await tapAndSettle(tester, find.text(it.mkInsurance).last);
    await tapAndSettle(tester, find.byKey(const Key('documentExpiry')));
    await tapAndSettle(tester, find.text('OK'));
    await tester.enterText(find.byKey(const Key('documentTitle')), ' Polizza è 50% ');
    await tapAndSettle(tester, find.byKey(const Key('documentSave')));
    final sent = backend.calls('/api/devices/1/documents', 'POST').single;
    expect([sent.bodyBytes, sent.headers['content-type']], [png, 'application/octet-stream']);
    expect(detailsOf(sent), {'kind': 'insurance', 'title': 'Polizza è 50%', 'note': '', 'expiresOn': inDays(0), 'remind': true});
    expect(find.text(it.docSaved), findsOneWidget);
    expect(find.text('Polizza è 50%'), findsOneWidget);
    await clearSnackbars(tester);

    backend.on('POST', '/api/devices/1/documents', (_) => Reply.error(400, 'document_type'));
    await choose('sourceFile');
    await tapAndSettle(tester, find.byKey(const Key('documentSave')));
    expect(find.text(it.errDocumentType), findsOneWidget);
    await clearSnackbars(tester);
    await choose('sourceFile');
    await tapAndSettle(tester, find.text(it.cancel));
    expect(backend.calls('/api/devices/1/documents', 'POST'), hasLength(2));
    expect(app.sources, [DocumentSource.photo, for (var i = 0; i < 4; i++) DocumentSource.file]);

    // The plate from here
    backend.on('PATCH', '/api/devices/1', (_) => {'ok': true});
    await tapAndSettle(tester, find.byKey(const Key('addPlate')));
    await tester.enterText(find.byKey(const Key('plateField')), 'ab123cd');
    await tapAndSettle(tester, find.byKey(const Key('plateSave')));
    expect(backend.lastBody('/api/devices/1', 'PATCH')['plate'], 'AB123CD');
    backend.on('GET', '/api/devices/1', (_) => Reply.error(404, 'not_found'));
  });

  testWidgets('documents: camera on a phone, not on a computer; a camera refused', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    try {
      final app = TestApp(withDocuments(fullBackend(), []));
      await app.start(tester);
      app.go(tester, '/devices/1/documents');
      await settle(tester);
      await tapAndSettle(tester, find.byKey(const Key('addDocument')));
      await tapAndSettle(tester, find.byKey(const Key('sourceCamera')));
      expect(app.sources, [DocumentSource.camera]);
      app.pickFails = true;
      await tapAndSettle(tester, find.byKey(const Key('addDocument')));
      await tapAndSettle(tester, find.byKey(const Key('sourceCamera')));
      expect(find.text(it.docNoCamera), findsOneWidget);
      await clearSnackbars(tester);
      await tapAndSettle(tester, find.byKey(const Key('addDocument')));
      await tapAndSettle(tester, find.byKey(const Key('sourceFile')));
      expect(find.text(it.docNotRead), findsOneWidget);
      debugDefaultTargetPlatformOverride = TargetPlatform.linux;
      await clearSnackbars(tester);
      await tapAndSettle(tester, find.byKey(const Key('addDocument')));
      expect(find.byKey(const Key('sourceCamera')), findsNothing);
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });

  testWidgets('documents on a wide screen: the chosen one beside the list', (tester) async {
    final backend = withDocuments(fullBackend(), [documentJson(1, 'registration'), documentJson(2, 'other', title: 'Manuale', mime: 'application/pdf')]);
    final app = TestApp(backend);
    await app.start(tester, size: const Size(1280, 800));
    app.go(tester, '/devices/1/documents');
    await settle(tester);
    expect(find.byKey(const Key('documentImage')), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('document_2')));
    expect(find.byKey(const Key('openPdf')), findsOneWidget);
    expect(find.byKey(const Key('document_1')), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('deleteDocument')));
    await tapAndSettle(tester, find.byKey(const Key('confirmDelete')));
    expect(find.byKey(const Key('documentImage')), findsOneWidget);
  });

  testWidgets('receipts: attached to an expense and opened, on a deadline done, hidden without documents', (tester) async {
    final documents = [documentJson(9, 'receipt', title: 'Tagliando', link: {'maintenanceLogId': 7})];
    final backend = withDocuments(expensesBackend(), documents)
      ..on('GET', '/api/devices/1/maintenance', (_) => {
            'odometerKm': 1000, 'kmPerDay': null, 'items': [],
            'log': [
              {'id': 7, 'kind': 'service', 'title': '', 'doneOn': '2026-10-01', 'km': 900, 'note': '', 'cost': null},
              {'id': 8, 'kind': 'tax', 'title': '', 'doneOn': '2026-09-01', 'km': 800, 'note': '', 'cost': null},
            ],
          });
    final app = TestApp(backend)..picked = png;
    await app.start(tester);
    app.go(tester, '/devices/1/expenses');
    await settle(tester);
    await tapAndSettle(tester, find.byKey(const Key('expense_1')));
    expect(find.text(it.addReceipt), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('receipt')));
    await tapAndSettle(tester, find.byKey(const Key('sourceFile')));
    expect(detailsOf(backend.calls('/api/devices/1/documents', 'POST').single), {'kind': 'receipt', 'expenseId': 1});
    expect(find.text(it.openReceipt), findsOneWidget);
    await clearSnackbars(tester);
    await tapAndSettle(tester, find.text(it.cancel));

    app.go(tester, '/devices/1/maintenance');
    await settle(tester);
    expect(find.byTooltip(it.addReceipt), findsOneWidget);
    await tapAndSettle(tester, find.byKey(const Key('receipt_7')));
    expect(find.byKey(const Key('documentImage')), findsOneWidget);
    expect(find.text('Tagliando'), findsWidgets);
  });

  testWidgets('a server without documents shows none', (tester) async {
    final app = TestApp(expensesBackend());
    await app.start(tester);
    app.go(tester, '/devices/1?tab=2');
    await settle(tester);
    expect(find.byKey(const Key('openExpenses')), findsOneWidget);
    expect(find.byKey(const Key('openDocuments')), findsNothing);
    app.go(tester, '/devices/1/expenses');
    await settle(tester);
    await tapAndSettle(tester, find.byKey(const Key('expense_1')));
    expect(find.byKey(const Key('receipt')), findsNothing);
  });
}
