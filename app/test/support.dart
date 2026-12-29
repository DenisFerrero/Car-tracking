import 'dart:async';
import 'dart:convert';

import 'package:car_tracking/app.dart';
import 'package:car_tracking/core/api.dart';
import 'package:car_tracking/core/app_lock.dart';
import 'package:car_tracking/core/car_widget.dart';
import 'package:car_tracking/core/document_picker.dart';
import 'package:car_tracking/core/live.dart';
import 'package:car_tracking/core/login_browser.dart';
import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/core/phone_tracker.dart';
import 'package:car_tracking/core/phone_uploader.dart';
import 'package:car_tracking/core/providers.dart';
import 'package:car_tracking/core/push.dart';
import 'package:car_tracking/core/session.dart';
import 'package:car_tracking/l10n/app_localizations.dart';
import 'package:car_tracking/screens/device/documents_screen.dart';
import 'package:car_tracking/widgets/base_map.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

final it = lookupAppLocalizations(const Locale('it'));
final en = lookupAppLocalizations(const Locale('en'));

/// Response of the fake backend with a status different from 200
class Reply {
  Reply(this.status, [this.body]);

  /// Error in the format of the backend
  Reply.error(this.status, String code) : body = {'error': code, 'message': code};

  final int status;
  final Object? body;
}

typedef Handler = Object? Function(http.Request request);

/// File of the fake backend (exports): bytes and headers
class RawReply {
  RawReply(this.body, this.headers);

  final List<int> body;
  final Map<String, String> headers;
}

/// Backend in memory: handlers by "METHOD /path", every request recorded
class FakeBackend {
  final routes = <String, Handler>{};
  final requests = <http.Request>[];
  bool offline = false;

  late final client = MockClient((request) async {
    requests.add(request);
    if (offline) throw http.ClientException('offline');
    final handler = routes['${request.method} ${request.url.path}'];
    final result = handler == null ? Reply.error(404, 'not_found') : handler(request);
    if (result is Future) return _response(await result);
    return _response(result);
  });

  static http.Response _response(Object? result) {
    if (result is RawReply) return http.Response.bytes(result.body, 200, headers: result.headers);
    final reply = result is Reply ? result : Reply(200, result);
    return http.Response(reply.body == null ? '' : jsonEncode(reply.body), reply.status,
        headers: {'content-type': 'application/json; charset=utf-8'});
  }

  void on(String method, String path, Handler handler) => routes['$method $path'] = handler;

  /// Requests to a path, optionally of one method
  List<http.Request> calls(String path, [String? method]) =>
      [for (final r in requests) if (r.url.path == path && (method == null || r.method == method)) r];

  /// JSON body of the last request to a path
  Map<String, dynamic> lastBody(String path, [String? method]) =>
      jsonDecode(calls(path, method).last.body) as Map<String, dynamic>;
}

String iso(DateTime value) => value.toUtc().toIso8601String();

DateTime ago(Duration duration) => DateTime.now().subtract(duration);

Map<String, dynamic> userJson({int id = 1, bool admin = true, String? locale = 'it'}) =>
    {'id': id, 'email': 'anna@example.com', 'name': 'Anna', 'isAdmin': admin, 'locale': locale};

Map<String, dynamic> positionJson({
  Duration age = const Duration(minutes: 2),
  double? lat = 45.07,
  double? lon = 7.68,
  int status = 0,
  bool stale = false,
  int events = 0,
  bool full = true,
}) =>
    {
      'time': iso(ago(age)),
      'lat': lat,
      'lon': lon,
      'speed': 48,
      'status': status,
      'stale': stale,
      'events': events,
      if (full) ...{
        'altitude': 240,
        'pressure': 990.5,
        'temperature': 21.5,
        'voltage': 11.5,
        'satellites': 9,
        'signal': -80,
      },
      if (lat == null) ...{'cell_lat': 45.08, 'cell_lon': 7.69, 'cell_accuracy': 900},
    };

