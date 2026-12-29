import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../core/api.dart';
import '../../core/document_picker.dart';
import '../../core/format.dart';
import '../../core/providers.dart';
import '../../l10n/app_localizations.dart';
import '../../theme.dart';
import '../../widgets/licence_plate.dart';
import 'maintenance_screen.dart' show confirmDelete;
import 'theft_screen.dart' show editPlate;

/// Chooses a document on this device (tests: a fake one)
final documentPickerProvider = Provider<Future<Uint8List?> Function(DocumentSource source)>((ref) => pickDocument);

/// Documents of a vehicle, the plate and the space left
final documentsProvider = FutureProvider.autoDispose.family<Map<String, dynamic>, int>(
  (ref, id) async => await ref.watch(apiProvider).get('/api/devices/$id/documents') as Map<String, dynamic>,
);

/// Content of a document, only while it's shown: never saved on the device
final _contentProvider = FutureProvider.autoDispose.family<({Uint8List bytes, String name}), int>(
  (ref, id) => ref.watch(apiProvider).download('/api/documents/$id/file'),
);

const _kinds = ['registration', 'insurance', 'tax', 'inspection', 'receipt', 'other'];

String _kindLabel(AppLocalizations l, String kind) => switch (kind) {
      'registration' => l.docRegistration,
      'insurance' => l.mkInsurance,
      'tax' => l.mkTax,
      'inspection' => l.mkInspection,
      'receipt' => l.docReceipt,
      _ => l.docOther,
    };

IconData _kindIcon(String kind) => switch (kind) {
      'registration' => Icons.badge_outlined,
      'insurance' => Icons.shield_outlined,
      'tax' => Icons.account_balance,
      'inspection' => Icons.fact_check_outlined,
      'receipt' => Icons.receipt_long,
      _ => Icons.description_outlined,
    };

String _name(AppLocalizations l, Map<String, dynamic> document) =>
    (document['title'] as String).isNotEmpty ? document['title'] as String : _kindLabel(l, document['kind'] as String);

/// Days to the expiry, negative once passed; null without one
int? _daysLeft(Map<String, dynamic> document) {
  final expires = document['expiresOn'] as String?;
  if (expires == null) return null;
  final now = DateTime.now();
  // In UTC: a day is always 24 hours
  return DateTime.parse('${expires}T00:00:00Z').difference(DateTime.utc(now.year, now.month, now.day)).inDays;
}

/// Asks where the document is, then takes it: its bytes, null when cancelled or refused
Future<Uint8List?> _choose(BuildContext context, WidgetRef ref, int maxBytes) async {
  final l = context.l10n;
  final source = await showModalBottomSheet<DocumentSource>(
    context: context,
    builder: (context) => SafeArea(
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        // A computer has no camera to take a page with
        if (defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS)
          ListTile(
            key: const Key('sourceCamera'),
            leading: const Icon(Icons.photo_camera),
            title: Text(l.docFromCamera),
            onTap: () => Navigator.pop(context, DocumentSource.camera),
          ),
        ListTile(
          key: const Key('sourcePhoto'),
          leading: const Icon(Icons.photo_library),
          title: Text(l.docFromPhotos),
          onTap: () => Navigator.pop(context, DocumentSource.photo),
        ),
        ListTile(
          key: const Key('sourceFile'),
          leading: const Icon(Icons.upload_file),
          title: Text(l.docFromFile),
          subtitle: Text(l.docFormats(formatBytes(maxBytes))),
          onTap: () => Navigator.pop(context, DocumentSource.file),
        ),
      ]),
    ),
  );
  if (source == null || !context.mounted) return null;
  final Uint8List? bytes;
  try {
    bytes = await ref.read(documentPickerProvider)(source);
  } catch (_) {
    // Camera refused, file gone meanwhile
    if (context.mounted) showMessage(context, source == DocumentSource.camera ? l.docNoCamera : l.docNotRead);
    return null;
  }
  if (bytes == null || !context.mounted) return null;
  if (bytes.length > maxBytes) {
    showMessage(context, l.docTooBig(formatBytes(maxBytes)));
    return null;
  }
  return bytes;
}

