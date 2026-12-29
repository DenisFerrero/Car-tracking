import 'dart:math' as math;

import 'package:car_tracking/core/models.dart';
import 'package:car_tracking/screens/add_device.dart';
import 'package:car_tracking/screens/dashboards/catalog.dart';
import 'package:car_tracking/screens/dashboards/widget_card.dart';
import 'package:car_tracking/theme.dart';
import 'package:car_tracking/widgets/base_map.dart';
import 'package:car_tracking/widgets/charts.dart';
import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

/// Contrast of WCAG 2
double contrast(Color a, Color b) {
  final (x, y) = (a.computeLuminance(), b.computeLuminance());
  return (math.max(x, y) + 0.05) / (math.min(x, y) + 0.05);
}

/// Color of the text of a button of the bar, as drawn
Color? drawnColor(WidgetTester tester, String text) =>
    tester.renderObject<RenderParagraph>(find.descendant(of: find.text(text), matching: find.byType(RichText))).text.style?.color;

void main() {
  setUpAll(initFormats);

  test('colors of states and charts readable on the surfaces of both themes', () {
    for (final (brightness, c) in [(Brightness.light, AppColors.light), (Brightness.dark, AppColors.dark)]) {
      final scheme = buildTheme(brightness).colorScheme;
      for (final surface in [scheme.surface, scheme.surfaceContainer]) {
        for (final color in [c.good, c.warning, c.bad]) {
          expect(contrast(color, surface), greaterThanOrEqualTo(4.5), reason: '$color on $surface');
        }
        for (final color in [c.fair, c.neutral, c.blue, c.teal, c.indigo, c.purple, c.brown, c.rust]) {
          expect(contrast(color, surface), greaterThanOrEqualTo(3), reason: '$color on $surface');
        }
      }
    }
  });

  test('new device: the preferred color, or the first free one', () {
    Device device(int id, Color color, {bool archived = false}) => Device.fromJson({
          ...ownerDevice(),
          'id': id,
          'color': '#${color.toARGB32().toRadixString(16).substring(2)}',
          'archived': archived,
        });
    expect(freeDeviceColor(const [], deviceColors[3]), deviceColors[3]);
    expect(freeDeviceColor([device(1, deviceColors[0])], deviceColors[0]), deviceColors[1]);
    expect(freeDeviceColor([device(1, deviceColors[0], archived: true)], deviceColors[0]), deviceColors[0]);
    // All taken
    expect(freeDeviceColor([for (final (i, c) in deviceColors.indexed) device(i + 1, c)], deviceColors[2]), deviceColors[2]);
  });

  test('dashboard: the columns with the fewest holes', () {
    expect(denseColumns(template('overview'), 7), 4);
    expect(denseColumns(template('overview'), 2), 2);
    // Same holes: the most columns
    expect(denseColumns([for (var i = 0; i < 6; i++) DashWidget(id: 'x', metric: 'trips', view: 'number')], 6), 6);
  });

  testWidgets('buttons on the bar readable in the light theme', (tester) async {
    final app = TestApp(fullBackend());
    await app.start(tester);
    app.go(tester, '/notifications');
    await settle(tester);
    expect(contrast(drawnColor(tester, it.markAllRead)!, petrol), greaterThan(4.5));
    app.go(tester, '/devices/1?tab=2');
    await settle(tester);
    expect(contrast(drawnColor(tester, it.last24h)!, petrol), greaterThan(4.5));
  });

  testWidgets('phone: tabs and colorings inside the screen; attribution not covered', (tester) async {
    final app = TestApp(fullBackend());
    await app.start(tester, size: const Size(360, 780));
    expect(find.byKey(const Key('mapAttribution')).hitTestable(), findsOneWidget);
    app.go(tester, '/devices/1');
    await settle(tester);
    expect(find.byKey(const Key('mapAttribution')).hitTestable(), findsOneWidget);
    expect(tester.getRect(find.text(it.tabSettings)).right, lessThanOrEqualTo(360));
    app.go(tester, '/devices/1?tab=1');
    await settle(tester);
    expect(tester.getRect(find.text(it.coloringSatellites)).right, lessThanOrEqualTo(360));
  });

  testWidgets('phone: the followed vehicle above the panel of the live map', (tester) async {
    final app = TestApp(fullBackend());
    await app.start(tester, size: const Size(360, 780));
    app.go(tester, '/devices/1');
    await settle(tester);
    final marker = tester.getRect(find.byType(DeviceMarker));
    final map = tester.getRect(find.byType(BaseMap));
    final panel = tester.getRect(find.byType(AccentCard));
    // The middle of the whole map is under the panel
    expect(panel.top, lessThan(map.center.dy + 22));
    expect(marker.bottom, lessThan(panel.top));
    expect(marker.top, greaterThan(map.top));
  });

  testWidgets('axis of small values: every label is different', (tester) async {
    final from = DateTime(2026, 1, 1), to = DateTime(2026, 12, 1);
    await tester.pumpWidget(MaterialApp(
      home: SizedBox(
        width: 800,
        height: 200,
        child: TimeChart(from: from, to: to, unit: ' €/l', series: [
          Series('price', Colors.black, [
            FlSpot(from.millisecondsSinceEpoch.toDouble(), 1.751),
            FlSpot(to.millisecondsSinceEpoch.toDouble(), 1.764),
          ]),
        ]),
      ),
    ));
    final labels = [
      for (final text in tester.widgetList<Text>(find.byType(Text)))
        if (RegExp(r'^1[,.]7\d*$').hasMatch(text.data ?? '')) text.data,
    ];
    expect(labels.length, greaterThan(1));
    expect(labels.toSet().length, labels.length);
  });
}
