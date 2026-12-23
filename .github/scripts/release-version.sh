#!/usr/bin/env bash
# Version of a release from its tag, for release.yml (lines for $GITHUB_OUTPUT):
#   bash .github/scripts/release-version.sh v1.2.3-rc.1
#   version=1.2.3-rc.1
#   code=1020301
#   prerelease=true
#
# Tags: vX.Y.Z (stable) and vX.Y.Z-rc.N (pre-release, N from 1 to 98), no leading zeros, X from 1.
# Android versionCode: (X*10000 + Y*100 + Z)*100 + N, 99 in place of N for the stable version. It
# always grows with the version (1.2.2 < 1.2.3-rc.1 < 1.2.3-rc.2 < 1.2.3), as Android wants for
# the updates. Tests: release-version.test.sh, run by ci.yml.
set -euo pipefail

TAG="${1-}"
PATTERN='^v([1-9][0-9]{0,2})\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]?)(-rc\.([1-9][0-9]?))?$'
if ! [[ "$TAG" =~ $PATTERN ]] || [ "${BASH_REMATCH[5]-}" = 99 ]; then
  echo "::error::Tag $TAG is not vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-rc.N (N from 1 to 98, no leading zeros)" >&2
  exit 1
fi
RC="${BASH_REMATCH[5]-}"
echo "version=${TAG#v}"
echo "code=$(((BASH_REMATCH[1] * 10000 + BASH_REMATCH[2] * 100 + BASH_REMATCH[3]) * 100 + ${RC:-99}))"
if [ -n "$RC" ]; then echo "prerelease=true"; else echo "prerelease=false"; fi
