#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/git-auth.sh
source "${SCRIPT_DIR}/lib/git-auth.sh"

RELEASE_TAG="v$(node --print 'require("./package.json").version')"
MAJOR_TAG="${RELEASE_TAG%%.*}"
TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"

# Never move a floating stable major tag (e.g. v1) to a prerelease tag.
if [[ "${RELEASE_TAG}" == *-* ]]; then
  echo "Skipping floating major tag update for prerelease ${RELEASE_TAG}."
  exit 0
fi

configure_git_auth "${TOKEN}"

# Verify the immutable version tag was pushed to origin and contains the bundle
# before moving the floating major tag.
git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
TARGET_COMMIT="$(git rev-parse "${RELEASE_TAG}^{commit}")"

# Idempotent check: skip force-pushing if the floating major tag already points
# to the same compiled commit.
CURRENT_MAJOR_COMMIT="$(resolve_remote_tag_commit "${MAJOR_TAG}")"
if [[ "${CURRENT_MAJOR_COMMIT}" == "${TARGET_COMMIT}" ]]; then
  echo "Floating major tag ${MAJOR_TAG} already points to ${TARGET_COMMIT}; skipping update."
  exit 0
fi

# Update the floating major tag only if it has not moved on origin. An empty
# expected object protects creation of a new major tag such as v1 or v2.
EXPECTED_MAJOR_OBJECT="$(
  git ls-remote --tags origin "refs/tags/${MAJOR_TAG}" \
    | awk -v ref="refs/tags/${MAJOR_TAG}" '$2 == ref { print $1; exit }'
)"
git push \
  --force-with-lease="refs/tags/${MAJOR_TAG}:${EXPECTED_MAJOR_OBJECT}" \
  origin \
  "${TARGET_COMMIT}:refs/tags/${MAJOR_TAG}"

# Fetch the remote result and prove both tags resolve to the same compiled commit.
git fetch --force origin "refs/tags/${MAJOR_TAG}:refs/tags/${MAJOR_TAG}"
git cat-file -e "${MAJOR_TAG}:dist/index.mjs"
test "$(git rev-parse "${MAJOR_TAG}^{commit}")" = "${TARGET_COMMIT}"
