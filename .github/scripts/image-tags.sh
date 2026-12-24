#!/usr/bin/env bash
# Moving tags of the backend image a stable version takes: X.Y, X and latest, each one only when
# no higher version of its line is already released. Tags of the releases on stdin.
#   gh api ... | image-tags.sh 1.2.3
set -euo pipefail

VERSION="$1"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Not a stable version: $VERSION" >&2; exit 1; }
STABLE=$( (cat; echo; echo "v$VERSION") | sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -V)

# Highest version among the ones starting with a prefix
highest() { awk -v prefix="$1" 'index($0, prefix) == 1 { last = $0 } END { print last }' <<< "$STABLE"; }

for LINE in "${VERSION%.*}" "${VERSION%%.*}"; do
  if [ "$(highest "$LINE.")" = "$VERSION" ]; then echo "$LINE"; fi
done
if [ "$(highest "")" = "$VERSION" ]; then echo latest; fi
