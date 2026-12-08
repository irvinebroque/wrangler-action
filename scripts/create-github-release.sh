#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/git-auth.sh
source "${SCRIPT_DIR}/lib/git-auth.sh"

VERSION="$(node --print 'require("./package.json").version')"
RELEASE_TAG="v${VERSION}"
TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"

configure_git_auth "${TOKEN}"

# Fetch the remote version tag and prove it contains the compiled bundle before
# publishing an immutable GitHub Release on that tag.
git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"

# Idempotent check: if the GitHub Release already exists, exit cleanly so
# subsequent steps (such as floating major tag updates) can still complete.
RELEASE_CHECK_STATUS=0
check_github_release_exists "${RELEASE_TAG}" "${TOKEN}" || RELEASE_CHECK_STATUS=$?
if [[ "${RELEASE_CHECK_STATUS}" -eq 0 ]]; then
  echo "GitHub Release ${RELEASE_TAG} already exists; skipping creation."
  exit 0
elif [[ "${RELEASE_CHECK_STATUS}" -ne 1 ]]; then
  echo "Error: Failed to check whether GitHub Release ${RELEASE_TAG} exists." >&2
  exit 1
fi

if [[ ! -f CHANGELOG.md ]]; then
  echo "Error: CHANGELOG.md is missing." >&2
  exit 1
fi

WORK_TMP="$(mktemp -d)"
trap 'rm -rf "${WORK_TMP}"' EXIT
NOTES_FILE="${WORK_TMP}/release-notes.md"

VERSION="${VERSION}" NOTES_FILE="${NOTES_FILE}" node -e '
  const fs = require("node:fs");
  const ver = process.env.VERSION;
  const out = process.env.NOTES_FILE;
  const lines = fs.readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/);
  const prefix = "## " + ver;
  const start = lines.findIndex(
    (line) =>
      line.startsWith(prefix) &&
      (line.length === prefix.length || /\s/.test(line[prefix.length])),
  );
  if (start === -1) {
    console.error("Error: CHANGELOG.md does not contain a \"" + prefix + "\" heading.");
    process.exit(1);
  }
  const body = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      break;
    }
    body.push(lines[i]);
  }
  const notes = body.join("\n").trim();
  if (!notes) {
    console.error("Error: CHANGELOG.md section \"" + prefix + "\" is empty.");
    process.exit(1);
  }
  fs.writeFileSync(out, notes + "\n", "utf8");
'

GH_ARGS=(
  release create "${RELEASE_TAG}"
  --verify-tag
  --title "${RELEASE_TAG}"
  --notes-file "${NOTES_FILE}"
)
if [[ "${VERSION}" == *-* ]]; then
  GH_ARGS+=(--prerelease)
fi
gh "${GH_ARGS[@]}"
