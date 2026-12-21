import 'package:flutter/services.dart';

/// What the widget of the home screen shows: the car, a line on where it is, a line on its
/// parking or the last update, an alarm; [route] is the page of the app opened by a tap.
/// Null: no car chosen, the widget asks to open the app.
typedef CarWidgetState = ({String name, String status, String detail, bool alarm, String route});

const _channel = MethodChannel('car_tracking/car_widget');

/// Writes the state and redraws the widgets on the home screen (none placed: only saved)
Future<void> updateCarWidget(CarWidgetState? state) => _channel.invokeMethod<void>('update', state == null
    ? null
    : {'name': state.name, 'status': state.status, 'detail': state.detail, 'alarm': state.alarm, 'route': state.route});

/// The page asked by a tap on the widget, once (null: none)
Future<String?> takeCarWidgetRoute() => _channel.invokeMethod<String>('takeRoute');
