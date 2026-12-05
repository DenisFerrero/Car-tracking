#ifndef SIGNATURE_H
#define SIGNATURE_H

// Signature of the official firmware images: ECDSA P-256 over the manifest of the image
// (variant, version and SHA-256, firmware/sign.sh), made by the release pipeline
// (.github/workflows/release.yml) with the private key that only the "release" environment of
// GitHub holds. The firmware checks it on the FW_OFFER_SIGNED with the public key of
// firmware/release/signing_key.h, its own variant and the version of the offer, before
// downloading the image; it then installs only versions newer than its own, so neither an old
// signed release nor the signed image of another board can be installed over the air.
// Plain C++ on mbedtls: compiled on the PC as well, by the unit and cross tests (firmware/test).

#include <stddef.h>
#include <stdint.h>

// The signed text: "car-tracking-firmware\n<variant>\n<version>\n<SHA-256, 64 lower case hex>\n".
// Its length, 0 when it doesn't fit in capacity.
size_t firmwareManifest(char *out, size_t capacity, const char *variant, const char *version, const uint8_t sha256[32]);

// publicKey: DER SubjectPublicKeyInfo; signature: DER (at most proto::MAX_SIGNATURE_SIZE bytes),
// made over the manifest of variant, version and sha256. False for a wrong signature, a key
// that isn't P-256 or malformed data.
bool verifyFirmwareSignature(const uint8_t *publicKey, size_t publicKeyLength, const char *variant, const char *version,
                             const uint8_t sha256[32], const uint8_t *signature, size_t signatureLength);

// A version as the backend accepts it (VERSION_PATTERN): 1 to 4 numbers of 1 to 4 digits
// separated by dots, e.g. 2.4.0
bool validFirmwareVersion(const char *version);

// The offered version can replace the installed one: a valid version, greater in numeric
// order (2.10 > 2.9, 2.4 = 2.4.0). An installed version that isn't valid (a personal build)
// takes any valid one.
bool firmwareNewer(const char *offered, const char *installed);

#endif
