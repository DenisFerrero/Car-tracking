import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../core/api.dart';
import '../core/app_lock.dart';
import '../core/format.dart';
import '../core/providers.dart';
import '../core/recent_login.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import 'summary_screen.dart';

final _accountProvider = FutureProvider.autoDispose<Map<String, dynamic>>(
  (ref) async => await ref.watch(apiProvider).get('/api/account') as Map<String, dynamic>,
);

/// Names of the languages, each in its own language
const languageNames = {'it': 'Italiano', 'en': 'English'};

DateTime _date(Object? value) => DateTime.parse(value as String).toLocal();

class AccountScreen extends ConsumerWidget {
  const AccountScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    final session = ref.watch(sessionProvider);
    final account = ref.watch(_accountProvider);
    final api = ref.read(apiProvider);

    /// [sensitive]: a recent login first when the server asks for it (withRecentLogin)
    Future<void> guard(Future<void> Function() action, [String? done, bool sensitive = false]) async {
      try {
        if (sensitive) {
          if (!await withRecentLogin(context, ref, action)) return;
        } else {
          await action();
        }
        ref.invalidate(_accountProvider);
        if (context.mounted && done != null) showMessage(context, done);
      } on ApiException catch (error) {
        if (context.mounted) showError(context, error);
      } catch (_) {
        if (context.mounted) showMessage(context, l.operationCancelled);
      }
    }

