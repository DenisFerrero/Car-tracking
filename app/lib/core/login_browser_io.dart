import 'package:flutter/services.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';

import 'login_browser.dart';

LoginBrowser platformLoginBrowser() => AppLoginBrowser();

/// Custom Tab of the system browser (passkeys and saved passwords work there); the backend
/// comes back to cartracking://auth, received by the activity of flutter_web_auth_2
/// (AndroidManifest.xml).
class AppLoginBrowser implements LoginBrowser {
  String? _verifier;

  @override
  Future<Uri?> open(Uri url) async {
    try {
      return Uri.parse(await FlutterWebAuth2.authenticate(url: url.toString(), callbackUrlScheme: 'cartracking'));
    } on PlatformException catch (error) {
      if (error.code == 'CANCELED') return null;
      rethrow;
    }
  }

  @override
  Uri? takeReturn() => null;

  @override
  void saveVerifier(String verifier) => _verifier = verifier;

  @override
  String? takeVerifier() {
    final verifier = _verifier;
    _verifier = null;
    return verifier;
  }
}