Map<String, dynamic> ownerDevice({int? liveUntil, int? pausedUntil, bool registered = true, bool connected = true}) => {
      'id': 1,
      'imei': '863820040182648',
      'name': 'Panda',
      'color': '#E53935',
      'role': 'owner',
      'model': 'A7670E',
      'manufacturer': 'SIMCOM',
      'firmware': '1.2.0',
      'registeredAt': registered ? iso(ago(const Duration(days: 30))) : null,
      'lastSeenAt': iso(ago(const Duration(minutes: 1))),
      'connected': connected,
      'lastPosition': positionJson(events: 3),
      'liveUntil': liveUntil,
      'antitheftPausedUntil': pausedUntil,
    };

Map<String, dynamic> viewerDevice({DateTime? expires}) => {
      'id': 2,
      'name': 'Golf',
      'color': '#43A047',
      'role': 'viewer',
      'ownerName': 'Mario',
      'shareExpiresAt': expires == null ? null : iso(expires),
      'lastSeenAt': iso(ago(const Duration(hours: 3))),
      'connected': false,
      'lastPosition': positionJson(lat: null, lon: null, status: 2, stale: true, full: false),
    };

Map<String, dynamic> notificationJson(int id, String kind, {bool read = false, int deviceId = 1, String? area}) => {
      'id': id,
      'deviceId': deviceId,
      'kind': kind,
      'data': {'device': deviceId == 1 ? 'Panda' : 'Golf', 'area': area, 'time': iso(ago(const Duration(minutes: 5)))},
      'createdAt': iso(ago(const Duration(minutes: 5))),
      'readAt': read ? iso(ago(const Duration(minutes: 1))) : null,
    };

/// Backend of a logged user with an owned and a shared device
FakeBackend fullBackend({String stage = 'full', bool admin = true, String? locale = 'it'}) {
  final b = FakeBackend();
  b.on('GET', '/api/config', (_) => {'appName': 'Tracker', 'simBudgetMb': 200});
  b.on('GET', '/api/auth/session', (_) => {'stage': stage, 'user': userJson(admin: admin, locale: locale)});
  b.on('PATCH', '/api/account', (_) => {'ok': true});
  b.on('POST', '/api/auth/logout', (_) => {'ok': true});
  b.on('GET', '/api/devices', (_) => [ownerDevice(), viewerDevice(expires: DateTime.now().add(const Duration(hours: 5)))]);
  b.on('GET', '/api/devices/1', (_) => ownerDevice());
  b.on('GET', '/api/devices/2', (_) => viewerDevice());
  b.on('GET', '/api/notifications', (_) => {
        'notifications': [
          notificationJson(1, 'tilt'),
          notificationJson(2, 'geofence_enter', deviceId: 2, area: 'Casa'),
          notificationJson(3, 'geofence_exit', deviceId: 2, area: 'Casa', read: true),
        ],
        'unread': 2,
      });
  b.on('POST', '/api/notifications/read', (_) => {'ok': true});
  b.on('GET', '/api/devices/1/positions', (_) => {
        'positions': [
          positionJson(age: const Duration(minutes: 30), lat: 45.06, events: 1),
          positionJson(age: const Duration(minutes: 20), lat: 45.065, status: 1),
          positionJson(age: const Duration(minutes: 10), lat: null, lon: null, stale: true),
          positionJson(age: const Duration(minutes: 5)),
        ],
        'truncated': true,
      });
  b.on('GET', '/api/devices/2/positions', (_) => {'positions': [], 'truncated': false});
  b.on('GET', '/api/devices/1/shares', (_) => [
        {'userId': 5, 'name': 'Luca', 'expiresAt': null},
        {'userId': 6, 'name': 'Sara', 'expiresAt': iso(DateTime.now().add(const Duration(days: 2)))},
      ]);
  b.on('GET', '/api/friends', (_) => {
        'code': 'ABCDE12345',
        'friends': [
          {'id': 5, 'name': 'Luca', 'since': iso(ago(const Duration(days: 40)))},
          {'id': 7, 'name': 'Mario', 'since': iso(ago(const Duration(days: 3)))},
        ],
      });
  for (final id in [1, 2]) {
    b.on('GET', '/api/devices/$id/geofences', (_) => [
          {'id': 10, 'deviceId': id, 'name': 'Casa', 'lat': 45.07, 'lon': 7.68, 'radius': 500, 'notifyEnter': true, 'notifyExit': true, 'inside': true},
          {'id': 11, 'deviceId': id, 'name': 'Lavoro', 'lat': 45.1, 'lon': 7.7, 'radius': 12000, 'notifyEnter': false, 'notifyExit': false, 'inside': false},
        ]);
  }
  b.on('GET', '/api/devices/1/notification-settings', (_) => {
        'kinds': ['tilt', 'power_lost'],
        'available': ['motion', 'tilt', 'power_lost', 'low_battery', 'offline', 'online'],
      });
  b.on('PUT', '/api/devices/1/notification-settings', (_) => {'ok': true});
  b.on('GET', '/api/devices/1/alarm-followup', (_) => {'repeat': true, 'motion': false, 'contactId': null});
  b.on('GET', '/api/devices/1/quiet-places', (_) => {'places': [], 'lastSilence': null});
  b.on('POST', '/api/devices/1/commands', (_) => {'id': 1});
  b.on('GET', '/api/devices/1/drivers', (_) => {
        'drivers': [
          {'id': 1, 'name': 'Anna'},
          {'id': 5, 'name': 'Luca'},
        ],
      });
  return b;
}

