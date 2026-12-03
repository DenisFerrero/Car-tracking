import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/date_symbol_data_local.dart';

import 'app.dart';
import 'core/api.dart';
import 'core/app_lock.dart';
import 'core/device_auth.dart';
import 'core/live.dart';
import 'core/phone_service.dart';
import 'core/phone_tracker.dart';
import 'core/providers.dart';
import 'core/push.dart';
import 'core/session.dart';
import 'l10n/app_localizations.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  for (final language in supportedLanguages) {
    await initializeDateFormatting(language);
  }

  final api = await ApiClient.create();
  final live = LiveChannel(api);
  final session = Session(api, live);
  // Channel of the notification of the phone sharing, named in the language of the system
  final system = WidgetsBinding.instance.platformDispatcher.locale.languageCode;
  final channel = lookupAppLocalizations(Locale(detectLanguage(Locale(system)))).phoneChannel;
  final phone = PhoneTracker(api, session, ForegroundPhoneService(channelName: channel));
  // Push notifications: registered after every login and change of language
  final push = PushNotifications(api, platformPushDevice())..attach(session);
  session.load();
  // Lock of the app (optional, Android only): read before the first frame
  final lock = !kIsWeb && defaultTargetPlatform == TargetPlatform.android ? AppLock(LocalDeviceAuth()) : null;
  await lock?.load();

  registerFontLicense();
  runApp(ProviderScope(
    retry: retryNetwork,
    overrides: [
      apiProvider.overrideWithValue(api),
      liveProvider.overrideWithValue(live),
      sessionProvider.overrideWithValue(session),
      phoneTrackerProvider.overrideWithValue(phone),
      appLockProvider.overrideWithValue(lock),
      pushProvider.overrideWithValue(push),
    ],
    child: CarTrackingApp(session: session, lock: lock, opened: push.device.opened),
  ));
}
