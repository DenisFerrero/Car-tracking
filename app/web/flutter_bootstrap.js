{{flutter_js}}
{{flutter_build_config}}
// The fallback fonts (emoji, other alphabets) would come from Google Fonts, which would see who
// opens the page: asked to this server instead, which has none. Text in those characters shows boxes
_flutter.loader.load({ config: { fontFallbackBaseUrl: "assets/fonts/fallback/" } });
