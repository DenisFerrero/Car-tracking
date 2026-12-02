import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';

export 'login_browser_web.dart' if (dart.library.io) 'login_browser_io.dart' show platformLoginBrowser;

/// Where the login at the provider (Authelia) happens: the same tab of the browser on the
/// web, a Custom Tab on Android. The backend brings the user back with `login_code` (to
/// exchange with the verifier kept here) or `login_error` in the address.
abstract class LoginBrowser {
  /// Opens the start of the login. Android: the address of the return, null when the user
  /// closed the tab. Web: the page leaves for the provider, null.
  Future<Uri?> open(Uri url);

  /// Web: return of the provider in the address of the page, removed from the address
  /// (a reload must not send the one-time code again). Android: always null.
  Uri? takeReturn();

  void saveVerifier(String verifier);

  /// The verifier of the login in progress, once
  String? takeVerifier();
}

/// Parameters added by the backend to the address of the web app
const loginReturnParameters = {'login_code', 'login_error'};

/// The same address without the parameters of the login return: other parameters and the
/// route after the # stay (rebuilt by hand: Uri.replace keeps the query it should drop)
Uri withoutLoginReturn(Uri address) {
  final query = [
    for (final entry in address.queryParametersAll.entries)
      if (!loginReturnParameters.contains(entry.key))
        for (final value in entry.value) '${Uri.encodeQueryComponent(entry.key)}=${Uri.encodeQueryComponent(value)}',
  ].join('&');
  return Uri.parse('${address.origin}${address.path}${query.isEmpty ? '' : '?$query'}${address.hasFragment ? '#${address.fragment}' : ''}');
}

/// Random verifier of the app (RFC 7636): 43 characters
String newVerifier([Random? random]) {
  final source = random ?? Random.secure();
  return base64Url.encode(List.generate(32, (_) => source.nextInt(256))).replaceAll('=', '');
}

/// S256 challenge of a verifier, sent with the start of the login
String challengeOf(String verifier) => base64Url.encode(sha256.convert(ascii.encode(verifier)).bytes).replaceAll('=', '');
