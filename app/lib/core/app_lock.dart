import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Check of the identity by the system: biometrics or the screen lock of the phone
abstract class DeviceAuth {
  /// The phone has biometrics or a screen lock
  Future<bool> available();

  /// true when the user passed the check
  Future<bool> authenticate(String reason);
}

/// Optional lock of the Android app: the check of the system at the start and when the app
/// comes back after [timeout] in the background. The app keeps no PIN of its own; off by
/// default, a setting of this phone (not of the account).
class AppLock extends ChangeNotifier with WidgetsBindingObserver {
  AppLock(this._auth, {DateTime Function()? clock}) : _clock = clock ?? DateTime.now;

  static const timeout = Duration(minutes: 5);
  static const _key = 'app_lock';

  final DeviceAuth _auth;
  final DateTime Function() _clock;
  DateTime? _backgroundSince;
  bool _checking = false;

  bool enabled = false;

  /// The content of the app is hidden until the check passes
  bool locked = false;

  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();
    enabled = prefs.getBool(_key) == true;
    locked = enabled;
    WidgetsBinding.instance.addObserver(this);
    notifyListeners();
  }

  /// Turned on only after a check passed: a phone without a screen lock can't lock the app.
  /// false when the check failed or there is no screen lock.
  Future<bool> setEnabled(bool value, String reason) async {
    if (value && !(await _auth.available() && await _check(reason))) return false;
    enabled = value;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_key, value);
    notifyListeners();
    return true;
  }

  Future<void> unlock(String reason) async {
    if (!locked || _checking) return;
    if (await _check(reason)) {
      locked = false;
      notifyListeners();
    }
  }

  /// One check at a time: the prompt of the system is already open
  Future<bool> _check(String reason) async {
    _checking = true;
    try {
      return await _auth.authenticate(reason);
    } finally {
      _checking = false;
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
      _backgroundSince ??= _clock();
    } else if (state == AppLifecycleState.resumed) {
      final since = _backgroundSince;
      _backgroundSince = null;
      // The prompt of the system (PIN screen) pauses the app too: never a lock while checking
      if (enabled && !_checking && since != null && _clock().difference(since) >= timeout) {
        locked = true;
        notifyListeners();
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }
}