/// Device of the user that shares the position of a phone
Map<String, dynamic> phoneDevice({int id = 3, bool owner = true, bool connected = true}) => {
      'id': id,
      'kind': 'phone',
      'imei': '',
      'name': 'Pixel',
      'color': '#43A047',
      'role': owner ? 'owner' : 'viewer',
      if (!owner) 'ownerName': 'Mario',
      'model': 'phone',
      'registeredAt': iso(ago(const Duration(days: 1))),
      'lastSeenAt': iso(ago(const Duration(minutes: 1))),
      'connected': connected,
      'lastPosition': {...positionJson(status: 1, full: false), 'accuracy': 14, 'altitude': 230},
    };

/// Vehicle without a tracker, fed by the phone of the owner
Map<String, dynamic> vehicleDevice({int id = 4, bool connected = false}) => {
      'id': id,
      'kind': 'vehicle',
      'imei': '',
      'name': 'Punto',
      'color': '#FFB300',
      'role': 'owner',
      'model': 'vehicle',
      'registeredAt': iso(ago(const Duration(days: 1))),
      'lastSeenAt': iso(ago(const Duration(hours: 2))),
      'connected': connected,
      'lastPosition': {...positionJson(status: 1, full: false, age: const Duration(hours: 2)), 'accuracy': 9, 'altitude': 230},
    };

/// Background service of the phone in the test isolate: the real uploader on the fake
/// backend; the test grants or refuses the permissions and pushes the fixes
class FakePhoneService implements PhoneService {
  FakePhoneService(this._client, {this.supported = true});

  final http.Client _client;
  @override
  final bool supported;
  String? refuse;
  bool always = false;
  int? battery = 80;
  Duration uploadEvery = Duration.zero;
  Duration? keepAlive;
  Duration leaveAfter = const Duration(minutes: 2);
  final fixes = StreamController<Fix>.broadcast();
  final _status = StreamController<PhoneStatus>.broadcast();
  final titles = <String>[];
  PhoneConfig? stored;
  PhoneUploader? uploader;

  @override
  Future<String?> requestPermissions() async => refuse;

  @override
  Future<bool> backgroundAllowed() async => always;

  @override
  Future<bool> requestBackground() async => always = true;

  @override
  Future<bool> start(PhoneConfig config, {required Map<String, String> labels}) async {
    uploader?.stop();
    stored = config;
    titles.add(labels['title']!);
    uploader = PhoneUploader(config, fixes.stream,
        client: _client, uploadEvery: uploadEvery, keepAlive: keepAlive, leaveAfter: leaveAfter, battery: () async => battery, onStatus: (status) {
      // The service stops by itself, like on the phone
      if (status.gone) {
        stored = null;
        uploader = null;
      }
      _status.add(status);
    })
      ..start();
    return true;
  }

  @override
  Future<void> stop() async {
    uploader?.stop();
    uploader = null;
    stored = null;
  }

  @override
  Future<bool> running() async => uploader != null;

  @override
  Future<PhoneConfig?> config() async => stored;

  @override
  Stream<PhoneStatus> get status => _status.stream;

  @override
  void refresh() {
    if (uploader case final uploader?) _status.add(uploader.status);
  }

