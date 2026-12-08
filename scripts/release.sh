#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/git-auth.sh
source "${SCRIPT_DIR}/lib/git-auth.sh"

VERSION="$(node --print 'require("./package.json").version')"
RELEASE_TAG="v${VERSION}"
TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"

configure_git_auth "${TOKEN}"

# Idempotent check: if the version tag already exists on origin (or locally),
# verify its compiled bundle and exit cleanly so downstream release steps can
# still run on retry after a partial failure.
REMOTE_TAG_SHA=""
if git remote get-url origin >/dev/null 2>&1; then
  REMOTE_TAG_SHA="$(resolve_remote_tag_commit "${RELEASE_TAG}")"
fi

if [[ -n "${REMOTE_TAG_SHA}" ]]; then
  git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
  git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
  echo "Tag ${RELEASE_TAG} already exists on origin (${REMOTE_TAG_SHA}) with dist/index.mjs; skipping compilation."
  exit 0
fi

if git rev-parse --verify --quiet "refs/tags/${RELEASE_TAG}" >/dev/null; then
  git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
  echo "Tag ${RELEASE_TAG} already exists locally with dist/index.mjs; skipping compilation."
  exit 0
fi

# Fail fast before compiling or tagging if CHANGELOG.md is missing or lacks a
# non-empty entry for this version so we never push a tag and then fail creating
# the immutable GitHub Release.
if [[ ! -f CHANGELOG.md ]]; then
  echo "Error: CHANGELOG.md is missing." >&2
  exit 1
fi
VERSION="${VERSION}" node -e '
  const fs = require("node:fs");
  const ver = process.env.VERSION;
  const prefix = "## " + ver;
  const lines = fs.readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/);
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
  if (!body.join("\n").trim()) {
    console.error("Error: CHANGELOG.md section \"" + prefix + "\" is empty.");
    process.exit(1);
  }
'

# Compile (unless prebuilt in an unprivileged verify job) and smoke-test the
# bundled action before creating the compiled release commit and tag (without
# modifying main).
if [[ "${PREBUILT_BUNDLE:-}" == "true" ]]; then
  if [[ ! -f dist/index.mjs ]]; then
    echo "Error: PREBUILT_BUNDLE=true was set, but dist/index.mjs is missing." >&2
    exit 1
  fi
else
  npm run build
fi
node --check dist/index.mjs

# End-to-end offline smoke test of the compiled Node 24 ESM bundle in a
# hermetic environment so ambient INPUT_* variables cannot affect the run.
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

