import 'package:url_launcher/url_launcher.dart';

/// Opens a link in another app: the maps app for the directions (geo:), the browser for a page
Future<bool> openUrl(Uri uri) => launchUrl(uri, mode: LaunchMode.externalApplication);
