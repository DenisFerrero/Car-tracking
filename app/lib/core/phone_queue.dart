// Queue of the fixes of the phone on file (Android: private folder of the app), so that the
// fixes taken offline survive a restart of the service; nothing in the browser.
export 'phone_queue_web.dart' if (dart.library.io) 'phone_queue_io.dart';
