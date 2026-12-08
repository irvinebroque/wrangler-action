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

Once your PR is merged to `main`, the Release workflow opens or updates a **Version Packages** PR in `cloudflare/cf-action`. Merging that PR builds and verifies `dist/index.mjs`, publishes the immutable `vX.Y.Z` GitHub Release, and updates the floating major tag (`v1`, `v2`, etc.) for stable releases.

Note: Version Packages PRs are only generated when at least one PR with a changeset has been merged.