  @override
  void pause(Duration? duration) => uploader?.pause(duration);

  @override
  void drive(int? vehicleId) {
    uploader?.drive(vehicleId);
    if (stored case final config?) stored = config.withChoices(vehicle: vehicleId, car: config.carVehicleId, bluetooth: config.bluetoothVehicles);
  }

  @override
  void carVehicle(int? vehicleId) {
    uploader?.carVehicle(vehicleId);
    if (stored case final config?) stored = config.withChoices(vehicle: config.vehicleId, car: vehicleId, bluetooth: config.bluetoothVehicles);
  }

  @override
  void linkBluetooth(Map<String, int> vehicles) {
    uploader?.linkBluetooth(vehicles);
    if (stored case final config?) stored = config.withChoices(vehicle: config.vehicleId, car: config.carVehicleId, bluetooth: vehicles);
  }

  @override
  void onlyInCar(bool value) {
    uploader?.carOnly(value);
    if (stored case final config?) {
      stored = config.withChoices(vehicle: config.vehicleId, car: config.carVehicleId, bluetooth: config.bluetoothVehicles, onlyInCar: value);
    }
  }

  /// "Nearby devices" granted, and the devices paired with the phone
  bool bluetoothGranted = true;
  List<PairedDevice> paired = const [];

  @override
  Future<bool> requestBluetooth() async => bluetoothGranted;

  @override
  Future<List<PairedDevice>> pairedDevices() async => paired;

  /// Android Auto connected or not, as the background service hears it
  void car(bool connected) => uploader?.car(connected);

  /// The Bluetooth addresses connected, as the background service hears them
  void bluetooth(Set<String> connected) => uploader?.bluetooth(connected);

  void emit({double lat = 45.07, double lon = 7.68, double accuracy = 8, double? speed = 30, DateTime? time}) =>
      fixes.add((time: time ?? DateTime.now(), lat: lat, lon: lon, accuracy: accuracy, speed: speed, altitude: 240));
}

/// Tiles without network
class TestTiles extends TileProvider {
  TestTiles(Map<String, String> headers) : super(headers: headers);

  static final _png = Uint8List.fromList(base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='));

  /// Tiles asked by the maps: address and headers
  static final requests = <({String url, Map<String, String> headers})>[];

  @override
  ImageProvider getImage(TileCoordinates coordinates, TileLayer options) {
    requests.add((url: getTileUrl(coordinates, options), headers: {...headers}));
    return MemoryImage(_png);
  }
}

class MemoryTokenStore extends TokenStore {
  MemoryTokenStore([this.value]);

  String? value;

  @override
  Future<String?> read() async => value;

  @override
  Future<void> write(String? token) async => value = token;

  /// Sessions closed while offline
  String? ended;

  @override
  Future<String?> readEnded() async => ended;

  @override
  Future<void> writeEnded(String? json) async => ended = json;
}

/// Browser of the login at the provider: the test decides the return of each opening
/// (Android) or puts the return in the address of the page (web, [pendingReturn]).
/// The verifier survives like the sessionStorage of the tab when shared by two apps.
class FakeLoginBrowser extends LoginBrowser {
  final opened = <Uri>[];
  Uri? pendingReturn;
  String? verifier;

  /// Return of the next openings; null: the user closed the tab (or the page left, on the web)
  Uri? Function(Uri url) answer = (_) => Uri.parse('cartracking://auth?login_code=c1');

  @override
  Future<Uri?> open(Uri url) async {
    opened.add(url);
    return answer(url);
  }

  @override
  Uri? takeReturn() {
    final back = pendingReturn;
    pendingReturn = null;
    return back;
  }

  @override
  void saveVerifier(String value) => verifier = value;

  @override
  String? takeVerifier() {
    final value = verifier;
    verifier = null;
    return value;
  }
}

class FakeSink implements WebSocketSink {
  final sent = <Map<String, dynamic>>[];
  bool closed = false;

  @override
  void add(dynamic data) => sent.add(jsonDecode(data as String) as Map<String, dynamic>);

  @override
  Future<void> close([int? closeCode, String? closeReason]) async => closed = true;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// WebSocket of the realtime channel: the test pushes the events of the server
class FakeSocket implements WebSocketChannel {
  FakeSocket(this.uri, this.headers);