/// Sends a document, with a message about how it went
Future<void> _upload(BuildContext context, WidgetRef ref, int deviceId, Uint8List bytes, Map<String, dynamic> details) async {
  final l = context.l10n;
  final messenger = ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(
      duration: const Duration(minutes: 2),
      content: Row(spacing: 16, children: [
        const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2)),
        Expanded(child: Text(l.docUploading(formatBytes(bytes.length)))),
      ]),
    ));
  try {
    await ref.read(apiProvider).upload('/api/devices/$deviceId/documents', bytes, details);
    messenger.hideCurrentSnackBar();
    if (!context.mounted) return;
    ref.invalidate(documentsProvider(deviceId));
    showMessage(context, l.docSaved);
  } on ApiException catch (error) {
    messenger.hideCurrentSnackBar();
    if (context.mounted) showError(context, error);
  }
}

/// Documents of a vehicle under its plate: registration, policy, receipts. On a wide screen the
/// chosen one beside the list, on a phone on its own page
class DocumentsScreen extends ConsumerStatefulWidget {
  const DocumentsScreen({super.key, required this.deviceId});

  final int deviceId;

  @override
  ConsumerState<DocumentsScreen> createState() => _DocumentsScreenState();
}

class _DocumentsScreenState extends ConsumerState<DocumentsScreen> {
  int? _selected;

  Future<void> _add(Map<String, dynamic> state) async {
    final bytes = await _choose(context, ref, state['maxFileBytes'] as int);
    if (bytes == null || !mounted) return;
    final details = await showDialog<Map<String, dynamic>>(context: context, builder: (_) => const _DetailsDialog());
    if (details != null && mounted) await _upload(context, ref, widget.deviceId, bytes, details);
  }

  Future<void> _plate() async {
    try {
      final device = await ref.read(deviceProvider(widget.deviceId).future);
      if (mounted && await editPlate(context, ref, device)) ref.invalidate(documentsProvider(widget.deviceId));
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final data = ref.watch(documentsProvider(widget.deviceId));
    return LayoutBuilder(builder: (context, constraints) {
      final wide = constraints.maxWidth >= 840;
      return Scaffold(
        appBar: AppBar(title: Text(l.documents)),
        floatingActionButton: data.whenOrNull(
          data: (state) => FloatingActionButton.extended(
            key: const Key('addDocument'),
            onPressed: () => _add(state),
            icon: const Icon(Icons.add),
            label: Text(l.addDocument),
          ),
        ),
        floatingActionButtonLocation: wide ? FloatingActionButtonLocation.startFloat : null,
        body: data.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, _) => Center(child: Text(errorText(l, error))),
          data: (state) {
            final documents = (state['documents'] as List).cast<Map<String, dynamic>>();
            final list = _list(context, state, documents, wide);
            if (!wide) return list;
            final shown = documents.where((item) => item['id'] == _selected).firstOrNull ?? documents.firstOrNull;
            return Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              SizedBox(width: 400, child: list),
              const VerticalDivider(width: 1),
              Expanded(
                child: shown == null
                    ? const SizedBox.shrink()
                    : _DocumentView(key: ValueKey(shown['id']), deviceId: widget.deviceId, document: shown),
              ),
            ]);
          },
        ),
      );
    });
  }

  Widget _list(BuildContext context, Map<String, dynamic> state, List<Map<String, dynamic>> documents, bool wide) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final plate = state['plate'] as String;
    // The papers of the car before the receipts, which are many more
    final papers = documents.where((item) => item['kind'] != 'receipt').toList();
    final receipts = documents.where((item) => item['kind'] == 'receipt').toList();
    final selected = _selected ?? documents.firstOrNull?['id'];
    return RefreshIndicator(
      onRefresh: () => ref.refresh(documentsProvider(widget.deviceId).future),
      child: ListView(padding: wide ? const EdgeInsets.fromLTRB(16, 16, 16, 96) : readable(context, const EdgeInsets.fromLTRB(16, 16, 16, 96)), children: [
        Align(
          alignment: AlignmentDirectional.centerStart,
          child: plate.isEmpty
              ? TextButton.icon(key: const Key('addPlate'), onPressed: _plate, icon: const Icon(Icons.add), label: Text(l.plateAdd))
              : Tooltip(message: l.plateAndVin, child: InkWell(onTap: _plate, child: LicencePlate(plate: plate, height: 44))),
        ),
        if (documents.isEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 24),
            child: Text(l.documentsEmpty, key: const Key('documentsEmpty'), style: theme.textTheme.bodyLarge),
          ),
        for (final (title, items) in [(l.docPapers, papers), (l.docReceipts, receipts)])
          if (items.isNotEmpty) ...[
            Padding(padding: const EdgeInsets.only(top: 24, bottom: 4), child: Text(title, style: theme.textTheme.titleMedium)),
            const Divider(height: 1),
            for (final document in items) _tile(context, document, wide && document['id'] == selected, wide),
          ],
        Padding(
          padding: const EdgeInsets.only(top: 24),
          child: Text(l.documentsHint(formatBytes(state['usedBytes'] as num), formatBytes(state['maxBytes'] as num)), style: theme.textTheme.bodySmall),
        ),
      ]),
    );
  }

  Widget _tile(BuildContext context, Map<String, dynamic> document, bool selected, bool wide) {
    final l = context.l10n;
    final kind = document['kind'] as String;
    return ListTile(
      key: Key('document_${document['id']}'),
      contentPadding: const EdgeInsets.symmetric(horizontal: 8),
      selected: selected,
      leading: Icon(_kindIcon(kind)),
      title: Text(_name(l, document)),
      subtitle: document['expiresOn'] != null
          ? _Expiry(document: document)
          : Text(DateFormat.yMMMd().format(DateTime.parse(document['createdAt'] as String).toLocal())),
      trailing: wide ? null : const Icon(Icons.chevron_right),
      onTap: () => wide
          ? setState(() => _selected = document['id'] as int)
          : showDocument(context, widget.deviceId, document),
    );
  }
}

