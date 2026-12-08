#!/usr/bin/env bash

set -euo pipefail

VERSION="$(node --print 'require("./package.json").version')"
RELEASE_TAG="v${VERSION}"

# If this version is already tagged, verify its compiled bundle and exit cleanly
# without creating an unnecessary local commit on non-release pushes to main.
if git rev-parse --verify --quiet "refs/tags/${RELEASE_TAG}" >/dev/null; then
  git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
  if [[ -n "${CHANGESETS_OUTPUT:-}" && ! -e "${CHANGESETS_OUTPUT}" ]]; then
    : > "${CHANGESETS_OUTPUT}"
  fi
  echo "Tag ${RELEASE_TAG} already exists; skipping release compilation."
  exit 0
fi

# Fail fast before tagging if CHANGELOG.md lacks an entry for this version so
# we never push a tag and then fail creating the immutable GitHub Release.
if [[ -f CHANGELOG.md ]]; then
  VERSION="${VERSION}" node -e '
    const fs = require("node:fs");
    const ver = process.env.VERSION;
    const prefix = `## ${ver}`;
    const ok = fs
      .readFileSync("CHANGELOG.md", "utf8")
      .split(/\r?\n/)
      .some(
        (line) =>
          line.startsWith(prefix) &&
          (line.length === prefix.length || /\s/.test(line[prefix.length])),
      );
    if (!ok) {
      console.error(`Error: CHANGELOG.md does not contain a "${prefix}" heading.`);
      process.exit(1);
    }
  '
fi

# Compile and smoke-test the bundled action before creating the generated
# release commit without changing main.
npm run build
node --check dist/index.mjs

# End-to-end offline smoke test of the compiled Node 24 ESM bundle in a
# hermetic environment so ambient INPUT_* variables (e.g., from changesets/action)
# cannot affect the run.
WORK_TMP="$(mktemp -d)"
trap 'rm -rf "${WORK_TMP}"' EXIT
printf '%s\n' '{"action":"opened","pull_request":{"number":1,"head":{"repo":{"id":2,"full_name":"fork/repo"}}},"repository":{"id":1,"full_name":"org/repo"}}' > "${WORK_TMP}/event.json"
SMOKE_OUTPUT="$(
  env -i \
    PATH="${PATH}" \
    HOME="${HOME}" \
    TMPDIR="${TMPDIR:-/tmp}" \
    GITHUB_EVENT_NAME=pull_request \
    GITHUB_EVENT_PATH="${WORK_TMP}/event.json" \
    "INPUT_API-TOKEN=" \
    "INPUT_GITHUB-TOKEN=" \
    node dist/index.mjs
)"
grep -q "Skipping Cloudflare deployment on fork pull request" <<< "${SMOKE_OUTPUT}"

git add --force dist/index.mjs
if [[ -n "$(git config user.name || true)" && -n "$(git config user.email || true)" ]]; then
  git commit --message "Automatic compilation"
else
  git \
    -c user.name="github-actions[bot]" \
    -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit --message "Automatic compilation"
fi
COMPILED_SHA="$(git rev-parse HEAD)"

# Create the exact version tag locally via Changesets v3's `git-tag` command,
# capturing CHANGESETS_OUTPUT in a temporary file until the remote tag push and
# bundle verification succeed.
TMP_CHANGESETS_OUTPUT="${WORK_TMP}/changesets-output.ndjson"
CHANGESETS_OUTPUT="${TMP_CHANGESETS_OUTPUT}" npm exec --no -- changeset git-tag
# Ensure a clean newline after @clack/prompts spinner escape sequences so
# subsequent GitHub Actions workflow commands (::add-mask::) start at column 0.
printf '\n'
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
test "$(git rev-parse "${RELEASE_TAG}^{commit}")" = "${COMPILED_SHA}"

# Push the compiled tag directly and verify the remote tag contains dist/index.mjs
# before signaling publication back to changesets/action. This prevents any push
# failure from allowing a GitHub Release to lock the tag onto uncompiled main.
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

  git push origin "refs/tags/${RELEASE_TAG}"
  git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
  git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
  test "$(git rev-parse "${RELEASE_TAG}^{commit}")" = "${COMPILED_SHA}"
elif [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  echo "Error: GITHUB_TOKEN is required to push ${RELEASE_TAG} in GitHub Actions." >&2
  exit 1
fi

if [[ -n "${CHANGESETS_OUTPUT:-}" && -f "${TMP_CHANGESETS_OUTPUT}" ]]; then
  cp "${TMP_CHANGESETS_OUTPUT}" "${CHANGESETS_OUTPUT}"
fi
