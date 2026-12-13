import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'models.dart';
import 'push.dart';

// Push notifications in the browser: standard Web Push (no Firebase), the service worker
// web/push-sw.js shows them and brings the clicks back to the app. The content is
// encrypted by the server for this subscription (RFC 8291).
// Excluded from the coverage: it needs a real browser and its push service.

PushDevice platformPushDevice() => WebPushDevice();

String _base64Url(JSArrayBuffer? buffer) => base64Url.encode(buffer!.toDart.asUint8List()).replaceAll('=', '');

Uint8List _decode(String value) => base64Url.decode(base64Url.normalize(value));

class WebPushDevice implements PushDevice {
  WebPushDevice() {
    if (_available) {
      web.window.navigator.serviceWorker.onmessage = (web.MessageEvent event) {
        final data = event.data.dartify();
        if (data is Map && data['type'] == 'push-open' && data['route'] is String) _opened.add(data['route'] as String);
      }.toJS;
    }
  }

  final _opened = StreamController<String>.broadcast();

  static bool get _available => web.window.isSecureContext && web.window.navigator.has('serviceWorker') && web.window.has('Notification');

  @override
  bool get onByDefault => false;

  @override
  bool supported(ServerConfig config) => config.webPushKey != null && _available;

  @override
  Stream<String> get opened => _opened.stream;

  @override
  Stream<void> get changed => const Stream.empty();

  // Car alarms: a notification that stays until a click, the banner in the app
  @override
  Stream<CarAlarmCall> get calls => const Stream.empty();

  @override
  Future<void> silenceCarAlarm(CarAlarmCall call) async {}

  @override
  Future<void> overLockScreen(bool on) async {}

  @override
  bool get fullScreenAlarms => false;

  @override
  Future<void> allowFullScreen() async {}

  Future<web.ServiceWorkerRegistration> _registration() async {
    await web.window.navigator.serviceWorker.register('push-sw.js'.toJS).toDart;
    return web.window.navigator.serviceWorker.ready.toDart;
  }

  @override
  Future<Map<String, dynamic>?> subscribe(ServerConfig config, String language) async {
    // Asked only after a click (the switch): later the answer is already there
    var permission = web.Notification.permission;
    if (permission == 'default') permission = (await web.Notification.requestPermission().toDart).toDart;
    if (permission != 'granted') return null;
    final key = _decode(config.webPushKey!);
    final manager = (await _registration()).pushManager;
    var subscription = await manager.getSubscription().toDart;
    // Made for another server (or another key): replaced
    final current = subscription?.options.applicationServerKey;
    if (subscription != null && (current == null || _base64Url(current) != _base64Url(key.buffer.toJS))) {
      await subscription.unsubscribe().toDart;
      subscription = null;
    }
    subscription ??= await manager
        .subscribe(web.PushSubscriptionOptionsInit(userVisibleOnly: true, applicationServerKey: key.toJS))
        .toDart;
    return {
      'kind': 'web',
      'endpoint': subscription.endpoint,
      'p256dh': _base64Url(subscription.getKey('p256dh')),
      'auth': _base64Url(subscription.getKey('auth')),
      'locale': language,
    };
  }

  @override
  Future<void> unsubscribe() async {
    if (!_available) return;
    final registration = await web.window.navigator.serviceWorker.getRegistration().toDart;
    final subscription = await registration?.pushManager.getSubscription().toDart;
    await subscription?.unsubscribe().toDart;
  }
}