/// "Scade il 1 mag 2027, tra 123 giorni": with an icon and the color of its state when close or passed
class _Expiry extends StatelessWidget {
  const _Expiry({required this.document});

  final Map<String, dynamic> document;

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final days = _daysLeft(document)!;
    final colors = context.appColors;
    final color = days < 0 ? colors.bad : days <= 30 ? colors.warning : null;
    final date = DateFormat.yMMMd().format(DateTime.parse(document['expiresOn'] as String));
    return Row(mainAxisSize: MainAxisSize.min, spacing: 4, children: [
      if (color != null) Icon(days < 0 ? Icons.error_outline : Icons.schedule, size: 16, color: color),
      Flexible(child: Text(days < 0 ? l.docExpired(date) : l.docExpires(date, remainingText(l, days, null)), style: TextStyle(color: color))),
    ]);
  }
}

/// A document on its own page
Future<void> showDocument(BuildContext context, int deviceId, Map<String, dynamic> document) => Navigator.of(context).push(
      MaterialPageRoute(
        builder: (context) => Consumer(builder: (context, ref, _) {
          // The current version: it changes under this page
          final list = ref.watch(documentsProvider(deviceId)).value?['documents'] as List?;
          final current = list?.cast<Map<String, dynamic>>().where((item) => item['id'] == document['id']).firstOrNull ?? document;
          return Scaffold(
            appBar: AppBar(title: Text(_name(context.l10n, current))),
            body: _DocumentView(deviceId: deviceId, document: current, onDeleted: () => Navigator.pop(context)),
          );
        }),
      ),
    );

/// The document with what can be done with it
class _DocumentView extends ConsumerWidget {
  const _DocumentView({super.key, required this.deviceId, required this.document, this.onDeleted});

  final int deviceId;
  final Map<String, dynamic> document;
  final VoidCallback? onDeleted;

  int get _id => document['id'] as int;

  Future<void> _change(BuildContext context, WidgetRef ref) async {
    final changes = await showDialog<Map<String, dynamic>>(context: context, builder: (_) => _DetailsDialog(document: document));
    if (changes == null || !context.mounted) return;
    try {
      await ref.read(apiProvider).patch('/api/documents/$_id', changes);
      ref.invalidate(documentsProvider(deviceId));
    } on ApiException catch (error) {
      if (context.mounted) showError(context, error);
    }
  }

