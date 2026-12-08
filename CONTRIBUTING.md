# Contributing Guide

## Releases

### Changesets

Every non-trivial change to the project — those that should appear in the changelog — must be captured in a "changeset". We use the Changesets CLI for creating changesets, bumping versions, and updating the changelog.

Create a changeset for the current change:

```sh
npx changeset
```

1. Select whether the change requires a major, minor, or patch release.
2. Update the generated changeset with a clear description of the change.
3. Include the generated changeset in the current commit:

```sh
git add .changeset/*.md
```

### Version Packages PRs

Once your PR is merged to `main`, the Release workflow verifies the repo and opens or updates a **Version Packages** PR in `cloudflare/cf-action` (using the configured Release GitHub App via `vars.RELEASE_APP_CLIENT_ID` / `secrets.RELEASE_APP_PRIVATE_KEY` when present so CI checks trigger on the PR, falling back to `github.token`). Merging that PR runs the `environment: release`-gated publish job, which builds and smoke-tests `dist/index.mjs`, creates a GitHub-signed compiled tag commit for `vX.Y.Z`, publishes the immutable GitHub Release, and updates the floating major tag (`v1`, `v2`, etc.) for stable releases.

If any publishing step fails transiently, re-run the workflow or trigger it manually via `workflow_dispatch` on `main`—each release script is idempotent and completes any remaining steps safely.

Note: Version Packages PRs are only generated when at least one PR with a changeset has been merged.
