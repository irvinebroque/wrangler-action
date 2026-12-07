#!/usr/bin/env bash

set -euo pipefail

# Compile and smoke-test the bundled action before creating the generated
# release commit without changing main.
npm run build
node --check dist/index.mjs
VITEST=1 node --input-type=module -e 'const mod = await import("./dist/index.mjs"); if (typeof mod.run !== "function") { throw new Error("dist/index.mjs did not export run()"); }'

git add --force dist/index.mjs
git commit --message "Automatic compilation"

RELEASE_TAG="v$(node --print 'require("./package.json").version')"

# Create and verify the exact version tag locally. changesets/action pushes this
# tag and creates its immutable GitHub release only after this script succeeds;
# scripts/update-major-tag.sh then updates the floating major tag afterwards.
npx changeset tag
git cat-file -e "${RELEASE_TAG}:dist/index.mjs"
