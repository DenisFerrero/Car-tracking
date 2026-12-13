import 'dart:async';

import 'package:flutter/material.dart';

import '../core/format.dart';
import '../core/push.dart';
import '../core/session.dart';
import '../theme.dart';

/// How long the alarm screen stays: as long as the siren of the notification
const carAlarmRingTime = Duration(minutes: 2);

/// Car alarm of a vehicle of the owner, like a call: full screen above the whole app and its
/// lock (and above the lock screen of the phone while it's open), with the siren of its
/// notification. It closes with the end of the alarm, after the siren, or by the user:
/// "Silence" stops the siren, "Follow live" also opens the live map with the live tracking
/// on (the app asks its lock first). No position here: it would show where the car is
/// without unlocking the phone.
class CarAlarmLayer extends StatefulWidget {
  const CarAlarmLayer({super.key, required this.push, required this.session, required this.onOpen, required this.child});

  final PushDevice push;
  final Session session;

  /// Opens a page of the app
  final void Function(String route) onOpen;
  final Widget child;

  @override
  State<CarAlarmLayer> createState() => _CarAlarmLayerState();
}

class _CarAlarmLayerState extends State<CarAlarmLayer> {
  CarAlarmCall? _call;
  Timer? _timeout;
  StreamSubscription<CarAlarmCall>? _calls;
  StreamSubscription<Map<String, dynamic>>? _events;

  @override
  void initState() {
    super.initState();
    _calls = widget.push.calls.listen(_show);
    // The end of the alarm closes it, on every phone of the owner
    _events = widget.session.live.events.listen((event) {
      if (event['type'] == 'car_alarm' && event['since'] == null && event['deviceId'] == _call?.deviceId) _close();
    });
  }

  @override
  void dispose() {
    _timeout?.cancel();
    _calls?.cancel();
    _events?.cancel();
    super.dispose();
  }

  void _show(CarAlarmCall call) {
    _timeout?.cancel();
    _timeout = Timer(carAlarmRingTime, _close);
    setState(() => _call = call);
    widget.push.overLockScreen(true);
  }

  void _close() {
    _timeout?.cancel();
    if (_call == null || !mounted) return;
    setState(() => _call = null);
    widget.push.overLockScreen(false);
  }

  Future<void> _silence() async {
    final call = _call!;
    _close();
    await widget.push.silenceCarAlarm(call);
  }

  Future<void> _follow() async {
    final call = _call!;
    await _silence();
    widget.onOpen(call.route);
    try {
      await widget.session.api.post('/api/devices/${call.deviceId}/commands', {'type': 'live', 'seconds': 1800});
    } catch (_) {
      // The live map shows the points anyway, the command can be sent from there
    }
  }

  @override
  Widget build(BuildContext context) {
    final call = _call;
    return Stack(children: [
      ExcludeSemantics(excluding: call != null, child: widget.child),
      if (call != null) Positioned.fill(child: _AlarmPage(call: call, onSilence: _silence, onFollow: _follow)),
    ]);
  }
}

class _AlarmPage extends StatelessWidget {
  const _AlarmPage({required this.call, required this.onSilence, required this.onFollow});

  final CarAlarmCall call;
  final VoidCallback onSilence;
  final VoidCallback onFollow;

  @override
  Widget build(BuildContext context) {
    final l = context.l10n;
    final text = Theme.of(context).textTheme;
    return Material(
      key: const Key('carAlarmScreen'),
      color: petrolDeep,
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(children: [
            const Spacer(),
            const _Siren(),
            const SizedBox(height: 32),
            Text(call.title, textAlign: TextAlign.center, style: text.headlineSmall?.copyWith(color: Colors.white, fontWeight: FontWeight.w700)),
            const SizedBox(height: 12),
            Text(call.body, textAlign: TextAlign.center, style: text.titleMedium?.copyWith(color: Colors.white70)),
            const Spacer(),
            SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                key: const Key('carAlarmFollow'),
                onPressed: onFollow,
                icon: const Icon(Icons.my_location),
                label: Text(l.carAlarmFollow),
              ),
            ),
            const SizedBox(height: 12),
            SizedBox(
              width: double.infinity,
              child: OutlinedButton.icon(
                key: const Key('carAlarmSilence'),
                style: OutlinedButton.styleFrom(foregroundColor: Colors.white, side: const BorderSide(color: Colors.white54)),
                onPressed: onSilence,
                icon: const Icon(Icons.volume_off),
                label: Text(l.carAlarmSilence),
              ),
            ),
          ]),
        ),
      ),
    );
  }
}

/// The siren icon, pulsing
class _Siren extends StatefulWidget {
  const _Siren();

  @override
  State<_Siren> createState() => _SirenState();
}

class _SirenState extends State<_Siren> with SingleTickerProviderStateMixin {
  late final _pulse = AnimationController(vsync: this, duration: const Duration(milliseconds: 800))..repeat(reverse: true);

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ScaleTransition(
      scale: Tween(begin: 0.9, end: 1.1).animate(_pulse),
      child: Container(
        padding: const EdgeInsets.all(28),
        decoration: BoxDecoration(color: Colors.red.shade700, shape: BoxShape.circle),
        child: const Icon(Icons.campaign, size: 72, color: Colors.white),
      ),
    );
  }
}
