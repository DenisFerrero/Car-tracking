# Signed images

The official firmware images are **signed** by the release pipeline and the trackers install
only updates with a valid signature. Without a signature the update offer is authenticated
only with the key of the tracker, derived from `CRYPTO_MASTER_KEY`: whoever got the server,
its database or the master key could make every tracker install any firmware. With the
signature they also need the private key, which is only in the `release` environment of
GitHub.

## How it works

1. `.github/workflows/release.yml` builds `firmware-<variant>.bin`, signs its SHA-256 with
   ECDSA P-256 (`openssl dgst -sha256 -sign`) and attaches `firmware-<variant>.bin.sig` (DER
   signature, ~70 bytes) to the release as well.
2. The backend reads image and signature from the release and offers the update with two
   frames: the usual `FW_OFFER` and `FW_OFFER_SIGNED`, the same offer with the signature (see
   the [protocol](../reference/protocol.md#firmware-updates)).
3. The official images contain the public key (`firmware/release/signing_key.h`,
   `FIRMWARE_SIGNING_KEY`): they take only `FW_OFFER_SIGNED` and check the signature **before**
   the download; after it they check the SHA-256 of the received image as always.
4. Firmware without the key (older versions, personal builds) ignores `FW_OFFER_SIGNED` and
   uses `FW_OFFER`: the first signed image reaches it as before, from then on it takes only
   signed images.

Cost: ~130 bytes more per offer, once per update. Size of the firmware: a few hundred bytes
(the ECDSA verification of mbedtls is already in the firmware for TLS).

!!! warning "Server first"
    Update the backend **before** publishing the first release with the key: a server that
    doesn't know `FW_OFFER_SIGNED` sends only the unsigned offer, which the trackers with the
    key ignore.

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
([OTA by hand](index.md#by-hand-without-github)) only with the signature of the same key:

```sh
openssl dgst -sha256 -sign firmware-signing.pem -out firmware.ino.bin.sig build/firmware.ino.bin
```

and the signature uploaded to the server with the image (option `--signature` of
`scripts/firmware.ts`). Otherwise: installation over USB.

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