  final Uri uri;
  final Map<String, String> headers;
  final _incoming = StreamController<dynamic>();
  final _sink = FakeSink();

  List<Map<String, dynamic>> get sent => _sink.sent;
  bool get closed => _sink.closed;

  void emit(Map<String, dynamic> event) => _incoming.add(jsonEncode(event));
  void emitRaw(Object data) => _incoming.add(data);
  void fail() => _incoming.addError(Exception('broken'));

  /// Closed by the server, with its code (4001: the session ended)
  Future<void> drop([int? code]) {
    closeCode = code;
    return _incoming.close();
  }

  @override
  int? closeCode;

  @override
  Stream<dynamic> get stream => _incoming.stream;

  @override
  WebSocketSink get sink => _sink;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Future<void> initFormats() async {
  for (final language in supportedLanguages) {
    await initializeDateFormatting(language);
  }
  BaseMap.tileProvider = TestTiles.new;
  TestTiles.requests.clear();
}

/// Phone or browser receiving push notifications: the test taps them and changes the token
class FakePushDevice implements PushDevice {
  FakePushDevice({this.onByDefault = true, this.available = true});

  @override
  final bool onByDefault;
  bool available;

  /// The user (or the system) refuses the permission
  bool refuse = false;
  bool failing = false;
  int subscriptions = 0;
  int unsubscriptions = 0;
  final _opened = StreamController<String>.broadcast();
  final _changed = StreamController<void>.broadcast();

  final _calls = StreamController<CarAlarmCall>.broadcast();

  /// Car alarms silenced, the alarm screen over the lock screen, permission asked
  final silenced = <int>[];
  final overLock = <bool>[];
  int fullScreenAsked = 0;

  void tap(String route) => _opened.add(route);
  void newToken() => _changed.add(null);
  void call(CarAlarmCall call) => _calls.add(call);

  @override
  bool supported(ServerConfig config) => available;

  @override
  Future<Map<String, dynamic>?> subscribe(ServerConfig config, String language) async {
    if (failing) throw StateError('no service');
    if (refuse) return null;
    subscriptions++;
    return {'kind': 'fcm', 'token': 'token-$subscriptions', 'key': 'k', 'locale': language};
  }

  @override
  Future<void> unsubscribe() async => unsubscriptions++;

  @override
  Stream<String> get opened => _opened.stream;

  @override
  Stream<void> get changed => _changed.stream;

  @override
  Stream<CarAlarmCall> get calls => _calls.stream;

  @override
  Future<void> silenceCarAlarm(CarAlarmCall call) async => silenced.add(call.deviceId);

  @override
  Future<void> overLockScreen(bool on) async => overLock.add(on);

  @override
  bool get fullScreenAlarms => available;

  @override
  Future<void> allowFullScreen() async => fullScreenAsked++;
}

/// The whole app on a fake backend
class TestApp {
  TestApp(this.backend,
      {bool web = true, String server = 'https://tracking.test', Locale locale = const Locale('it'), String? token, FakeLoginBrowser? browser, this.lock, this.pushDevice, this.carWidget})
      : store = MemoryTokenStore(token),
        browser = browser ?? FakeLoginBrowser() {
    api = ApiClient(web ? 'https://tracking.test' : server, token, client: backend.client, store: store, web: web);
    live = LiveChannel(api, connector: (uri, headers) {
      final socket = FakeSocket(uri, headers);
      sockets.add(socket);
      return socket;
    });
    session = Session(api, live, browser: this.browser, deviceLocale: locale);
    phoneService = FakePhoneService(backend.client, supported: !web);
    phone = PhoneTracker(api, session, phoneService);
    if (pushDevice != null) push = PushNotifications(api, pushDevice!)..attach(session);
  }

  final FakeBackend backend;
  final MemoryTokenStore store;
  final FakeLoginBrowser browser;

  /// Lock of the Android app, loaded by [start]
  final AppLock? lock;

  /// Push notifications of the device, none without
  final FakePushDevice? pushDevice;

  /// Widget of the home screen of Android, none without
  final FakeCarWidget? carWidget;
  PushNotifications? push;
  final sockets = <FakeSocket>[];
  late final ApiClient api;
  late final LiveChannel live;
  late final Session session;
  late final FakePhoneService phoneService;
  late final PhoneTracker phone;

