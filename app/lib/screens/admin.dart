import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../core/api.dart';
import '../core/format.dart';
import '../core/providers.dart';
import '../core/recent_login.dart';
import '../theme.dart';

final _usersProvider = FutureProvider.autoDispose<List<Map<String, dynamic>>>(
  (ref) async => (await ref.watch(apiProvider).get('/api/admin/users') as List).cast<Map<String, dynamic>>(),
);
final _accessProvider = FutureProvider.autoDispose<Map<String, dynamic>>(
  (ref) async => await ref.watch(apiProvider).get('/api/admin/access') as Map<String, dynamic>,
);
final _backupProvider = FutureProvider.autoDispose<Map<String, dynamic>>(
  (ref) async => await ref.watch(apiProvider).get('/api/admin/backup') as Map<String, dynamic>,
);
final _firmwareProvider = FutureProvider.autoDispose<List<Map<String, dynamic>>>(
  (ref) async => (await ref.watch(apiProvider).get('/api/admin/firmware') as List).cast<Map<String, dynamic>>(),
);

/// Users of the platform. No public registration: the users are created in lldap and put
/// in the group of the service; the role follows the admin group. Blocking an account here
/// ends its sessions at once.
class AdminScreen extends ConsumerWidget {
  const AdminScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    final users = ref.watch(_usersProvider);
    final api = ref.read(apiProvider);
    final me = ref.watch(sessionProvider).user;

    /// Deletions need a recent login: asked again when the server wants it (withRecentLogin)
    Future<void> guard(Future<void> Function() action) async {
      try {
        if (!await withRecentLogin(context, ref, action)) return;
        ref.invalidate(_usersProvider);
        ref.invalidate(_firmwareProvider);
      } on ApiException catch (error) {
        if (context.mounted) showError(context, error);
      }
    }

    return Scaffold(
      appBar: AppBar(title: Text(l.administration)),
      body: ListView(padding: readable(context, const EdgeInsets.only(bottom: 24)), children: [
        ...ref.watch(_backupProvider).maybeWhen(data: (backup) => [_BackupCard(backup: backup)], orElse: () => const <Widget>[]),
        Card(
          margin: const EdgeInsets.fromLTRB(8, 12, 8, 0),
          child: ListTile(
            key: const Key('openPlatformLog'),
            leading: const Icon(Icons.monitor_heart_outlined),
            title: Text(l.platformLog),
            subtitle: Text(l.platformLogSub),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => context.push('/account/admin/logs'),
          ),
        ),
        ...ref.watch(_accessProvider).maybeWhen(data: (access) => [_AccessCard(access: access)], orElse: () => const <Widget>[]),
        Padding(padding: const EdgeInsets.fromLTRB(16, 16, 16, 4), child: Text(l.users)),
        ...users.when(
          loading: () => [const LinearProgressIndicator()],
          error: (error, _) => [ListTile(title: Text(errorText(l, error)))],
          data: (list) => [
            for (final user in list)
              ListTile(
                leading: Icon(
                  user['disabled'] == true ? Icons.block : (user['isAdmin'] == true ? Icons.admin_panel_settings : Icons.person),
                  color: user['disabled'] == true ? context.appColors.bad : null,
                ),
                title: Text('${user['name']}${user['id'] == me?.id ? ' (${l.you})' : ''}'),
                subtitle: Text([
                  l.userSummary(user['email'] as String, user['devices'] as int),
                  if (user['lastLoginAt'] != null) l.lastLogin(formatAgo(l, DateTime.parse(user['lastLoginAt'] as String).toLocal())),
                ].join()),
                trailing: user['id'] == me?.id
                    ? null
                    : PopupMenuButton<String>(
                        onSelected: (action) async {
                          final id = user['id'];
                          if (action == 'delete' && !await _confirm(context, l.deleteUserTitle(user['name'] as String))) return;
                          await guard(() async {
                            switch (action) {
                              case 'disable':
                                await api.patch('/api/admin/users/$id', {'disabled': user['disabled'] != true});
                              case 'delete':
                                await api.delete('/api/admin/users/$id');
                            }
                          });
                        },
                        itemBuilder: (context) => [
                          PopupMenuItem(value: 'disable', child: Text(user['disabled'] == true ? l.unblockUser : l.blockUser)),
                          PopupMenuItem(value: 'delete', child: Text(l.delete)),
                        ],
                      ),
              ),
          ],
        ),
        Padding(padding: const EdgeInsets.fromLTRB(16, 16, 16, 4), child: Text(l.firmwareImages)),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Text(l.firmwareImagesHint, style: Theme.of(context).textTheme.bodySmall),
        ),
        ...ref.watch(_firmwareProvider).when(
              loading: () => [const LinearProgressIndicator()],
              error: (error, _) => [ListTile(title: Text(errorText(l, error)))],
              data: (list) => [
                for (final image in list)
                  ListTile(
                    leading: const Icon(Icons.memory),
                    title: Text('${image['version']} · ${image['variant']}'),
                    subtitle: Text([
                      '${((image['size'] as int) / 1024).round()} KB',
                      formatDay(DateTime.parse(image['createdAt'] as String).toLocal()),
                      if ((image['pending'] as int) > 0) l.firmwarePending(image['pending'] as int),
                      if ((image['notes'] as String).isNotEmpty) image['notes'] as String,
                    ].join(' · ')),
                    trailing: IconButton(
                      icon: const Icon(Icons.delete_outline),
                      tooltip: l.delete,
                      onPressed: () => guard(() => api.delete('/api/admin/firmware/${image['id']}')),
                    ),
                  ),
              ],
            ),
      ]),
    );
  }

  static Future<bool> _confirm(BuildContext context, String title) async {
    final l = context.l10n;
    return await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text(title),
            content: Text(l.deleteUserBody),
            actions: [
              TextButton(onPressed: () => Navigator.pop(context, false), child: Text(l.cancel)),
              FilledButton(onPressed: () => Navigator.pop(context, true), child: Text(l.delete)),
            ],
          ),
        ) ==
        true;
  }
}

