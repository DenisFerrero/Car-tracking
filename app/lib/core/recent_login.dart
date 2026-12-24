import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api.dart';
import 'format.dart';
import 'providers.dart';
import 'session.dart';

/// Runs an action that may be sensitive (antitheft pause, alerts turned off, removal of a device or
/// of an area, shares, temporary links, deletion of the account): with a login older than 15 minutes the server answers
/// 'step_up_required'. The user is asked to log in again at the provider; on Android the
/// login comes back here and the action runs once more, on the web the page leaves for the
/// login and the user repeats the action when back. Other errors are rethrown.
///
/// true when the action was done, false when the user didn't log in again.
Future<bool> withRecentLogin(BuildContext context, WidgetRef ref, Future<void> Function() action) async {
  try {
    await action();
    return true;
  } on ApiException catch (error) {
    if (error.code != 'step_up_required' || !context.mounted) rethrow;
    final web = ref.read(apiProvider).web;
    if (!await confirmRelogin(context, web: web)) return false;
    final session = ref.read(sessionProvider);
    final user = session.user?.id;
    await session.login(fresh: true);
    // Someone else logged in: the action was not theirs
    if (web || session.stage != Stage.full || session.loginError != null || session.user?.id != user) return false;
    await action();
    return true;
  }
}

/// Why a new login is needed; true when the user accepts
Future<bool> confirmRelogin(BuildContext context, {required bool web}) async {
  final l = context.l10n;
  return await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l.reloginTitle),
          content: Text(web ? l.reloginBodyWeb : l.reloginBody),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: Text(l.cancel)),
            FilledButton(key: const Key('relogin'), onPressed: () => Navigator.pop(context, true), child: Text(l.login)),
          ],
        ),
      ) ==
      true;
}
