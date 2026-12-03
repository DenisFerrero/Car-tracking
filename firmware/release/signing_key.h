// Public key of the official firmware images (ECDSA P-256, DER SubjectPublicKeyInfo, 91 bytes).
// With it the images take only the update offers signed by the release pipeline
// (FW_OFFER_SIGNED, firmware/signature.h): a server or a database in the wrong hands can't
// install another firmware. The private key is only in the "release" environment of GitHub
// (secret FIRMWARE_SIGNING_KEY); release.yml stops if the two don't match or the key is
// missing here. Generate the pair and paste the bytes: docs/firmware/signing.md
//   openssl pkey -in firmware-signing.pem -pubout -outform DER | xxd -i
// The result: #define FIRMWARE_SIGNING_KEY followed by the bytes, one backslash at the end of
// each line but the last. release.yml reads every hex value outside the comments.