/// Where users and groups are managed (lldap), and the groups of this service
class _AccessCard extends ConsumerWidget {
  const _AccessCard({required this.access});

  final Map<String, dynamic> access;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = context.l10n;
    final usersUrl = access['usersUrl'] as String?;
    return Card(
      key: const Key('accessCard'),
      margin: const EdgeInsets.fromLTRB(8, 12, 8, 0),
      child: ListTile(
        leading: const Icon(Icons.manage_accounts),
        title: Text(l.accessManagedTitle),
        subtitle: Text(l.accessManagedHint(access['accessGroup'] as String, access['adminGroup'] as String, access['reauthDays'] as int)),
        trailing: usersUrl == null ? null : const Icon(Icons.open_in_new),
        onTap: usersUrl == null ? null : () => openLink(context, ref, Uri.parse(usersUrl)),
      ),
    );
  }
}

/// Daily dumps of the database (backup service) and the copy off the server (restic)
class _BackupCard extends StatelessWidget {
  const _BackupCard({required this.backup});

  final Map<String, dynamic> backup;

  @override
  Widget build(BuildContext context) {
    if (backup['configured'] != true) return const SizedBox.shrink();
    final l = context.l10n;
    // Files written by homelab-edge: last nightly dump and weekly integrity check
    final last = backup['lastBackup'] as Map<String, dynamic>?;
    final check = backup['check'] as Map<String, dynamic>?;
    final checkStale = backup['checkStale'] == true;
    final stale = backup['stale'] == true || checkStale;
    String time(Map<String, dynamic> value) => formatDayTime(DateTime.parse(value['time'] as String).toLocal());
    String failure(String text, Map<String, dynamic> value) => [text, if ('${value['error'] ?? ''}'.isNotEmpty) value['error']].join('\n');
    return Card(
      key: const Key('backupCard'),
      margin: const EdgeInsets.fromLTRB(8, 12, 8, 0),
      child: ListTile(
        leading: Icon(stale ? Icons.warning_amber : Icons.backup, color: stale ? context.appColors.bad : context.appColors.good),
        title: Text(l.backups),
        subtitle: Text([
          l.backupByEdge,
          if (last == null)
            l.backupNone
          else if (last['ok'] != true)
            failure(l.backupFailed(time(last)), last)
          else ...[
            l.backupLast(time(last), last['bytes'] == null ? '-' : formatBytes(last['bytes'] as num)),
            if (backup['stale'] == true) l.backupStale,
          ],
          // pg_amcheck of the live database, every week
          if (check == null)
            l.backupNoCheck
          else if (check['ok'] != true)
            failure(l.backupCheckFailed(time(check)), check)
          else ...[
            l.backupCheckOk(time(check)),
            if (checkStale) l.backupCheckOld,
          ],
        ].join('\n')),
      ),
    );
  }
}