  Future<void> _delete(BuildContext context, WidgetRef ref) async {
    final l = context.l10n;
    if (!await confirmDelete(context, l.deleteDocument(_name(l, document))) || !context.mounted) return;
    try {
      await ref.read(apiProvider).delete('/api/documents/$_id');
      if (!context.mounted) return;
      ref.invalidate(documentsProvider(deviceId));
      showMessage(context, l.docDeleted);
      onDeleted?.call();
    } on ApiException catch (error) {
      if (context.mounted) showError(context, error);
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    final theme = Theme.of(context);
    final content = ref.watch(_contentProvider(_id));
    final mime = document['mime'] as String;
    final note = document['note'] as String;
    void save() => ref.read(fileSaverProvider)(content.value!.name, mime, content.value!.bytes);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Expanded(
        child: ColoredBox(
          color: theme.colorScheme.surfaceContainerHighest,
          child: content.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (error, _) => Center(child: Padding(padding: const EdgeInsets.all(24), child: Text(errorText(l, error), textAlign: TextAlign.center))),
            data: (file) => mime == 'application/pdf'
                ? Center(
                    child: Column(mainAxisSize: MainAxisSize.min, spacing: 16, children: [
                      Icon(Icons.picture_as_pdf, size: 64, color: theme.colorScheme.onSurfaceVariant),
                      Text(l.docPdf(formatBytes(document['bytes'] as num))),
                      FilledButton(key: const Key('openPdf'), onPressed: save, child: Text(l.docOpenPdf)),
                    ]),
                  )
                : InteractiveViewer(
                    maxScale: 6,
                    child: Center(
                      child: Image.memory(
                        file.bytes,
                        key: const Key('documentImage'),
                        semanticLabel: _name(l, document),
                        errorBuilder: (context, _, _) => Text(l.docNotShown),
                      ),
                    ),
                  ),
          ),
        ),
      ),
      SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 4, children: [
            Text(_name(l, document), style: theme.textTheme.titleMedium),
            if ((document['title'] as String).isNotEmpty) Text(_kindLabel(l, document['kind'] as String)),
            if (document['expiresOn'] != null) _Expiry(document: document),
            if (document['remind'] == true) Text(l.docReminded, style: theme.textTheme.bodySmall),
            if (note.isNotEmpty) Text(note),
            const SizedBox(height: 4),
            Wrap(spacing: 8, runSpacing: 8, children: [
              OutlinedButton.icon(
                key: const Key('editDocument'),
                onPressed: () => _change(context, ref),
                icon: const Icon(Icons.edit),
                label: Text(l.docEdit),
              ),
              if (mime != 'application/pdf')
                OutlinedButton.icon(
                  key: const Key('saveDocument'),
                  onPressed: content.hasValue ? save : null,
                  icon: const Icon(Icons.download),
                  label: Text(l.docDownload),
                ),
              TextButton.icon(
                key: const Key('deleteDocument'),
                onPressed: () => _delete(context, ref),
                icon: const Icon(Icons.delete_outline),
                label: Text(l.delete),
              ),
            ]),
          ]),
        ),
      ),
    ]);
  }
}

/// Receipt of an expense, a refuel or a deadline done: opens it, or takes it when there is none.
/// Nothing where the server keeps no documents
class ReceiptButton extends ConsumerWidget {
  const ReceiptButton({super.key, required this.deviceId, required this.link, required this.id, this.compact = false});

  final int deviceId;

  /// Field of the document: expenseId, refuelId or maintenanceLogId
  final String link;
  final int id;

  /// Only the icon (rows of a list)
  final bool compact;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final session = ref.watch(sessionProvider);
    if (session.config?.documents != true) return const SizedBox.shrink();
    final l = context.l10n;
    final state = ref.watch(documentsProvider(deviceId)).value;
    final receipt = (state?['documents'] as List?)?.cast<Map<String, dynamic>>().where((item) => item[link] == id).firstOrNull;
    final label = receipt == null ? l.addReceipt : l.openReceipt;
    final icon = Icon(receipt == null ? Icons.attach_file : Icons.receipt_long);

