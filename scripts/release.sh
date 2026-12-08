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
# changesets/action cannot push a tag and then fail creating the GitHub Release.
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

# End-to-end offline smoke test of the compiled Node 24 ESM bundle (verifies
# runtime imports, context parsing, and clean exit on a skipped fork PR).
SMOKE_TMP="$(mktemp -d)"
trap 'rm -rf "${SMOKE_TMP}"' EXIT
printf '%s\n' '{"action":"opened","pull_request":{"number":1,"head":{"repo":{"id":2,"full_name":"fork/repo"}}},"repository":{"id":1,"full_name":"org/repo"}}' > "${SMOKE_TMP}/event.json"
SMOKE_OUTPUT="$(
  env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID \
    GITHUB_EVENT_NAME=pull_request \
    GITHUB_EVENT_PATH="${SMOKE_TMP}/event.json" \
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

# Create and verify the exact version tag locally. changesets/action pushes this
# tag and creates its immutable GitHub release only after this script succeeds;
# scripts/update-major-tag.sh then updates the floating major tag afterwards.
npm exec --no -- changeset tag
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
