import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../core/format.dart';
import '../core/providers.dart';
import '../l10n/app_localizations.dart';

/// Centered card used by the access screens
class AuthLayout extends StatelessWidget {
  const AuthLayout({super.key, required this.title, required this.children, this.subtitle});

  final String title;
  final String? subtitle;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 440),
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.all(24),
              children: [
                Image.asset('assets/images/logo.png', height: 96, excludeFromSemantics: true),
                const SizedBox(height: 16),
                Text(title, textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w600)),
                if (subtitle != null) ...[
                  const SizedBox(height: 8),
                  Text(subtitle!, textAlign: TextAlign.center),
                ],
                const SizedBox(height: 24),
                ...children,
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The server didn't answer at the start: the session may still be valid, so no login is asked.
/// The app tries again by itself
class OfflineScreen extends ConsumerStatefulWidget {
  const OfflineScreen({super.key});

  @override
  ConsumerState<OfflineScreen> createState() => _OfflineScreenState();
}

class _OfflineScreenState extends ConsumerState<OfflineScreen> {
  bool _busy = false;

  Future<void> _retry() async {
    setState(() => _busy = true);
    await ref.read(sessionProvider).load();
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(sessionProvider);
    final l = context.l10n;
    return AuthLayout(
      title: l.serverUnreachableTitle,
      subtitle: l.serverUnreachableHint,
      children: [
        FilledButton.icon(
          key: const Key('retryServer'),
          onPressed: _busy ? null : _retry,
          icon: _busy ? const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.refresh),
          label: Text(l.retry),
          style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(52)),
        ),
        if (!session.api.web) ...[
          const SizedBox(height: 24),
          TextButton(
            onPressed: session.changeServer,
            child: Text(l.serverChange(Uri.tryParse(session.api.baseUrl)?.host ?? '')),
          ),
        ],
      ],
    );
  }
}

/// Text of the reason of a failed login (login_error of the backend)
String loginErrorText(AppLocalizations l, String code) => switch (code) {
      'unauthorized' => l.loginErrUnauthorized,
      'disabled' => l.loginErrDisabled,
      'expired' => l.loginErrExpired,
      'ended' => l.loginErrEnded,
      'unavailable' => l.loginErrUnavailable,
      'cancelled' => l.loginCancelled,
      _ => l.loginErrFailed,
    };

/// Login: the shared login page of the services (password and passkey) in the browser
class LoginScreen extends ConsumerStatefulWidget {
  const LoginScreen({super.key});

  @override
  ConsumerState<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends ConsumerState<LoginScreen> {
  bool _busy = false;

  Future<void> _login() async {
    setState(() => _busy = true);
    try {
      await ref.read(sessionProvider).login();
    } on ApiException catch (error) {
      if (mounted) showError(context, error);
    } catch (_) {
      // Browser not available
      if (mounted) showMessage(context, context.l10n.loginErrFailed);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(sessionProvider);
    final l = context.l10n;
    final error = session.loginError;
    return AuthLayout(
      title: session.config?.appName ?? l.appTitle,
      subtitle: l.loginHint,
      children: [
        if (error != null) ...[
          Card(
            key: const Key('loginError'),
            color: Theme.of(context).colorScheme.errorContainer,
            child: ListTile(
              leading: Icon(Icons.error_outline, color: Theme.of(context).colorScheme.onErrorContainer),
              title: Text(loginErrorText(l, error), style: TextStyle(color: Theme.of(context).colorScheme.onErrorContainer)),
            ),
          ),
          const SizedBox(height: 16),
        ],
        FilledButton.icon(
          key: const Key('login'),
          onPressed: _busy ? null : _login,
          icon: _busy
              ? const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2))
              : const Icon(Icons.login),
          label: Text(l.login),
          style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(52)),
        ),
        if (!session.api.web) ...[
          const SizedBox(height: 24),
          TextButton(
            onPressed: session.changeServer,
            child: Text(l.serverChange(Uri.tryParse(session.api.baseUrl)?.host ?? '')),
          ),
        ],
      ],
    );
  }
}
