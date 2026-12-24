# Signed images

The official firmware images are **signed** by the release pipeline and the trackers install
only updates with a valid signature. Without a signature the update offer is authenticated
only with the key of the tracker, derived from `CRYPTO_MASTER_KEY`: whoever got the server,
its database or the master key could make every tracker install any firmware. With the
signature they also need the private key, which is only in the `release` environment of
GitHub.

## How it works

1. `.github/workflows/release.yml` builds `firmware-<variant>.bin` and with `firmware/sign.sh`
   signs its **manifest** with ECDSA P-256: variant, version and SHA-256 of the image,

    ```text
    car-tracking-firmware
    lilygo-sim
    2.4.0
    <SHA-256 of the image, 64 hex characters>
    ```

    and attaches `firmware-<variant>.bin.sig` (DER signature, ~70 bytes) to the release as well.
2. The backend reads image and signature from the release (an image still without its
   signature waits for the next check) and offers the update with two
   frames: the usual `FW_OFFER` and `FW_OFFER_SIGNED`, the same offer with the signature (see
   the [protocol](../reference/protocol.md#firmware-updates)).
3. The official images contain the public key (`firmware/release/signing_key.h`,
   `FIRMWARE_SIGNING_KEY`): they take only `FW_OFFER_SIGNED`, rebuild the manifest with their
   **own** variant and the version of the offer and check the signature **before** the
   download; then they take only a version **newer** than the installed one (see
   [below](#no-going-back-to-old-versions)). After the download they check the SHA-256 of the
   received image as always.
4. Firmware without the key (older versions, personal builds) ignores `FW_OFFER_SIGNED` and
   uses `FW_OFFER`: the first signed image reaches it as before, from then on it takes only
   signed images.

Cost: ~130 bytes more per offer, once per update. Size of the firmware: a few hundred bytes
(the ECDSA verification of mbedtls is already in the firmware for TLS).

!!! warning "Server first"
    Update the backend **before** publishing the first release with the key: a server that
    doesn't know `FW_OFFER_SIGNED` sends only the unsigned offer, which the trackers with the
    key ignore.

## No going back to old versions

The signature is valid only for the variant and the version it was made for, and the tracker
installs only versions newer than its own (numeric order: 2.10 comes after 2.9). So whoever got
the server or its database can install neither an old official release, signed but with known
bugs, nor the signed image of another board, which would make the tracker useless. A refused
offer (signature not valid for that variant and version, or a version that isn't newer) ends
the update: the tracker answers `FW_RESULT` *refused* and the app shows it in the tracker
*Settings*. Personal builds without the key apply the same rule for the versions.

The [pre-releases](../development/releases.md#publishing-a-pre-release) (`X.Y.Z-rc.N`) have no
signed images: they would stay valid forever, and the trackers refuse their version anyway.

**Going back to an earlier code on purpose** (for example after a faulty release): publish a
**new release with a higher number** that contains the good code (e.g. the revert of the
commits of 2.5.0 published as 2.5.1). The pipeline signs it as always and the trackers install
it as a normal update, also those left on the faulty version: it needs the release key, so it
stays out of reach of whoever has only the server. Otherwise there is the installation over
USB, which doesn't go through these checks.

Why not the anti-rollback of the ESP32 (`secure_version` in the image and a counter in the
eFuses): it needs Secure Boot and a bootloader built with `CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK`
(the Arduino core uses a precompiled one without it), burns eFuses for ever (at most 32 raises
of the counter on the ESP32) and would block even the recovery of an earlier image over USB.
The check in the firmware protects the only way of an attack from the server, the updates over
the air; whoever has physical access to the tracker can reprogram it over USB anyway.

## Creating the key (once)

From Git Bash (on Windows it already has `openssl` and `xxd`), Linux or macOS, in the folder
of the repository:

```sh
# ECDSA P-256 private key: NOT in the repository
openssl ecparam -name prime256v1 -genkey -noout -out firmware-signing.pem

# Public key in the firmware of the official images
{ echo '#define FIRMWARE_SIGNING_KEY \'
  openssl pkey -in firmware-signing.pem -pubout -outform DER | xxd -i | sed 's/,$/, \\/'
} >> firmware/release/signing_key.h
```

1. Check `firmware/release/signing_key.h`: at the end a line `#define FIRMWARE_SIGNING_KEY \`
   and 91 bytes (`0x30, 0x59, ...`), a backslash at the end of every line but the last.
   Commit the file.
2. On GitHub, **Settings → Environments → release → Add environment secret**: name
   `FIRMWARE_SIGNING_KEY`, value the whole content of `firmware-signing.pem` (lines
   `-----BEGIN EC PRIVATE KEY-----` and `-----END ...` included). The `release` environment is
   set up as in [Releases and pipeline](../development/releases.md#release-environment).
3. Keep `firmware-signing.pem` in a password manager or on an offline medium, then delete it
   from the disk. **If it's lost**, the trackers with signed images no longer take remote
   updates (see below).

At every release the pipeline derives the public key from the secret and compares it with the
one of `signing_key.h`: if it's missing or different it stops before publishing, so an image
can't go out with a key nobody can sign for.

## Images built by hand

A tracker with an official image takes an image uploaded by hand
([OTA by hand](index.md#by-hand-without-github)) only with the signature of the same key, made
for the variant and the version built into the image (`FIRMWARE_VARIANT`, `FIRMWARE_VERSION`,
newer than the one of the trackers):

```sh
sh firmware/sign.sh build/firmware.ino.bin lilygo-sim 2.4.1 firmware-signing.pem firmware.ino.bin.sig
```

and the signature uploaded to the server with the image, with the same version and variant
(option `--signature` of `scripts/firmware.ts`). Otherwise: installation over USB.

## Changing the key

For example if the private key might have been copied. The trackers trust only the key they
have: the transition release contains the **new** key but is signed with the **old** one.

1. Create the new pair as above, replacing the lines of the key in `signing_key.h`.
2. In the `release` environment: `FIRMWARE_SIGNING_KEY` = the new private key,
   `FIRMWARE_SIGNING_KEY_PREVIOUS` = the old one.
3. Publish a release: the pipeline checks that `signing_key.h` matches the new key and signs
   with the old one (warning in the log).
4. When every tracker has installed that release (version on the page of the tracker), delete
   `FIRMWARE_SIGNING_KEY_PREVIOUS`: the following releases are signed with the new key. A
   tracker still on the old key after this step updates only over USB.

## Lost key

Without the private key no image can be signed for the trackers that know it: it takes a new
pair (as above, without `FIRMWARE_SIGNING_KEY_PREVIOUS`) and an installation over USB of every
tracker with an image that contains the new public key (e.g. a build with `CT_CONFIG_OVERRIDE`
of a variant of `firmware/release/` and its own `secrets.h`).
