import 'package:flutter/material.dart';

import '../core/app_lock.dart';
import '../core/format.dart';

/// The app behind the lock: hidden (and its animations stopped) until the check of the
/// system passes, asked by itself every time the app locks
class LockGate extends StatefulWidget {
  const LockGate({super.key, required this.lock, required this.child});

  final AppLock lock;
  final Widget child;

  @override
  State<LockGate> createState() => _LockGateState();
}

class _LockGateState extends State<LockGate> {
  bool _wasLocked = false;

  @override
  void initState() {
    super.initState();
    widget.lock.addListener(_changed);
    _changed();
  }

  @override
  void dispose() {
    widget.lock.removeListener(_changed);
    super.dispose();
  }

  void _changed() {
    final locked = widget.lock.locked;
    if (locked && !_wasLocked) WidgetsBinding.instance.addPostFrameCallback((_) => _unlock());
    _wasLocked = locked;
  }

  void _unlock() {
    if (mounted) widget.lock.unlock(context.l10n.appLockReason);
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.lock,
      builder: (context, child) {
        final locked = widget.lock.locked;
        return Stack(children: [
          ExcludeSemantics(excluding: locked, child: TickerMode(enabled: !locked, child: child!)),
          if (locked) _LockScreen(onUnlock: _unlock),
        ]);
      },
      child: widget.child,
    );
  }
}

class _LockScreen extends StatelessWidget {
  const _LockScreen({required this.onUnlock});

  final VoidCallback onUnlock;

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final theme = Theme.of(context);
    return Positioned.fill(
      child: Material(
        key: const Key('lockScreen'),
        color: theme.colorScheme.surface,
        child: SafeArea(
          child: Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                Icon(Icons.lock, size: 56, color: theme.colorScheme.primary),
                const SizedBox(height: 16),
                Text(l.appLocked, style: theme.textTheme.titleLarge, textAlign: TextAlign.center),
                const SizedBox(height: 24),
                FilledButton.icon(
                  key: const Key('unlock'),
                  onPressed: onUnlock,
                  icon: const Icon(Icons.fingerprint),
                  label: Text(l.unlock),
                ),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}
