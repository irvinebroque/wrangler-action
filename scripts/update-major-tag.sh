#!/usr/bin/env bash

set -euo pipefail

RELEASE_TAG="v$(node --print 'require("./package.json").version')"
MAJOR_TAG="${RELEASE_TAG%%.*}"

# Never move a floating stable major tag (e.g. v1) to a prerelease tag.
if [[ "${RELEASE_TAG}" == *-* ]]; then
  echo "Skipping floating major tag update for prerelease ${RELEASE_TAG}."
  exit 0
fi

# Pass transient GitHub credentials via git config env vars rather than
# persisting credentials in .git/config or exposing tokens in argv.
if [[ -n "${GITHUB_TOKEN:-}" ]]; then
  SERVER_URL="${GITHUB_SERVER_URL:-https://github.com}"
  SERVER_URL="${SERVER_URL%/}"
  BASIC_AUTH="$(printf 'x-access-token:%s' "${GITHUB_TOKEN}" | base64 | tr -d '\n')"
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    printf '::add-mask::%s\n' "${BASIC_AUTH}"
  fi
  export GIT_CONFIG_COUNT=2
  export GIT_CONFIG_KEY_0="http.${SERVER_URL}/.extraheader"
  export GIT_CONFIG_VALUE_0=""
  export GIT_CONFIG_KEY_1="http.${SERVER_URL}/.extraheader"
  export GIT_CONFIG_VALUE_1="AUTHORIZATION: basic ${BASIC_AUTH}"
fi

# Verify the immutable version tag was pushed to origin and contains the bundle
# before moving the floating major tag.
git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"

# Update the floating major tag only if it has not moved on origin. An empty
# expected object protects creation of a new major tag such as v1 or v2.
EXPECTED_MAJOR_OBJECT="$(
  git ls-remote --tags origin "refs/tags/${MAJOR_TAG}" \
    | awk -v ref="refs/tags/${MAJOR_TAG}" '$2 == ref { print $1; exit }'
)"
git push \
  --force-with-lease="refs/tags/${MAJOR_TAG}:${EXPECTED_MAJOR_OBJECT}" \
  origin \
  "${RELEASE_TAG}^{commit}:refs/tags/${MAJOR_TAG}"

# Fetch the remote result and prove both tags resolve to the same compiled commit.
git fetch --force origin "refs/tags/${MAJOR_TAG}:refs/tags/${MAJOR_TAG}"
git cat-file -e "${MAJOR_TAG}:dist/index.mjs"
test "$(git rev-parse "${RELEASE_TAG}^{commit}")" = "$(git rev-parse "${MAJOR_TAG}^{commit}")"
