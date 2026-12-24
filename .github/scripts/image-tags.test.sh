#!/usr/bin/env bash
# Tests of image-tags.sh: bash .github/scripts/image-tags.test.sh
set -u

SCRIPT="$(dirname "$0")/image-tags.sh"
FAILED=0

# version, tags already released (spaces), moving tags expected
check() {
  local got
  got="$(tr ' ' '\n' <<< "$2" | bash "$SCRIPT" "$1" | paste -sd ' ' -)"
  if [ "$got" != "$3" ]; then
    echo "FAIL $1 after '$2': '$got' instead of '$3'"
    FAILED=1
  fi
}

check 1.0.0 "" "1.0 1 latest"
check 1.2.10 "v1.2.9 v1.2.10" "1.2 1 latest"
# Pre-releases and other tags don't count
check 1.2.0 "v1.1.0 v1.3.0-rc.1 docs-9.9.9" "1.2 1 latest"
# A fix of an older line doesn't move the others back
check 1.2.4 "v1.2.3 v1.3.0 v2.0.0" "1.2"
check 1.3.1 "v1.2.3 v1.3.0 v2.0.0" "1.3 1"
check 2.0.0 "v1.9.0 v10.0.0" "2.0 2"
# An old version published again
check 1.2.3 "v1.2.3 v1.2.4" ""

if bash "$SCRIPT" 1.0.0-rc.1 < /dev/null 2> /dev/null; then
  echo "FAIL 1.0.0-rc.1 accepted"
  FAILED=1
fi

[ "$FAILED" = 0 ] && echo "image-tags.sh: all tests passed"
exit "$FAILED"