    return Scaffold(
      appBar: AppBar(title: Text(l.accountTitle)),
      body: account.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (error, _) => Center(child: Text(errorText(l, error))),
        data: (data) {
          final sessions = (data['sessions'] as List).cast<Map<String, dynamic>>();
          final securityUrl = data['securityUrl'] as String?;
          return ListView(padding: readable(context), children: [
            ListTile(
              leading: const CircleAvatar(child: Icon(Icons.person)),
              title: Text(session.user?.name ?? ''),
              subtitle: Text(session.user?.email ?? ''),
              trailing: IconButton(
                icon: const Icon(Icons.edit),
                tooltip: l.editName,
                onPressed: () async {
                  final name = await _prompt(context, l.nameLabel, session.user?.name ?? '');
                  if (name != null && name.isNotEmpty) await guard(() => session.rename(name));
                },
              ),
            ),
            ListTile(
              leading: const Icon(Icons.language),
              title: Text(l.language),
              trailing: DropdownButton<String>(
                key: const Key('language'),
                value: session.language,
                underline: const SizedBox.shrink(),
                onChanged: (value) {
                  if (value != null) session.setLanguage(value);
                },
                items: [
                  for (final entry in languageNames.entries) DropdownMenuItem(value: entry.key, child: Text(entry.value)),
                ],
              ),
            ),
            ListTile(
              leading: const Icon(Icons.group),
              title: Text(l.friends),
              subtitle: Text(l.friendsSub),
              onTap: () => context.go('/account/friends'),
            ),
            ListTile(
              key: const Key('openSummary'),
              leading: const Icon(Icons.calendar_month),
              title: Text(l.monthlySummary),
              subtitle: Text(l.monthlySummarySub),
              onTap: () => context.go('/account/summary'),
            ),
            AccountSwitch(
              field: 'monthlySummary',
              icon: Icons.insights,
              title: l.monthlySummaryNotify,
              subtitle: l.monthlySummaryNotifyHint,
              enabled: data['monthlySummary'] != false,
              onChanged: () => ref.invalidate(_accountProvider),
            ),
            if (session.user?.isAdmin == true) ...[
              AccountSwitch(
                field: 'adminAlerts',
                icon: Icons.report,
                title: l.adminAlerts,
                subtitle: l.adminAlertsHint,
                enabled: data['adminAlerts'] != false,
                onChanged: () => ref.invalidate(_accountProvider),
              ),
              ListTile(
                leading: const Icon(Icons.admin_panel_settings),
                title: Text(l.administration),
                subtitle: Text(l.administrationSub),
                onTap: () => context.go('/account/admin'),
              ),
            ],
            if (ref.watch(pushProvider) case final push? when session.config != null && push.device.supported(session.config!))
              SwitchListTile(
                key: const Key('push'),
                secondary: const Icon(Icons.notifications_active),
                title: Text(l.pushNotifications),
                subtitle: Text(l.pushNotificationsHint),
                value: data['push'] == true,
                onChanged: (value) => guard(() async {
                  if (await push.setEnabled(value, session.config!, session.language) != value && context.mounted) showMessage(context, l.pushRefused);
                }, null, true),
              ),
            _header(context, l.security),
            if (ref.watch(appLockProvider) case final lock?) _AppLockSwitch(lock: lock),
            ListTile(
              key: const Key('securitySettings'),
              leading: const Icon(Icons.key),
              title: Text(l.securityAccess),
              subtitle: Text(l.securityAccessSub),
              trailing: const Icon(Icons.open_in_new),
              onTap: securityUrl == null ? null : () => openLink(context, ref, Uri.parse(securityUrl)),
            ),
            _header(context, l.activeSessions),
            for (final s in sessions)
              ListTile(
                leading: Icon(s['client'] == 'app' ? Icons.phone_android : Icons.computer),
                title: Text(_agent(l, s['user_agent'] as String?) + (s['current'] == true ? l.thisSession : '')),
                subtitle: Text(l.sessionActive('${s['ip'] ?? ''}', formatAgo(l, _date(s['last_seen_at'])))),
                trailing: s['current'] == true
                    ? null
                    : IconButton(
                        icon: const Icon(Icons.close),
                        tooltip: l.disconnect,
                        // Closing sessions needs a recent login (a stolen one would close the owner's)
                        onPressed: () => guard(() => api.delete('/api/account/sessions/${s['id']}'), null, true),
                      ),
              ),
            if (sessions.length > 1)
              ListTile(
                leading: const Icon(Icons.logout),
                title: Text(l.disconnectOthers),
                onTap: () => guard(() => api.post('/api/account/sessions/revoke-others'), l.sessionsClosed, true),
              ),
            _header(context, l.app),
            if (!api.web)
              ListTile(
                leading: const Icon(Icons.dns),
                title: Text(l.serverLabel),
                subtitle: Text(api.baseUrl),
                onTap: session.changeServer,
              ),
            ListTile(
              leading: Icon(Icons.logout, color: context.appColors.bad),
              title: Text(l.logout, style: TextStyle(color: context.appColors.bad)),
              onTap: session.logout,
            ),
            _header(context, l.yourData),
            ListTile(
              leading: const Icon(Icons.download),
              title: Text(l.exportData),
              subtitle: Text(l.exportDataSub),
              onTap: () => guard(() => downloadFile(ref, '/api/account/export', 'application/json')),
            ),
            ListTile(
              leading: Icon(Icons.delete_forever, color: Theme.of(context).colorScheme.error),
              title: Text(l.deleteAccount, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              subtitle: Text(l.deleteAccountSub),
              onTap: () async {
                final email = await _confirmDeletion(context, session.user?.email ?? '');
                if (email == null || !context.mounted) return;
                // Login too old: a new login at the provider, then the deletion again
                await guard(() async => await withRecentLogin(context, ref, () => session.deleteAccount(email)));
              },
            ),
            const SizedBox(height: 24),
          ]);
        },
      ),
    );
  }

  /// What is deleted, and the email typed again: null when cancelled
  static Future<String?> _confirmDeletion(BuildContext context, String email) {
    final l = context.l10n;
    final controller = TextEditingController();
    return showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setState) => AlertDialog(
          title: Text(l.deleteAccountTitle),
          content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(l.deleteAccountBody),
            const SizedBox(height: 8),
            Text(l.deleteAccountProvider),
            const SizedBox(height: 12),
            TextField(
              key: const Key('deleteEmail'),
              controller: controller,
              keyboardType: TextInputType.emailAddress,
              decoration: InputDecoration(labelText: l.deleteAccountEmail(email)),
              onChanged: (_) => setState(() {}),
            ),
          ]),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.error),
              onPressed: controller.text.trim().toLowerCase() == email.toLowerCase() ? () => Navigator.pop(context, controller.text.trim()) : null,
              child: Text(l.deleteAccount),
            ),
          ],
        ),
      ),
    );
  }

  static String _agent(AppLocalizations l, String? userAgent) {
    final ua = userAgent ?? '';
    if (ua.contains('Android')) return 'Android';
    if (ua.contains('iPhone') || ua.contains('iPad')) return 'iOS';
    if (ua.contains('Firefox')) return 'Firefox';
    if (ua.contains('Edg/')) return 'Edge';
    if (ua.contains('Chrome')) return 'Chrome';
    if (ua.contains('Safari')) return 'Safari';
    if (ua.startsWith('Dart')) return l.androidApp;
    return ua.isEmpty ? l.unknownAgent : ua.split(' ').first;
  }

  Widget _header(BuildContext context, String title) => Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
        child: Text(title, style: Theme.of(context).textTheme.titleSmall?.copyWith(color: Theme.of(context).colorScheme.primary)),
      );

  static Future<String?> _prompt(BuildContext context, String title, String initial) {
    final l = context.l10n;
    final controller = TextEditingController(text: initial);
    return showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: TextField(key: const Key('prompt'), controller: controller, autofocus: true, maxLength: 80),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: Text(l.cancel)),
          FilledButton(onPressed: () => Navigator.pop(context, controller.text.trim()), child: Text(l.ok)),
        ],
      ),
    );
  }
}

/// Lock of the app on this phone: turned on only after a check of the system
class _AppLockSwitch extends StatelessWidget {
  const _AppLockSwitch({required this.lock});

  final AppLock lock;

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    return ListenableBuilder(
      listenable: lock,
      builder: (context, _) => SwitchListTile(
        key: const Key('appLock'),
        secondary: const Icon(Icons.lock),
        title: Text(l.appLock),
        subtitle: Text(l.appLockHint('${AppLock.timeout.inMinutes}')),
        value: lock.enabled,
        onChanged: (value) async {
          if (!await lock.setEnabled(value, l.appLockReason) && context.mounted) showMessage(context, l.appLockUnavailable);
        },
      ),
    );
  }
}
