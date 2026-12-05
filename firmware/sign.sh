#!/bin/sh
# Signature of a firmware image for the trackers built with the public key
# (FIRMWARE_SIGNING_KEY, docs/firmware/signing.md): ECDSA P-256 (DER) over the manifest
#
#   car-tracking-firmware\n<variant>\n<version>\n<SHA-256 of the image, 64 hex>\n
#
# The tracker rebuilds the same text with its own variant and the version of the offer
# (firmware/signature.cpp) and installs only versions newer than its own: the signature of an
# image is valid for that variant and that version only. Used by the release pipeline
# (.github/workflows/release.yml), for the images built by hand and by the cross test.
#
# Usage: sh firmware/sign.sh <image.bin> <variant> <version> <private key.pem> <signature out>
set -eu

if [ $# -ne 5 ]; then
  echo "Usage: sh firmware/sign.sh <image.bin> <variant> <version> <private key.pem> <signature out>" >&2
  exit 2
fi
image=$1
variant=$2
version=$3
key=$4
out=$5

# The same rules of the backend (VARIANT_PATTERN, VERSION_PATTERN of src/services/firmware.ts)
if ! printf '%s' "$variant" | grep -Eqx '[a-z0-9_-]{1,30}'; then
  echo "Invalid variant: lower case letters, digits, - and _" >&2
  exit 2
fi
if ! printf '%s' "$version" | grep -Eqx '[0-9]{1,4}(\.[0-9]{1,4}){0,3}'; then
  echo "Invalid version: like 2.4.0" >&2
  exit 2
fi

digest=$(openssl dgst -sha256 -r "$image" | cut -c1-64)
manifest=$(mktemp)
public=$(mktemp)
trap 'rm -f "$manifest" "$public"' EXIT
printf 'car-tracking-firmware\n%s\n%s\n%s\n' "$variant" "$version" "$digest" > "$manifest"
openssl dgst -sha256 -sign "$key" -out "$out" "$manifest"
# Checked at once with the public part of the same key
openssl pkey -in "$key" -pubout -out "$public"
openssl dgst -sha256 -verify "$public" -signature "$out" "$manifest" > /dev/null
