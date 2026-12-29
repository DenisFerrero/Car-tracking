import 'package:flutter/material.dart';

// "Night road" look: deep petrol of a dashboard at night, amber of the road signs and of
// the instrument lights, squared shapes and the Barlow typeface (road signage style).
// Light and dark share the identity: petrol bars, amber actions.

const petrol = Color(0xFF0F3D3E);
const petrolDeep = Color(0xFF0A2A2B);
const amber = Color(0xFFFFB300);
const _radius = BorderRadius.all(Radius.circular(4));
const _squared = RoundedRectangleBorder(borderRadius: _radius);

ThemeData buildTheme(Brightness brightness) {
  final dark = brightness == Brightness.dark;
  final scheme = ColorScheme.fromSeed(
    seedColor: petrol,
    brightness: brightness,
    primary: dark ? const Color(0xFF7FC8C4) : petrol,
    onPrimary: dark ? petrolDeep : Colors.white,
    secondary: amber,
    onSecondary: const Color(0xFF231A00),
    secondaryContainer: dark ? const Color(0xFF4A3800) : const Color(0xFFFFE7A8),
    onSecondaryContainer: dark ? const Color(0xFFFFE7A8) : const Color(0xFF3A2C00),
    surface: dark ? const Color(0xFF101818) : const Color(0xFFF3F4F1),
    surfaceContainerLowest: dark ? const Color(0xFF0B1212) : Colors.white,
    surfaceContainerLow: dark ? const Color(0xFF151F1F) : const Color(0xFFFAFAF8),
    surfaceContainer: dark ? const Color(0xFF192424) : const Color(0xFFFFFFFF),
    surfaceContainerHigh: dark ? const Color(0xFF1E2A2A) : const Color(0xFFF7F8F5),
    surfaceContainerHighest: dark ? const Color(0xFF243131) : const Color(0xFFE9ECE8),
  );
  final base = ThemeData(colorScheme: scheme, useMaterial3: true, fontFamily: 'Barlow');
  final text = base.textTheme;
  // Labels of buttons, tabs and navigation: spaced like a road sign
  const label = TextStyle(fontFamily: 'Barlow', fontWeight: FontWeight.w600, letterSpacing: 0.6);
  final bar = dark ? petrolDeep : petrol;
  return base.copyWith(
    scaffoldBackgroundColor: scheme.surface,
    textTheme: text.copyWith(
      titleLarge: text.titleLarge?.copyWith(fontWeight: FontWeight.w600),
      titleMedium: text.titleMedium?.copyWith(fontWeight: FontWeight.w600),
      titleSmall: text.titleSmall?.copyWith(fontWeight: FontWeight.w700, letterSpacing: 1.1),
      labelLarge: text.labelLarge?.merge(label),
    ),
    appBarTheme: AppBarTheme(
      backgroundColor: bar,
      foregroundColor: Colors.white,
      surfaceTintColor: Colors.transparent,
      titleTextStyle: const TextStyle(fontFamily: 'Barlow', fontSize: 21, fontWeight: FontWeight.w600, letterSpacing: 0.4, color: Colors.white),
    ),
    tabBarTheme: TabBarThemeData(
      labelColor: Colors.white,
      unselectedLabelColor: Colors.white70,
      indicatorColor: amber,
      indicatorSize: TabBarIndicatorSize.tab,
      dividerColor: Colors.transparent,
      labelStyle: label,
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: bar,
      indicatorColor: amber,
      indicatorShape: _squared,
      surfaceTintColor: Colors.transparent,
      iconTheme: WidgetStateProperty.resolveWith((states) =>
          IconThemeData(color: states.contains(WidgetState.selected) ? const Color(0xFF231A00) : Colors.white70)),
      labelTextStyle: WidgetStateProperty.resolveWith((states) => label.copyWith(
          fontSize: 12, color: states.contains(WidgetState.selected) ? amber : Colors.white70)),
    ),
    navigationRailTheme: NavigationRailThemeData(
      backgroundColor: bar,
      indicatorColor: amber,
      indicatorShape: _squared,
      selectedIconTheme: const IconThemeData(color: Color(0xFF231A00)),
      unselectedIconTheme: const IconThemeData(color: Colors.white70),
      selectedLabelTextStyle: label.copyWith(color: amber, fontSize: 12),
      unselectedLabelTextStyle: label.copyWith(color: Colors.white70, fontSize: 12),
    ),
    cardTheme: CardThemeData(
      shape: RoundedRectangleBorder(
        borderRadius: _radius,
        side: BorderSide(color: dark ? const Color(0xFF2A3838) : const Color(0xFFDDE2DD)),
      ),
      elevation: 0,
      color: scheme.surfaceContainer,
      surfaceTintColor: Colors.transparent,
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(backgroundColor: amber, foregroundColor: const Color(0xFF231A00), shape: _squared, textStyle: label),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(shape: _squared, textStyle: label, side: BorderSide(color: scheme.primary)),
    ),
    textButtonTheme: TextButtonThemeData(style: TextButton.styleFrom(shape: _squared, textStyle: label)),
    elevatedButtonTheme: ElevatedButtonThemeData(style: ElevatedButton.styleFrom(shape: _squared, textStyle: label)),
    segmentedButtonTheme: SegmentedButtonThemeData(
      style: SegmentedButton.styleFrom(shape: _squared, selectedBackgroundColor: scheme.secondaryContainer),
    ),
    floatingActionButtonTheme: const FloatingActionButtonThemeData(
      backgroundColor: amber,
      foregroundColor: Color(0xFF231A00),
      shape: _squared,
      extendedTextStyle: TextStyle(fontFamily: 'Barlow', fontWeight: FontWeight.w700, letterSpacing: 0.8),
    ),
    chipTheme: ChipThemeData(shape: _squared, labelStyle: text.labelLarge?.copyWith(fontWeight: FontWeight.w500, color: scheme.onSurface)),
    inputDecorationTheme: const InputDecorationTheme(border: OutlineInputBorder(borderRadius: _radius)),
    dialogTheme: const DialogThemeData(shape: _squared),
    bottomSheetTheme: const BottomSheetThemeData(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(6))),
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      shape: const RoundedRectangleBorder(borderRadius: _radius, side: BorderSide(color: amber, width: 0)),
      backgroundColor: petrolDeep,
      contentTextStyle: const TextStyle(fontFamily: 'Barlow', color: Colors.white),
      actionTextColor: amber,
    ),
    switchTheme: SwitchThemeData(
      thumbColor: WidgetStateProperty.resolveWith((states) => states.contains(WidgetState.selected) ? petrolDeep : null),
      trackColor: WidgetStateProperty.resolveWith((states) => states.contains(WidgetState.selected) ? amber : null),
    ),
    progressIndicatorTheme: const ProgressIndicatorThemeData(color: amber),
    listTileTheme: ListTileThemeData(selectedColor: dark ? amber : petrol, selectedTileColor: scheme.secondaryContainer.withValues(alpha: 0.35)),
  );
}

