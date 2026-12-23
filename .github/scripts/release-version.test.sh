#!/usr/bin/env bash
# Tests of release-version.sh: bash .github/scripts/release-version.test.sh
set -euo pipefail

SCRIPT="$(dirname "$0")/release-version.sh"
FAILED=0
fail() { echo "FAIL: $1"; FAILED=1; }

# Tag, versionCode, pre-release: in the order of the versions, the code always grows
PREVIOUS=10000 # the first 1.0.0 (December 2026), withdrawn: numbered with the old formula
while read -r TAG CODE PRERELEASE; do
  EXPECTED="version=${TAG#v}
code=$CODE
prerelease=$PRERELEASE"
  ACTUAL="$(bash "$SCRIPT" "$TAG")" || true
  [ "$ACTUAL" = "$EXPECTED" ] || fail "$TAG gives: $ACTUAL"
  [ "$CODE" -gt "$PREVIOUS" ] || fail "$TAG: versionCode $CODE not above $PREVIOUS"
  PREVIOUS="$CODE"
done <<'TAGS'
v1.0.0-rc.1 1000001 true
v1.0.0-rc.2 1000002 true
v1.0.0-rc.10 1000010 true
v1.0.0-rc.98 1000098 true
v1.0.0 1000099 false
v1.0.1-rc.1 1000101 true
v1.0.1 1000199 false
v1.0.10 1001099 false
v1.1.0-rc.1 1010001 true
v1.1.0 1010099 false
v1.10.0 1100099 false
v1.99.99 1999999 false
v2.0.0-rc.1 2000001 true
v2.0.0 2000099 false
v999.99.99 999999999 false
TAGS
# Highest versionCode accepted by Google Play and by the stores that follow it
[ "$PREVIOUS" -le 2100000000 ] || fail "versionCode above 2100000000"

for TAG in "" v 1.0.0 V1.0.0 v1 v1.0 v1.0.0.0 v0.9.0 v0.0.1-rc.1 v01.0.0 v1.00.0 v1.0.01 v1000.0.0 v1.100.0 v1.0.100 \
  v1.0.0-rc v1.0.0-rc. v1.0.0-rc.0 v1.0.0-rc.01 v1.0.0-rc.99 v1.0.0-rc.100 v1.0.0-rc1 v1.0.0-RC.1 v1.0.0-rc.1.1 \
  v1.0.0-rc.1-rc.2 v1.0.0-rc.-1 v1.0.0-beta.1 v1.0.0-alpha v1.0.0+1 v1.0.0-rc.1+1 " v1.0.0" "v1.0.0 " $'v1.0.0\n' \
  $'v1.0.0\nversion=9.9.9' 'v1.0.0;id'; do
  if OUTPUT="$(bash "$SCRIPT" "$TAG" 2>/dev/null)"; then fail "[$TAG] accepted"; fi
  [ -z "$OUTPUT" ] || fail "[$TAG] writes: $OUTPUT"
done

[ "$FAILED" = 0 ] && echo "release-version.sh: all tests passed"
exit "$FAILED"
