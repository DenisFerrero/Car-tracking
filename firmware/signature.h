#ifndef SIGNATURE_H
#define SIGNATURE_H

// Signature of the official firmware images: ECDSA P-256 over the SHA-256 of the image,
// made by the release pipeline (.github/workflows/release.yml) with the private key that
// only the "release" environment of GitHub holds. The firmware checks it on the FW_OFFER_SIGNED
// with the public key of firmware/release/signing_key.h, before downloading the image.
// Plain C++ on mbedtls: compiled on the PC as well, by the cross test (firmware/test).

#include <stddef.h>
#include <stdint.h>

// publicKey: DER SubjectPublicKeyInfo; signature: DER (at most proto::MAX_SIGNATURE_SIZE bytes).
// False for a wrong signature, a key that isn't P-256 or malformed data.
bool verifyImageSignature(const uint8_t *publicKey, size_t publicKeyLength, const uint8_t sha256[32],
                          const uint8_t *signature, size_t signatureLength);

#endif
