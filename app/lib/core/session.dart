import 'package:flutter/widgets.dart';

import 'api.dart';
import 'live.dart';
import 'login_browser.dart';
import 'models.dart';

/// Session on the backend: none, or complete (after a login at the provider)
enum Stage { none, full }

/// Languages of the app
const supportedLanguages = ['it', 'en'];

/// Language of the device if supported, English otherwise
String detectLanguage(Locale locale) => supportedLanguages.contains(locale.languageCode) ? locale.languageCode : 'en';

/// Login state, language and login with OpenID Connect: the backend sends the user to the
/// login page shared by the services (Authelia: password and passkey), then gives back a
/// one-time code that the app exchanges, with its verifier, for its session.
class Session extends ChangeNotifier {
  Session(this.api, this.live, {LoginBrowser? browser, Locale? deviceLocale})
      : browser = browser ?? platformLoginBrowser(),
        deviceLocale = deviceLocale ?? WidgetsBinding.instance.platformDispatcher.locale {
    api.onUnauthorized = _ended;
    live.onSessionEnded = _ended;
  }

  final ApiClient api;
  final LiveChannel live;
  final LoginBrowser browser;
  final Locale deviceLocale;

  Stage stage = Stage.none;
  User? user;
  ServerConfig? config;
  bool ready = false;

  /// Why the last login failed (code of the backend or 'cancelled'), for the login screen
  String? loginError;

  /// Route of the web app to open after the login (set by the router)
  String? returnRoute;

  bool get loggedIn => stage == Stage.full;

  /// Language of the app: the one saved with the account, the device one before the login
  String get language => user?.locale ?? detectLanguage(deviceLocale);

  Future<void> load() async {
    if (api.hasServer) {
      try {
        config = ServerConfig.fromJson(await api.get('/api/config') as Map<String, dynamic>);
        // Web: back from the provider (the address is cleaned at once)
        final back = browser.takeReturn();
        if (back != null) await _finish(back);
        // A page reloaded with a code already used: the session of the cookie is still valid
        if (stage != Stage.full) await _refresh();
        if (stage == Stage.full) loginError = null;
      } on ApiException catch (_) {
        stage = Stage.none;
      }
    }
    ready = true;
    notifyListeners();
  }

  /// Mobile only: address of the platform, checked with /api/config
  Future<void> connect(String url) async {
    var address = url.trim();
    if (!address.startsWith('http://') && !address.startsWith('https://')) address = 'https://$address';
    final previous = api.baseUrl;
    await api.setServer(address);
    try {
      config = ServerConfig.fromJson(await api.get('/api/config') as Map<String, dynamic>);
    } catch (_) {
      await api.setServer(previous);
      rethrow;
    }
    notifyListeners();
  }

  Future<void> changeServer() async {
    await logout();
    await api.setServer('');
    config = null;
    notifyListeners();
  }

  Future<void> _refresh() async {
    final session = await api.get('/api/auth/session') as Map<String, dynamic>;
    await _apply(session['stage'] as String?, session['user']);
  }

  Future<void> _apply(String? newStage, dynamic userJson) async {
    stage = newStage == 'full' ? Stage.full : Stage.none;
    if (userJson is Map<String, dynamic>) user = User.fromJson(userJson);
    if (stage == Stage.full) {
      live.start();
      // First login: the language detected on the device becomes the one of the account
      if (user != null && user!.locale == null) await setLanguage(detectLanguage(deviceLocale));
    } else {
      live.stop();
    }
  }

  /// Saves the language with the account (the trip log exported by the server uses it too)
  Future<void> setLanguage(String language) async {
    final current = user;
    if (current == null || !supportedLanguages.contains(language)) return;
    try {
      await api.patch('/api/account', {'locale': language});
    } on ApiException catch (_) {
      // Kept for this session, saved at the next login
    }
    user = User(id: current.id, email: current.email, name: current.name, isAdmin: current.isAdmin, locale: language);
    notifyListeners();
  }

  Future<void> rename(String name) async {
    await api.patch('/api/account', {'name': name});
    final current = user!;
    user = User(id: current.id, email: current.email, name: name, isAdmin: current.isAdmin, locale: current.locale);
    notifyListeners();
  }

  /// Login at the provider. [fresh]: a new authentication even with a session open there
  /// (confirmation of the deletion of the account). On the web the page leaves and the
  /// login ends in [load] when the app starts again.
  Future<void> login({bool fresh = false}) async {
    loginError = null;
    final verifier = newVerifier();
    browser.saveVerifier(verifier);
    final url = api.uri('/api/auth/oidc/start', {
      'target': api.clientType,
      'challenge': challengeOf(verifier),
      if (api.web) 'return': returnRoute ?? '/',
      if (fresh) 'fresh': '1',
    });
    final back = await browser.open(url);
    if (back != null) {
      await _finish(back);
    } else if (!api.web) {
      loginError = 'cancelled';
    }
    notifyListeners();
  }

  /// Return of the provider: the one-time code exchanged for the session, or the reason of the failure
  Future<void> _finish(Uri back) async {
    final code = back.queryParameters['login_code'];
    final verifier = browser.takeVerifier();
    if (code == null || verifier == null) {
      loginError = back.queryParameters['login_error'] ?? 'expired';
      return;
    }
    try {
      final response = await api.post('/api/auth/oidc/exchange', {'code': code, 'verifier': verifier, 'client': api.clientType});
      final token = (response as Map<String, dynamic>)['token'] as String?;
      if (token != null) await api.setToken(token);
      await _refresh();
    } on ApiException catch (error) {
      // Code used or expired (page reloaded, login started twice)
      if (error.code != 'invalid_login') rethrow;
      loginError = 'expired';
    }
  }

  Future<void> logout() async {
    try {
      await api.post('/api/auth/logout');
    } catch (_) {
      // Offline: the local session is dropped anyway
    }
    await _drop();
  }

  /// Deletes the account and all its data; [email] confirms the intention. Needs a recent
  /// login: 'step_up_required' otherwise, then [login] with fresh and again
  Future<void> deleteAccount(String email) async {
    await api.delete('/api/account', {'email': email});
    await _drop();
  }

  /// The session ended on the server (blocked, closed from another device, expired): back
  /// to the login at once, with the reason, instead of screens failing one after the other
  Future<void> _ended() async {
    if (stage != Stage.full) return;
    loginError = 'ended';
    await _drop();
  }

  Future<void> _drop() async {
    await api.setToken(null);
    live.stop();
    stage = Stage.none;
    user = null;
    notifyListeners();
  }
}
