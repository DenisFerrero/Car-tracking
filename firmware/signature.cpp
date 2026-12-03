#include "signature.h"
#include <mbedtls/pk.h>
#if defined(MBEDTLS_USE_PSA_CRYPTO)
  #include <psa/crypto.h>
#endif

bool verifyImageSignature(const uint8_t *publicKey, size_t publicKeyLength, const uint8_t sha256[32],
                          const uint8_t *signature, size_t signatureLength) {
  if (!publicKey || !signature || signatureLength == 0) return false;
#if defined(MBEDTLS_USE_PSA_CRYPTO)
  // The PK layer goes through PSA in this configuration
  if (psa_crypto_init() != PSA_SUCCESS) return false;
#endif
  mbedtls_pk_context pk;
  mbedtls_pk_init(&pk);
  // The key is compiled in (P-256 of the release pipeline): only an ECDSA key of 256 bits
  bool valid = mbedtls_pk_parse_public_key(&pk, publicKey, publicKeyLength) == 0 &&
               mbedtls_pk_can_do(&pk, MBEDTLS_PK_ECDSA) && mbedtls_pk_get_bitlen(&pk) == 256 &&
               mbedtls_pk_verify(&pk, MBEDTLS_MD_SHA256, sha256, 32, signature, signatureLength) == 0;
  mbedtls_pk_free(&pk);
  return valid;
}
