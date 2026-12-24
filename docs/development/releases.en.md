# Releases and pipeline

## Continuous integration

`.github/workflows/ci.yml` runs at every push and pull request: backend (types, tests on
TimescaleDB with a coverage threshold, `npm audit` of the production dependencies), app
(strings in step with `tool/strings.py`, analysis, tests with coverage ≥ 98%) and firmware
(build of the default and full variants, unit tests and cross test of the protocol with g++) and
the numbering of the releases (`.github/scripts/release-version.test.sh`, `image-tags.test.sh`). Actions are pinned by
commit.

The check of the dependencies (`node scripts/audit.ts` in `backend/`) fails for every known
vulnerability, low severity included. The only exception, in `EXCEPTIONS` of the script with a
reason and an expiry date: a fix that exists but was published less than 14 days ago. The
exception expires the day before the fix can be adopted; from then on the check fails again
until the dependency is updated, and the script points out the exceptions no longer needed.

`.github/workflows/docs.yml` publishes this documentation on GitHub Pages at every push to
`main` that changes it (and checks it in pull requests).

`.github/dependabot.yml` (GitHub's Dependabot, no app to install) proposes on Mondays the
updates of npm, pub, Docker images, the Python packages of the docs and actions, **only for
versions published at least 14 days earlier**, with exact versions and actions pinned by commit.
Updated by hand: the Flutter SDK (workflows and backend image, always the same version) with
intl, Node and its types beyond the LTS in use, the ESP32 package of the firmware and major
versions of TimescaleDB. For alerts on known vulnerabilities: Settings → Advanced Security →
*Dependabot alerts* and *Dependabot security updates*.

## Publishing a release

1. Update the version where needed (release notes, migrations if any).
2. On GitHub: **Releases → Draft a new release**, tag `vX.Y.Z` (e.g. `v1.1.0`), title and
   notes, **Publish release**.
3. `.github/workflows/release.yml` repeats the CI checks, then in parallel:
    - builds the firmware images (`firmware-lilygo-sim.bin`, `firmware-lilygo-wifi-sim.bin`)
      with the version of the tag, signs them (`firmware-<variant>.bin.sig`, see
      [Signed images](../firmware/signing.md)) and attaches them to the release;
    - builds the signed APK `car-tracking-X.Y.Z.apk` ([`versionCode`](#versioncode) from
      the tag) and attaches it to the release;
    - builds the backend image for amd64 and arm64 and publishes it on
      `ghcr.io/<owner>/<repository>` with the tags `X.Y.Z`, `X.Y`, `X` and `latest`.
      The last three move only when the version is the highest of their line: a fix `1.2.4`
      released after `1.3.0` takes only `1.2.4` and `1.2`, and the servers following `1` stay on
      `1.3.0` (`.github/scripts/image-tags.sh`).

    The steps that publish run in the `release` environment: they start only after the
    approval (**Review deployments → Approve and deploy** on the page of the run); the last
    one, the tags of the image, asks for it again once both architectures are ready.

    The upload of the image to GHCR tries again on its own, up to 5 times. If a step fails
    anyway, **Re-run failed jobs** on the page of the run starts only that one again (and asks
    for the approval again), with the pipeline of the tag: a fix of `release.yml` counts from
    the next release.

4. Servers with `GITHUB_REPO` see the new release within 6 hours (firmware and app); the
   Watchtower of homelab-edge updates the backend the next night.

### versionCode

Android installs an update only with a higher `versionCode`. The pipeline derives it from the tag
(`.github/scripts/release-version.sh`):

```text
(X×10000 + Y×100 + Z)×100 + N     N = number of the pre-release, 99 for the stable version
```

| Tag | `versionCode` |
| :--- | :--- |
| `v1.1.0-rc.1` | 1010001 |
| `v1.1.0-rc.2` | 1010002 |
| `v1.1.0` | 1010099 |
| `v1.1.1` | 1010199 |

Accepted tags: `vX.Y.Z` and `vX.Y.Z-rc.N`, with `X` from 1 to 999, `Y` and `Z` from 0 to 99, `N`
from 1 to 98, no leading zeros. With any other tag the pipeline stops before publishing.

## Publishing a pre-release

A version to try before giving it to everyone is published like a release, with a `-rc.N` tag:

1. **Releases → Draft a new release**, tag `vX.Y.Z-rc.N` (e.g. `v1.1.0-rc.1`), tick **Set as a
   pre-release**, **Publish release**.
2. The same approvals of a release (**Review deployments**).
3. Fixes: `v1.1.0-rc.2`, `v1.1.0-rc.3`... The final version is a new tag, `v1.1.0`, which also
   updates the phones with the pre-release. Clearing the checkbox on GitHub isn't enough: APK and
   image would stay the ones to try.

The **tag** decides, not the checkbox: when it's missing, the first step of the pipeline sets it
(until then GitHub may show the pre-release as *Latest*; the backend ignores it anyway). The
opposite, a stable tag `vX.Y.Z` with the checkbox, stops the pipeline: clear it, then **Re-run
failed jobs**.

| | What happens with a pre-release |
| :--- | :--- |
| **App** | APK signed with the same key; only who turned on the [versions to try](../app/index.md#versions-to-try) gets it. The banner of the app doesn't offer it |
| **Backend** | Image with the exact tag `X.Y.Z-rc.N` only: `X.Y`, `X` and `latest` don't change and Watchtower doesn't install it. Try it with `BACKEND_IMAGE=...:X.Y.Z-rc.N` on a **test server** |
| **Firmware** | No images: over the air the trackers take only `X.Y.Z` versions. Try it by building it and installing it over USB; the tracker then moves to the stable version with the normal update |

!!! warning "No way back"
    The database migrations applied by a pre-release stay: going back to the previous version
    takes the [restore of a backup](../server/backup.md#restore). On the phone the app has to be
    [uninstalled](../app/index.md#versions-to-try).

The name of the repository is never written in the files: the pipeline uses
`github.repository`, the backend the `GITHUB_REPO` variable. Renaming the repository needs no
code change.

## Secrets and variables

### `release` environment

The secrets of the pipeline are only in the `release` **environment**, not among the ones of
the repository: a workflow of a branch or of a pull request doesn't see them. Once:

1. **Settings → Environments → New environment**, name `release`.
2. **Required reviewers**: the maintainer (alone too, without *Prevent self-review*); every
   release waits for this approval before signing and publishing.
3. **Deployment branches and tags → Selected branches and tags → Add deployment branch or tag
   rule**: type *Tag*, rule `v*`.
4. **Environment secrets**: the four secrets of the APK and `FIRMWARE_SIGNING_KEY` (below),
   never among the secrets of the repository (**Settings → Secrets and variables → Actions**),
   where any workflow would see them.
5. **Settings → Rules → Rulesets** (recommended): a rule on the `v*` tags that lets only the
   maintainer create and delete them.

### APK signing (required)

Without these secrets the pipeline stops: an APK signed with the debug key couldn't be updated
by the following ones.

| Secret | Value |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | The keystore file (`.jks`) base64-encoded, on a single line |
| `ANDROID_KEYSTORE_PASSWORD` | The keystore password (`-storepass`) |
| `ANDROID_KEY_ALIAS` | The alias of the key inside the keystore (`-alias`) |
| `ANDROID_KEY_PASSWORD` | The key password (`-keypass`; with PKCS12 keystores it's the same as the keystore's) |

Create the keystore **only once** and keep it (with the passwords) in a password manager: if
it's lost, the installed app no longer updates.

Step by step:

1. You need `keytool`, included in every JDK (e.g. Temurin 21) and in Android Studio
   (`<Android Studio>/jbr/bin/keytool`).
2. Run the `keytool -genkeypair` command below. It asks for:
    - the **keystore password** (at least 6 characters, e.g. `openssl rand -hex 16`): it's
      `ANDROID_KEYSTORE_PASSWORD`;
    - name, organization, city, country: they go in the certificate, any value;
    - the keystore created is PKCS12, so the **key password** is the same as the keystore's:
      `ANDROID_KEY_PASSWORD` = `ANDROID_KEYSTORE_PASSWORD`.
3. The alias chosen with `-alias` (here `car-tracking`) is `ANDROID_KEY_ALIAS`.
4. Encode the file in base64 on a single line: it's `ANDROID_KEYSTORE_BASE64`.
5. On GitHub, **Settings → Environments → release → Add environment secret**, create the four
   secrets with the exact names of the table.

```sh
# Keystore (valid 30 years); asks for the passwords and the name to put in the certificate
keytool -genkeypair -v -keystore car-tracking-release.jks -alias car-tracking \
  -keyalg RSA -keysize 4096 -validity 10950

# Value of ANDROID_KEYSTORE_BASE64
base64 -w0 car-tracking-release.jks            # Linux
base64 -i car-tracking-release.jks | tr -d '\n' # macOS
[Convert]::ToBase64String([IO.File]::ReadAllBytes("car-tracking-release.jks"))  # PowerShell
```

If you already use a keystore to build the APK by hand (`android/key.properties`), use that
one: `storeFile` → `ANDROID_KEYSTORE_BASE64`, `storePassword` → `ANDROID_KEYSTORE_PASSWORD`,
`keyAlias` → `ANDROID_KEY_ALIAS`, `keyPassword` → `ANDROID_KEY_PASSWORD`. This way the APKs
installed so far update without uninstalling.

### Firmware signing (required)

`FIRMWARE_SIGNING_KEY`: the ECDSA P-256 private key (PEM) of the firmware images; the public
one is in `firmware/release/signing_key.h`. Without it, or if the two don't match, the
pipeline stops. How to create it: [Signed images](../firmware/signing.md).

### Image on GHCR

No secrets: the firmware uses the public LilyGO library pinned by commit, the backend image
goes to GHCR with the automatic `GITHUB_TOKEN` of the workflow (`packages: write`
permission). The package takes the visibility of the repository: if it is public, the image can
be pulled without credentials (see [Updates](../server/updates.md)).

### Backend (not GitHub secrets)

`GITHUB_REPO` goes in the `.env` of the **server** and the optional token in `secrets/github_token`
([Secrets](../server/install.md#secrets)): the backend
reads public releases without a token (60 requests an hour per IP, it uses 4 a day). A
*fine-grained* token with no permissions (read-only access to public repositories) raises the
limit; it needs *Contents: read* only if the repository is private.

## GitHub Pages

Once: **Settings → Pages → Build and deployment → Source: GitHub Actions**. The site is public
with GitHub Free too if the repository is public (with a private repository Pages needs a
paid plan).
