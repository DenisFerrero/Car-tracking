import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/api.dart';
import '../core/car_widget.dart';
import '../core/format.dart';
import '../core/models.dart';
import '../core/providers.dart';
import 'dashboards/sharing.dart';
import 'notifications.dart' show notificationTarget;

/// Shell of the platform: navigation bar (rail on wide screens), realtime toasts for
/// the notifications, devices granted or revoked, push registration on Android.
class HomeShell extends ConsumerStatefulWidget {
  const HomeShell({super.key, required this.shell});

  final StatefulNavigationShell shell;

  @override
  ConsumerState<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends ConsumerState<HomeShell> {
  StreamSubscription<Map<String, dynamic>>? _events;
  AppLifecycleListener? _lifecycle;
  Timer? _widgetSync;
  /// The car of the widget told to the server (-1: not yet)
  int? _widgetOnServer = -1;

  @override
  void initState() {
    super.initState();
    _events = ref.read(liveProvider).events.listen(_onEvent);
    _checkAppUpdate();
    // The widget of the home screen: the page of its car when tapped, its state written now,
    // when the app comes back and when it goes away (a parking changed)
    if (ref.read(carWidgetHostProvider) != null) {
      _lifecycle = AppLifecycleListener(onHide: () => _scheduleWidget(Duration.zero), onResume: () {
        _openWidgetRoute();
        _scheduleWidget(Duration.zero);
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _openWidgetRoute();
        _scheduleWidget(Duration.zero);
      });
    }
  }

  Future<void> _openWidgetRoute() async {
    final route = await ref.read(carWidgetHostProvider)!.takeRoute();
    if (route != null && mounted) context.go(route);
  }

  /// The state of the car of the widget written again, at most every few seconds (a live
  /// car sends a position every 5 seconds)
  void _scheduleWidget([Duration delay = const Duration(seconds: 10)]) {
    if (_widgetSync?.isActive ?? false) return;
    _widgetSync = Timer(delay, () => _syncWidget().ignore());
  }

  Future<void> _syncWidget() async {
    final host = ref.read(carWidgetHostProvider)!;
    final id = await ref.read(carWidgetDeviceProvider.future);
    final api = ref.read(apiProvider);
    // The server sends a silent push to this phone when the car changes (the app closed)
    if (id != _widgetOnServer) {
      try {
        await api.put('/api/account/push/widget', {'deviceId': id});
        _widgetOnServer = id;
      } on ApiException {
        // No push notifications on this phone: the widget follows the app only
      }
    }
    if (id == null) return host.update(null);
    if (!mounted) return;
    try {
      // The car gone (removed, share ended): null, the widget asks to choose another one
      final state = await readCarWidget(api, context.l10n, id);
      // Logged out meanwhile: the widget was cleared
      if (!mounted) return;
      await host.update(state);
    } on ApiException {
      // Offline: the widget keeps what it shows, with the time of its last update
    }
  }

  /// Android app older than the latest release: a banner to download it, once per version. Never a
  /// pre-release: who wants them gets them from the stores
  Future<void> _checkAppUpdate() async {
    final build = ref.read(appBuildProvider);
    if (!build.updatable) return;
    final Map<String, dynamic>? release;
    try {
      release = (await ref.read(apiProvider).get('/api/app/release') as Map<String, dynamic>)['release'] as Map<String, dynamic>?;
    } on ApiException {
      return;
    }
    if (release == null) return;
    final version = release['version'] as String;
    if (isPrerelease(version) || !isNewerVersion(version, build.version)) return;
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getString('appUpdateDismissed') == version || !mounted) return;
    final l = context.l10n;
    final messenger = ScaffoldMessenger.of(context);
    messenger.showMaterialBanner(MaterialBanner(
      key: const Key('appUpdate'),
      leading: const Icon(Icons.system_update),
      content: Text(l.appUpdateAvailable(version)),
      actions: [
        TextButton(
          onPressed: () {
            prefs.setString('appUpdateDismissed', version).ignore();
            messenger.hideCurrentMaterialBanner();
          },
          child: Text(l.later),
        ),
        FilledButton(
          key: const Key('appUpdateDownload'),
          onPressed: () {
            messenger.hideCurrentMaterialBanner();
            openLink(context, ref, Uri.parse(release!['apkUrl'] as String));
          },
          child: Text(l.download),
        ),
      ],
    ));
  }