  /// Files saved by the app (exports)
  final saved = <({String name, String mimeType, Uint8List bytes})>[];

  /// What the user chooses when asked for a document, and from where; null: cancelled
  Uint8List? picked;
  final sources = <DocumentSource>[];
  bool pickFails = false;

  /// Links opened in other apps; false: nothing can open them
  final opened = <Uri>[];
  bool canOpen = true;

  /// Version of the app and whether it's the Android app (updates from the releases)
  AppBuild appBuild = (version: '1.0.0', updatable: false);

  FakeSocket get socket => sockets.last;

  Future<void> start(WidgetTester tester, {Size size = const Size(420, 900), Map<String, Object> prefs = const {}}) async {
    SharedPreferences.setMockInitialValues(prefs);
    tester.view.physicalSize = size * 2;
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);
    addTearDown(live.stop);
    addTearDown(phone.dispose);
    // Clipboard of the platform
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async => null);
    await session.load();
    await lock?.load();
    if (lock != null) addTearDown(lock!.dispose);
    await tester.pumpWidget(ProviderScope(
      retry: retryNetwork,
      overrides: [
        apiProvider.overrideWithValue(api),
        liveProvider.overrideWithValue(live),
        sessionProvider.overrideWithValue(session),
        phoneTrackerProvider.overrideWithValue(phone),
        appLockProvider.overrideWithValue(lock),
        pushProvider.overrideWithValue(push),
        fileSaverProvider.overrideWithValue((name, mimeType, bytes) async => saved.add((name: name, mimeType: mimeType, bytes: bytes))),
        documentPickerProvider.overrideWithValue((source) async {
          sources.add(source);
          if (pickFails) throw PlatformException(code: 'camera_access_denied');
          return picked;
        }),
        appBuildProvider.overrideWithValue(appBuild),
        carWidgetHostProvider.overrideWithValue(carWidget == null ? null : (update: carWidget!.update, takeRoute: carWidget!.takeRoute)),
        urlOpenerProvider.overrideWithValue((uri) async {
          opened.add(uri);
          return canOpen;
        }),
      ],
      child: CarTrackingApp(session: session, lock: lock, push: pushDevice),
    ));
    if (push != null) addTearDown(push!.detach);
    await settle(tester);
  }

  void go(WidgetTester tester, String location) => GoRouter.of(tester.element(find.byType(Scaffold).first)).go(location);
}

/// Frames for the network answers and the animations (spinners never settle)
Future<void> settle(WidgetTester tester, [int frames = 12]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

/// Scrolls the innermost vertical list until the widget is built and visible
Future<void> reveal(WidgetTester tester, Finder finder) async {
  if (finder.evaluate().isEmpty) {
    final lists = find.byWidgetPredicate((w) => w is Scrollable && w.axisDirection == AxisDirection.down);
    try {
      await tester.scrollUntilVisible(finder, 250, scrollable: lists.last, maxScrolls: 60);
    } on StateError {
      await tester.scrollUntilVisible(finder, -250, scrollable: lists.last, maxScrolls: 120);
    }
  }
  // Scrolls only when needed (the explicit policy would also move the tab pages)
  final element = tester.element(finder.first);
  await Scrollable.ensureVisible(element, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd);
  await Scrollable.ensureVisible(element, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart);
  await settle(tester, 3);
}

Future<void> tapAndSettle(WidgetTester tester, Finder finder, [int frames = 12]) async {
  await reveal(tester, finder);
  await tester.tap(finder.first);
  await settle(tester, frames);
}

/// Snackbars expire: the next one can be found alone
Future<void> clearSnackbars(WidgetTester tester) async {
  ScaffoldMessenger.of(tester.element(find.byType(Scaffold).first)).clearSnackBars();
  await settle(tester, 4);
}

/// Widget of the home screen: the states written by the app, the page asked by a tap
class FakeCarWidget {
  final states = <CarWidgetState?>[];
  String? route;

  Future<void> update(CarWidgetState? state) async => states.add(state);

  Future<String?> takeRoute() async {
    final value = route;
    route = null;
    return value;
  }
}
