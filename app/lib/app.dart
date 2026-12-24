import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import 'core/app_lock.dart';
import 'core/car_widget.dart';
import 'core/push.dart';
import 'core/session.dart';
import 'l10n/app_localizations.dart';
import 'router.dart';
import 'screens/car_alarm_screen.dart';
import 'screens/lock_screen.dart';
import 'theme.dart';

/// Licenses of the bundled typefaces, in the licenses page of the app
void registerFontLicense() => LicenseRegistry.addLicense(() async* {
      yield LicenseEntryWithLineBreaks(['Barlow'], await rootBundle.loadString('assets/fonts/OFL.txt'));
      yield LicenseEntryWithLineBreaks(['Roboto'], await rootBundle.loadString('assets/fonts/Roboto-LICENSE.txt'));
    });

class CarTrackingApp extends ConsumerStatefulWidget {
  const CarTrackingApp({super.key, required this.session, this.lock, this.push});

  final Session session;

  /// Lock of the Android app, null on the web
  final AppLock? lock;

  /// Push notifications of this device: pages of the ones tapped, calls of the car alarms
  final PushDevice? push;

  @override
  ConsumerState<CarTrackingApp> createState() => _CarTrackingAppState();
}

class _CarTrackingAppState extends ConsumerState<CarTrackingApp> {
  late final router = buildRouter(widget.session);
  static final _light = buildTheme(Brightness.light);
  static final _dark = buildTheme(Brightness.dark);
  StreamSubscription<String>? _opened;
  late final CarWidgetHost? _widget = ref.read(carWidgetHostProvider);
  bool _widgetCleared = false;

  @override
  void initState() {
    super.initState();
    // Before the login the router keeps the page and opens it after
    _opened = widget.push?.opened.listen(router.go);
    if (_widget != null) {
      widget.session.addListener(_followSession);
      _followSession();
    }
  }

  /// The session over (not just the server unreachable): the widget of the home screen shows
  /// nothing more of that account
  void _followSession() {
    final session = widget.session;
    if (session.loggedIn) {
      _widgetCleared = false;
    } else if (session.ready && !session.unreachable && !_widgetCleared) {
      _widgetCleared = true;
      clearCarWidget(_widget!.update).then((_) {
        if (mounted) ref.invalidate(carWidgetDeviceProvider);
      }).ignore();
    }
  }

  @override
  void dispose() {
    _opened?.cancel();
    if (_widget != null) widget.session.removeListener(_followSession);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // The language follows the account (or the device before the login)
    return ListenableBuilder(
      listenable: widget.session,
      builder: (context, _) {
        final language = widget.session.language;
        Intl.defaultLocale = language;
        return MaterialApp.router(
          title: widget.session.config?.appName ?? 'Car Tracking',
          debugShowCheckedModeBanner: false,
          theme: _light,
          darkTheme: _dark,
          locale: Locale(language),
          supportedLocales: AppLocalizations.supportedLocales,
          localizationsDelegates: const [
            AppLocalizations.delegate,
            GlobalMaterialLocalizations.delegate,
            GlobalWidgetsLocalizations.delegate,
            GlobalCupertinoLocalizations.delegate,
          ],
          routerConfig: router,
          builder: (context, child) {
            final app = widget.lock == null ? child! : LockGate(lock: widget.lock!, child: child!);
            final push = widget.push;
            return push == null ? app : CarAlarmLayer(push: push, session: widget.session, onOpen: router.go, child: app);
          },
        );
      },
    );
  }
}