if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  if [[ -z "${TOKEN}" ]]; then
    echo "Error: GH_TOKEN or GITHUB_TOKEN is required to publish ${RELEASE_TAG} in GitHub Actions." >&2
    exit 1
  fi
  if [[ -z "${GITHUB_REPOSITORY:-}" ]]; then
    echo "Error: GITHUB_REPOSITORY is required to publish ${RELEASE_TAG} in GitHub Actions." >&2
    exit 1
  fi

  # Create the compiled commit via GitHub's Git Data API (omitting author/committer)
  # so GitHub signs it automatically, keeping release tags compatible with
  # signed-commit repository rulesets while never pushing dist/index.mjs to main.
  BASE_SHA="$(git rev-parse HEAD)"
  BASE_TREE="$(git rev-parse 'HEAD^{tree}')"

  BLOB_PAYLOAD="${WORK_TMP}/blob.json"
  node -e '
    const fs = require("node:fs");
    const content = fs.readFileSync("dist/index.mjs").toString("base64");
    fs.writeFileSync(
      process.argv[1],
      JSON.stringify({ content, encoding: "base64" }),
    );
  ' "${BLOB_PAYLOAD}"

  BLOB_SHA="$(
    GH_TOKEN="${TOKEN}" gh api \
      --method POST \
      "/repos/${GITHUB_REPOSITORY}/git/blobs" \
      --input "${BLOB_PAYLOAD}" \
      --jq '.sha'
  )"

  TREE_PAYLOAD="${WORK_TMP}/tree.json"
  BASE_TREE="${BASE_TREE}" BLOB_SHA="${BLOB_SHA}" node -e '
    const fs = require("node:fs");
    fs.writeFileSync(
      process.argv[1],
      JSON.stringify({
        base_tree: process.env.BASE_TREE,
        tree: [
          {
            path: "dist/index.mjs",
            mode: "100644",
            type: "blob",
            sha: process.env.BLOB_SHA,
          },
        ],
      }),
    );
  ' "${TREE_PAYLOAD}"

  TREE_SHA="$(
    GH_TOKEN="${TOKEN}" gh api \
      --method POST \
      "/repos/${GITHUB_REPOSITORY}/git/trees" \
      --input "${TREE_PAYLOAD}" \
      --jq '.sha'
  )"

  COMMIT_PAYLOAD="${WORK_TMP}/commit.json"
  BASE_SHA="${BASE_SHA}" TREE_SHA="${TREE_SHA}" node -e '
    const fs = require("node:fs");
    fs.writeFileSync(
      process.argv[1],
      JSON.stringify({
        message: "Automatic compilation",
        tree: process.env.TREE_SHA,
        parents: [process.env.BASE_SHA],
      }),
    );
  ' "${COMMIT_PAYLOAD}"

  COMMIT_JSON="$(
    GH_TOKEN="${TOKEN}" gh api \
      --method POST \
      "/repos/${GITHUB_REPOSITORY}/git/commits" \
      --input "${COMMIT_PAYLOAD}"
  )"

  COMPILED_SHA="$(node -e 'const c = JSON.parse(process.argv[1]); process.stdout.write(c.sha || "");' "${COMMIT_JSON}")"
  VERIFIED="$(node -e 'const c = JSON.parse(process.argv[1]); process.stdout.write(String(Boolean(c.verification?.verified)));' "${COMMIT_JSON}")"
  if [[ -z "${COMPILED_SHA}" ]]; then
    echo "Error: Failed to create compiled commit via GitHub API." >&2
    exit 1
  fi
  if [[ "${VERIFIED}" != "true" ]]; then
    echo "Warning: GitHub API commit ${COMPILED_SHA} was not reported as verified." >&2
  fi

  REF_PAYLOAD="${WORK_TMP}/ref.json"
  RELEASE_TAG="${RELEASE_TAG}" COMPILED_SHA="${COMPILED_SHA}" node -e '
    const fs = require("node:fs");
    fs.writeFileSync(
      process.argv[1],
      JSON.stringify({
        ref: "refs/tags/" + process.env.RELEASE_TAG,
        sha: process.env.COMPILED_SHA,
      }),
    );
  ' "${REF_PAYLOAD}"

  GH_TOKEN="${TOKEN}" gh api \
    --method POST \
    "/repos/${GITHUB_REPOSITORY}/git/refs" \
    --input "${REF_PAYLOAD}" >/dev/null

  git fetch --force origin "refs/tags/${RELEASE_TAG}:refs/tags/${RELEASE_TAG}"
  git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
  test "$(git rev-parse "${RELEASE_TAG}^{commit}")" = "${COMPILED_SHA}"
else
  # Local non-CI fallback: build a compiled tree and commit via a temporary index
  # so the checked-out branch (e.g. main) and user index are never modified.
  TEMP_INDEX="${WORK_TMP}/index"
  cp "$(git rev-parse --git-path index)" "${TEMP_INDEX}"
  GIT_INDEX_FILE="${TEMP_INDEX}" git add --force dist/index.mjs
  TREE_SHA="$(GIT_INDEX_FILE="${TEMP_INDEX}" git write-tree)"
  if [[ -n "$(git config user.name || true)" && -n "$(git config user.email || true)" ]]; then
    COMPILED_SHA="$(git commit-tree "${TREE_SHA}" -p HEAD -m "Automatic compilation")"
  else
    COMPILED_SHA="$(
      GIT_AUTHOR_NAME="github-actions[bot]" \
      GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com" \
      GIT_COMMITTER_NAME="github-actions[bot]" \
      GIT_COMMITTER_EMAIL="41898282+github-actions[bot]@users.noreply.github.com" \
      git commit-tree "${TREE_SHA}" -p HEAD -m "Automatic compilation"
    )"
  fi
  git tag -a "${RELEASE_TAG}" -m "Release ${RELEASE_TAG}" "${COMPILED_SHA}"
  git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
  test "$(git rev-parse "${RELEASE_TAG}^{commit}")" = "${COMPILED_SHA}"
fi
