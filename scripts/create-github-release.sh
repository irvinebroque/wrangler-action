#!/usr/bin/env bash

set -euo pipefail

VERSION="$(node --print 'require("./package.json").version')"
RELEASE_TAG="v${VERSION}"

# Pass transient GitHub credentials via git config env vars rather than
# persisting credentials in .git/config or exposing tokens in argv.
TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
if [[ -n "${TOKEN}" ]]; then
  SERVER_URL="${GITHUB_SERVER_URL:-https://github.com}"
  SERVER_URL="${SERVER_URL%/}"
  BASIC_AUTH="$(printf 'x-access-token:%s' "${TOKEN}" | base64 | tr -d '\n')"
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    printf '::add-mask::%s\n' "${BASIC_AUTH}"
  fi
  export GIT_CONFIG_COUNT=2
  export GIT_CONFIG_KEY_0="http.${SERVER_URL}/.extraheader"
  export GIT_CONFIG_VALUE_0=""
  export GIT_CONFIG_KEY_1="http.${SERVER_URL}/.extraheader"
  export GIT_CONFIG_VALUE_1="AUTHORIZATION: basic ${BASIC_AUTH}"
fi

# Fetch the remote version tag and prove it contains the compiled bundle before
# publishing an immutable GitHub Release on that tag.
git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"

WORK_TMP="$(mktemp -d)"
trap 'rm -rf "${WORK_TMP}"' EXIT
NOTES_FILE="${WORK_TMP}/release-notes.md"

VERSION="${VERSION}" NOTES_FILE="${NOTES_FILE}" node -e '
  const fs = require("node:fs");
  const ver = process.env.VERSION;
  const out = process.env.NOTES_FILE;
  const lines = fs.readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/);
  const prefix = `## ${ver}`;
  const start = lines.findIndex(
    (line) =>
      line.startsWith(prefix) &&
      (line.length === prefix.length || /\s/.test(line[prefix.length])),
  );
  if (start === -1) {
    console.error(`Error: CHANGELOG.md does not contain a "${prefix}" heading.`);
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
    console.error(`Error: CHANGELOG.md section "${prefix}" is empty.`);
    process.exit(1);
  }
  fs.writeFileSync(out, `${notes}\n`, "utf8");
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