    Future<void> press() async {
      if (receipt != null) return showDocument(context, deviceId, receipt);
      final bytes = await _choose(context, ref, state!['maxFileBytes'] as int);
      if (bytes != null && context.mounted) await _upload(context, ref, deviceId, bytes, {'kind': 'receipt', link: id});
    }

    final onPressed = state == null ? null : press;
    return compact
        ? IconButton(key: Key('receipt_$id'), tooltip: label, icon: icon, onPressed: onPressed)
        : OutlinedButton.icon(key: const Key('receipt'), icon: icon, label: Text(label), onPressed: onPressed);
  }
}

/// What a document is, its expiry and a note; returns the body of the request
class _DetailsDialog extends StatefulWidget {
  const _DetailsDialog({this.document});

  final Map<String, dynamic>? document;

  @override
  State<_DetailsDialog> createState() => _DetailsDialogState();
}

class _DetailsDialogState extends State<_DetailsDialog> {
  late String _kind = widget.document?['kind'] as String? ?? 'registration';
  late final _title = TextEditingController(text: widget.document?['title'] as String?);
  late final _note = TextEditingController(text: widget.document?['note'] as String?);
  late DateTime? _expires = widget.document?['expiresOn'] == null ? null : DateTime.parse(widget.document!['expiresOn'] as String);
  late bool _remind = widget.document?['remind'] as bool? ?? true;

  @override
  void dispose() {
    _title.dispose();
    _note.dispose();
    super.dispose();
  }

  Future<void> _pickDate() async {
    final now = DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: _expires ?? now,
      firstDate: DateTime(2000),
      lastDate: DateTime(now.year + 30),
    );
    if (picked != null) setState(() => _expires = picked);
  }

  void _save() => Navigator.pop(context, {
        'kind': _kind,
        'title': _title.text.trim(),
        'note': _note.text.trim(),
        'expiresOn': _expires == null ? null : DateFormat('yyyy-MM-dd', 'en').format(_expires!),
        'remind': _expires != null && _remind,
      });

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return AlertDialog(
      title: Text(widget.document == null ? l.addDocument : l.editDocument),
      content: SingleChildScrollView(
        padding: const EdgeInsets.only(top: 8),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
          DropdownButtonFormField<String>(
            key: const Key('documentKind'),
            initialValue: _kind,
            isExpanded: true,
            decoration: InputDecoration(labelText: l.docKind),
            items: [for (final kind in _kinds) DropdownMenuItem(value: kind, child: Text(_kindLabel(l, kind)))],
            onChanged: (value) => setState(() => _kind = value!),
          ),
          TextField(key: const Key('documentTitle'), controller: _title, maxLength: 100, decoration: InputDecoration(labelText: l.docTitle)),
          Row(children: [
            Expanded(
              child: OutlinedButton.icon(
                key: const Key('documentExpiry'),
                icon: const Icon(Icons.event),
                label: Text(_expires == null ? l.docSetExpiry : l.docExpiry(DateFormat.yMMMd().format(_expires!)), overflow: TextOverflow.ellipsis),
                onPressed: _pickDate,
              ),
            ),
            if (_expires != null)
              IconButton(
                key: const Key('documentNoExpiry'),
                tooltip: l.docNoExpiry,
                icon: const Icon(Icons.clear),
                onPressed: () => setState(() => _expires = null),
              ),
          ]),
          if (_expires != null)
            SwitchListTile(
              key: const Key('documentRemind'),
              contentPadding: EdgeInsets.zero,
              title: Text(l.docRemind),
              subtitle: Text(l.docRemindHint),
              value: _remind,
              onChanged: (value) => setState(() => _remind = value),
            ),
          TextField(key: const Key('documentNote'), controller: _note, maxLength: 500, decoration: InputDecoration(labelText: l.expenseNote)),
        ]),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
        FilledButton(key: const Key('documentSave'), onPressed: _save, child: Text(l.save)),
      ],
    );
  }
}