  void _onEvent(Map<String, dynamic> event) {
    if (!mounted) return;
    // Anything about the car of the widget
    if (_lifecycle != null &&
        (event['deviceId'] == null || event['deviceId'] == ref.read(carWidgetDeviceProvider).value) &&
        const {'position', 'device', 'car_alarm', 'incident', 'resync', 'access'}.contains(event['type'])) {
      _scheduleWidget();
    }
    switch (event['type']) {
      case 'notification':
        final notification = AppNotification.fromJson(event['notification'] as Map<String, dynamic>);
        ref.invalidate(notificationsProvider);
        final text = notificationText(context.l10n, notification.kind, notification.data);
        ScaffoldMessenger.of(context)
          ..removeCurrentSnackBar()
          ..showSnackBar(
            SnackBar(
              content: Text('${text.title} · ${text.body}'),
              // Gone by itself like the other messages: with an action it would stay, even after the logout
              persist: false,
              action: SnackBarAction(
                label: context.l10n.open,
                onPressed: () => context.go(notificationTarget(notification, owner: false)),
              ),
            ),
          );
      case 'access':
        // Share granted, revoked or ended: the device screen closes by itself
        ref.invalidate(devicesProvider);
        final id = event['deviceId'] as int;
        ref.invalidate(deviceProvider(id));
        if (event['revoked'] == true) {
          final device = ref.read(devicesProvider).value?.where((item) => item.id == id).firstOrNull;
          final location = GoRouterState.of(context).uri.path;
          if (location.startsWith('/devices/$id')) context.go('/devices');
          showMessage(context, context.l10n.accessRevoked(device?.name ?? ''));
        }
      case 'dashboardShare':
        // A dashboard layout sent by a friend: used or declined in the dashboards
        ref.invalidate(sharedDashboardsProvider);
        ScaffoldMessenger.of(context)
          ..removeCurrentSnackBar()
          ..showSnackBar(SnackBar(
            content: Text(context.l10n.dashboardReceived(event['name'] as String, event['dashboard'] as String)),
            persist: false,
            action: SnackBarAction(label: context.l10n.open, onPressed: () => context.go('/dashboards')),
          ));
      case 'registered' || 'device':
        ref.invalidate(devicesProvider);
      case 'resync':
        // The realtime channel back after an interruption: what came meanwhile
        ref.invalidate(devicesProvider);
        ref.invalidate(deviceProvider);
        ref.invalidate(notificationsProvider);
      case 'car_alarm' || 'incident' || 'theft':
        // The list and the detail: its alarms of the last 30 days in the settings
        ref.invalidate(devicesProvider);
        ref.invalidate(deviceProvider(event['deviceId'] as int));
      case 'friends':
        ref.invalidate(friendsProvider);
        // A request received, or a request of the user accepted (the screen of the friends
        // has its own messages)
        final name = event['name'] as String?;
        if (name == null || GoRouterState.of(context).uri.path.startsWith('/account/friends')) return;
        if (event['request'] == true) {
          ScaffoldMessenger.of(context)
            ..removeCurrentSnackBar()
            ..showSnackBar(SnackBar(
              content: Text(context.l10n.friendRequestReceived(name)),
              persist: false,
              action: SnackBarAction(label: context.l10n.open, onPressed: () => context.go('/account/friends')),
            ));
        } else if (event['added'] == true) {
          showMessage(context, context.l10n.friendAddedYou(name));
        }
    }
  }

  @override
  void dispose() {
    _events?.cancel();
    _lifecycle?.dispose();
    _widgetSync?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final destinations = [
      (icon: Icons.map_outlined, selected: Icons.map, label: l.navMap),
      (icon: Icons.directions_car_outlined, selected: Icons.directions_car, label: l.navDevices),
      (icon: Icons.dashboard_outlined, selected: Icons.dashboard, label: l.navDashboards),
      (icon: Icons.notifications_outlined, selected: Icons.notifications, label: l.navNotifications),
      (icon: Icons.person_outline, selected: Icons.person, label: l.navAccount),
    ];
    // Another car chosen for the widget
    if (_lifecycle != null) ref.listen(carWidgetDeviceProvider, (_, _) => _scheduleWidget(Duration.zero));
    final unread = ref.watch(notificationsProvider).value?.unread ?? 0;
    final wide = MediaQuery.sizeOf(context).width >= 840;

    Widget icon(int index, bool selected) {
      final item = destinations[index];
      final widget = Icon(selected ? item.selected : item.icon);
      return index == 3 && unread > 0 ? Badge(label: Text('$unread'), child: widget) : widget;
    }

    void select(int index) => widget.shell.goBranch(index, initialLocation: index == widget.shell.currentIndex);

    if (wide) {
      return Scaffold(
        body: Row(
          children: [
            NavigationRail(
              selectedIndex: widget.shell.currentIndex,
              onDestinationSelected: select,
              labelType: NavigationRailLabelType.all,
              destinations: [
                for (var i = 0; i < destinations.length; i++)
                  NavigationRailDestination(
                    icon: icon(i, false),
                    selectedIcon: icon(i, true),
                    label: Text(destinations[i].label),
                  ),
              ],
            ),
            const VerticalDivider(width: 1),
            Expanded(child: widget.shell),
          ],
        ),
      );
    }
    return Scaffold(
      body: widget.shell,
      bottomNavigationBar: NavigationBar(
        selectedIndex: widget.shell.currentIndex,
        onDestinationSelected: select,
        destinations: [
          for (var i = 0; i < destinations.length; i++)
            NavigationDestination(icon: icon(i, false), selectedIcon: icon(i, true), label: destinations[i].label),
        ],
      ),
    );
  }
}