/// Text buttons on the petrol bars: the primary color of the theme would be invisible there
final barButtonStyle = TextButton.styleFrom(foregroundColor: Colors.white, disabledForegroundColor: Colors.white54);

/// Colors of the states and of the charts, readable on the surfaces of each theme (at least
/// 3:1 for icons and lines, 4.5:1 for good, warning and bad, also used for texts)
class AppColors {
  const AppColors._({
    required this.good,
    required this.fair,
    required this.warning,
    required this.bad,
    required this.neutral,
    required this.blue,
    required this.teal,
    required this.indigo,
    required this.purple,
    required this.brown,
    required this.rust,
  });

  static const light = AppColors._(
    good: Color(0xFF2E7D32),
    fair: Color(0xFF558B2F),
    warning: Color(0xFF8A5A00),
    bad: Color(0xFFC62828),
    neutral: Color(0xFF5F6F70),
    blue: Color(0xFF1565C0),
    teal: Color(0xFF00796B),
    indigo: Color(0xFF3949AB),
    purple: Color(0xFF7B1FA2),
    brown: Color(0xFF6D4C41),
    rust: Color(0xFFBF360C),
  );

  static const dark = AppColors._(
    good: Color(0xFF66BB6A),
    fair: Color(0xFFAED581),
    warning: Color(0xFFFFB74D),
    bad: Color(0xFFF2837B),
    neutral: Color(0xFF9AA8A8),
    blue: Color(0xFF64B5F6),
    teal: Color(0xFF4DB6AC),
    indigo: Color(0xFF9FA8DA),
    purple: Color(0xFFCE93D8),
    brown: Color(0xFFBCAAA4),
    rust: Color(0xFFFF8A65),
  );

  final Color good;
  final Color fair;
  final Color warning;
  final Color bad;
  final Color neutral;
  final Color blue;
  final Color teal;
  final Color indigo;
  final Color purple;
  final Color brown;
  final Color rust;
}

extension AppColorsContext on BuildContext {
  AppColors get appColors => Theme.of(this).brightness == Brightness.dark ? AppColors.dark : AppColors.light;
}

/// Map tiles in the colors of the app: desaturated with a petrol tint, dark at night
const lightMapFilter = ColorFilter.matrix([
  0.52, 0.30, 0.08, 0, 10, //
  0.20, 0.62, 0.10, 0, 10,
  0.18, 0.34, 0.38, 0, 12,
  0, 0, 0, 1, 0,
]);

/// Inverted luminance, petrol blacks: the roads light up like at night
const darkMapFilter = ColorFilter.matrix([
  -0.38, -0.50, -0.10, 0, 232, //
  -0.33, -0.55, -0.08, 0, 238,
  -0.30, -0.50, -0.05, 0, 232,
  0, 0, 0, 1, 0,
]);

/// Card with the amber stripe on the left, for the main panel of a screen
class AccentCard extends StatelessWidget {
  const AccentCard({super.key, required this.child, this.elevation = 0});

  final Widget child;
  final double elevation;

  @override
  Widget build(BuildContext context) {
    return Card(
      elevation: elevation,
      clipBehavior: Clip.antiAlias,
      child: DecoratedBox(
        decoration: const BoxDecoration(border: Border(left: BorderSide(color: amber, width: 4))),
        child: child,
      ),
    );
  }
}
