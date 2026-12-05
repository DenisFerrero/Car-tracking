#include "signature.h"
#include <stdio.h>
#include <string.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include <mbedtls/version.h>
#if defined(MBEDTLS_USE_PSA_CRYPTO)
  #include <psa/crypto.h>
#endif

size_t firmwareManifest(char *out, size_t capacity, const char *variant, const char *version, const uint8_t sha256[32]) {
  char hex[65];
  for (int i = 0; i < 32; i++) snprintf(hex + 2 * i, 3, "%02x", sha256[i]);
  int length = snprintf(out, capacity, "car-tracking-firmware\n%s\n%s\n%s\n", variant, version, hex);
  return length > 0 && (size_t)length < capacity ? (size_t)length : 0;
}

bool verifyFirmwareSignature(const uint8_t *publicKey, size_t publicKeyLength, const char *variant, const char *version,
                             const uint8_t sha256[32], const uint8_t *signature, size_t signatureLength) {
  if (!publicKey || !signature || signatureLength == 0 || !variant || !version) return false;
  // Variant and version are short (30 and 19 characters at most in the backend)
  char manifest[160];
  size_t manifestLength = firmwareManifest(manifest, sizeof(manifest), variant, version, sha256);
  if (manifestLength == 0) return false;
  uint8_t digest[32];
#if MBEDTLS_VERSION_MAJOR < 3
  // The mbedtls 2 of the PC (Ubuntu 24.04)
  if (mbedtls_sha256_ret((const unsigned char *)manifest, manifestLength, digest, 0) != 0) return false;
#else
  if (mbedtls_sha256((const unsigned char *)manifest, manifestLength, digest, 0) != 0) return false;
#endif
#if defined(MBEDTLS_USE_PSA_CRYPTO)
  // The PK layer goes through PSA in this configuration
  if (psa_crypto_init() != PSA_SUCCESS) return false;
#endif
  mbedtls_pk_context pk;
  mbedtls_pk_init(&pk);
  // The key is compiled in (P-256 of the release pipeline): only an ECDSA key of 256 bits
  bool valid = mbedtls_pk_parse_public_key(&pk, publicKey, publicKeyLength) == 0 &&
               mbedtls_pk_can_do(&pk, MBEDTLS_PK_ECDSA) && mbedtls_pk_get_bitlen(&pk) == 256 &&
               mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, digest, 32, signature, signatureLength) == 0;
  mbedtls_pk_free(&pk);
  return valid;
}

bool validFirmwareVersion(const char *version) {
  if (!version) return false;
  int parts = 0, digits = 0;
  for (const char *c = version;; c++) {
    if (*c >= '0' && *c <= '9') {
      if (++digits > 4) return false;
    } else if (*c == '.' || *c == 0) {
      if (digits == 0 || ++parts > 4) return false;
      if (*c == 0) return true;
      digits = 0;
    } else {
      return false;
    }
  }
}

// The next number of a valid version, 0 past its end (2.4 = 2.4.0)
static unsigned nextPart(const char *&cursor) {
  unsigned value = 0;
  while (*cursor >= '0' && *cursor <= '9') value = value * 10 + (unsigned)(*cursor++ - '0');
  if (*cursor == '.') cursor++;
  return value;
}

bool firmwareNewer(const char *offered, const char *installed) {
  if (!validFirmwareVersion(offered)) return false;
  if (!validFirmwareVersion(installed)) return true;
  const char *a = offered, *b = installed;
  for (int i = 0; i < 4; i++) {
    unsigned x = nextPart(a), y = nextPart(b);
    if (x != y) return x > y;
  }
  return false;
}
