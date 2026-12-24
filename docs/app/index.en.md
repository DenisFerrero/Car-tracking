# Android and web app

The same Flutter app runs on Android (9+) and in the browser, served by the backend. At the
first start the Android app asks for the address of the server (or gets it already with
`--dart-define=API_URL`).

## Installation

- **From the releases**: every GitHub release has `car-tracking-<version>.apk` attached,
  always signed with the same key.
- **Alternative stores**: [Obtainium](https://github.com/ImranR98/Obtainium) (add the URL of
  the repository) or [Komi Store](https://github.com/komi-store/komi-store) (formerly GitHub
  Store); see the requirements below.
- **Built by yourself**:

```sh
cd app
flutter build apk --release --dart-define=API_URL=https://tracking.mydomain.com   # optional
```

Requirements and notes:

- **Android 9+** (minSdk 28).
- **Signing**: create a keystore and `android/key.properties` (`storeFile`, `storePassword`,
  `keyAlias`, `keyPassword`; excluded from git). Without it the release is signed with the
  debug key.
- **Login**: *Log in* opens the [Authelia](../server/access.md) page in a Custom Tab of the
  phone browser (saved passwords and passkeys work there), which goes back to the app with
  `cartracking://auth`. A browser with Custom Tabs is needed (Chrome, Firefox, Edge...).
- **Without network at the start**: the app shows *Server unreachable*, tries again by itself
  (from 5 seconds to a minute) and gets back in with the session it has, without a new login.
- **Notifications**: they arrive in the open app (on the realtime channel) and stay in the
  list of notifications. With [push notifications](../server/push.md) they also arrive with
  the app closed (Firebase Cloud Messaging, content encrypted for the phone): they are turned
  off in *Account → Notifications on this device*. In the browser the same switch turns them
  on (Web Push).
- **App lock** (optional, *Account → Security*): at the start and after 5 minutes in the
  background the app asks for the fingerprint (or face) or the screen lock of the phone (PIN,
  pattern, password). Android does the check: the app stores no PIN of its own. It turns on
  only after a passed check, so the phone needs a screen lock; it's a setting of the phone,
  not of the account, and the web app doesn't have it.

## Updates

The APK attached to the releases (built with `--dart-define=APP_VERSION`) is read by the
backend together with the firmware (`GITHUB_REPO`). The Android app compares its version with
the latest release and shows a banner with *Download* (once per version, *Later* hides it),
never for a [version to try](#versions-to-try).
The web app is served by the backend and is always in step with the server.

The web app includes its fonts (Latin, Greek and Cyrillic) and doesn't ask Google for them: emoji and
other alphabets, for instance in a name or a note, show as boxes there; not on Android.

## Alternative stores

Obtainium, Komi Store and similar read the releases of a **public** repository and offer the
attached APK. The release pipeline is enough, plus:

- `vX.Y.Z` tags with a growing `versionCode` (the pipeline derives it from the tag:
  `(MAJOR×10000 + MINOR×100 + PATCH)×100 + 99`, see
  [Releases and pipeline](../development/releases.md#versioncode));
- a release that isn't a *draft* with a single `.apk` among the assets (the firmware `.bin` files
  are ignored); only who turned on the [versions to try](#versions-to-try) sees a *pre-release*;
- **always the same signing key** (`ANDROID_KEYSTORE_*` secrets): with another key Android
  refuses the update.

Komi Store (formerly GitHub Store) finds on its own the public repositories with an APK in a
stable release: there is nothing to submit. The description and the *topics* of the repository
help finding it; to appear among the new releases it takes at least one star, a *topic* such as
`android` or `android-app` and a release of the last 14 days (criteria of December 2026).

### Versions to try

The [pre-releases](../development/releases.md#publishing-a-pre-release) (`1.1.0-rc.1`) don't
reach who doesn't ask for them:

- **Komi Store**: on the page of the app pick **Pre-release** among the versions and install it;
  **Include betas** then offers the updates to try as well. Until there is a stable release with
  the APK, searching the app by name doesn't find it: paste the address of the repository in the
  search.
- **Obtainium**: in the options of the app, **Include prereleases**.

To go back to stable versions only, turn the option off: the phone stays on the version to try
until the final one comes out and replaces it. To go back to the previous version **at once**, the
app has to be **uninstalled** and installed again: Android doesn't install a lower `versionCode`.
The data on the server stays; the settings of the phone and the positions not sent yet are lost.

## Look

"Night road" theme: petrol bars, amber actions and indicators like road signs, squared
corners, [Barlow](https://github.com/jpt/barlow) font (SIL Open Font License) bundled with the
app. The map is desaturated with a petrol tint; at night (dark theme) it turns dark with light
roads; devices are diamonds of their color, like road signs.
