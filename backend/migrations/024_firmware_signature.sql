-- Signature of an official image: ECDSA P-256 (DER) of its SHA-256, made by the release
-- pipeline (asset firmware-<variant>.bin.sig). The trackers built with the public key
-- install only the signed images (FW_OFFER_SIGNED); NULL for the images without one.
ALTER TABLE firmware_images ADD COLUMN signature bytea;
