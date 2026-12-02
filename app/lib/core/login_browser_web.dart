import 'package:web/web.dart' as web;

import 'login_browser.dart';

LoginBrowser platformLoginBrowser() => WebLoginBrowser();

/// Same tab: the page goes to the provider and comes back to the web app, which starts
/// again. The verifier waits in the session storage of the tab.
class WebLoginBrowser implements LoginBrowser {
  static const _key = 'login_verifier';

  @override
  Future<Uri?> open(Uri url) async {
    web.window.location.assign(url.toString());
    return null;
  }

  @override
  Uri? takeReturn() {
    final current = Uri.parse(web.window.location.href);
    if (!current.queryParameters.keys.any(loginReturnParameters.contains)) return null;
    web.window.history.replaceState(null, '', withoutLoginReturn(current).toString());
    return current;
  }

  @override
  void saveVerifier(String verifier) => web.window.sessionStorage.setItem(_key, verifier);

  @override
  String? takeVerifier() {
    final verifier = web.window.sessionStorage.getItem(_key);
    web.window.sessionStorage.removeItem(_key);
    return verifier;
  }
}
