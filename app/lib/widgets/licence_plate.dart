import 'dart:math' as math;

import 'package:flutter/material.dart';

/// Plate of a vehicle, drawn as a European one: the same on a dark or a light theme, like the
/// plate of a car
class LicencePlate extends StatelessWidget {
  const LicencePlate({super.key, required this.plate, this.height = 40});

  final String plate;
  final double height;

  @override
  Widget build(BuildContext context) => Semantics(
        label: plate,
        excludeSemantics: true,
        child: Container(
          height: height,
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(height * 0.12),
            border: Border.all(color: const Color(0xFF101818), width: math.max(1.5, height * 0.045)),
          ),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            SizedBox(width: height * 0.42, height: height, child: const CustomPaint(painter: _EuropeanBand())),
            Flexible(
              child: Padding(
                padding: EdgeInsets.symmetric(horizontal: height * 0.24),
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(
                    plate,
                    maxLines: 1,
                    style: TextStyle(
                      color: const Color(0xFF101818),
                      fontSize: height * 0.68,
                      height: 1.1,
                      fontWeight: FontWeight.w700,
                      letterSpacing: height * 0.05,
                    ),
                  ),
                ),
              ),
            ),
          ]),
        ),
      );
}

/// Blue band with the twelve stars
class _EuropeanBand extends CustomPainter {
  const _EuropeanBand();

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawRect(Offset.zero & size, Paint()..color = const Color(0xFF003399));
    final star = Paint()..color = const Color(0xFFFFCC00);
    final center = Offset(size.width / 2, size.height * 0.36);
    final radius = size.width * 0.3;
    for (var i = 0; i < 12; i++) {
      final angle = i * math.pi / 6;
      canvas.drawCircle(center + Offset(math.cos(angle), math.sin(angle)) * radius, size.width * 0.05, star);
    }
  }

  @override
  bool shouldRepaint(_EuropeanBand oldDelegate) => false;
}
