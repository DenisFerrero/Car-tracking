import 'package:local_auth/local_auth.dart';

import 'app_lock.dart';

// Check of the system for the lock of the app (local_auth): biometrics or the screen lock of
// the phone (PIN, pattern, password). Excluded from the coverage: it needs a real phone.

class LocalDeviceAuth implements DeviceAuth {
  final _auth = LocalAuthentication();

  @override
  Future<bool> available() async {
    try {
      return await _auth.isDeviceSupported();
    } on LocalAuthException {
      return false;
    }
  }

  @override
  Future<bool> authenticate(String reason) async {
    try {
      return await _auth.authenticate(localizedReason: reason, persistAcrossBackgrounding: true);
    } on LocalAuthException {
      // No screen lock set, too many attempts, prompt closed by the system
      return false;
    }
  }
}
