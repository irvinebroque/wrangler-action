# Contributing Guide

## Development

This repository uses [Vite+](https://viteplus.dev/) (`vite-plus` / `vp`) for formatting, type-aware linting, type checking, testing, and bundling (configured in `vite.config.ts`).

Install dependencies (Node.js 24+, no install scripts required):

```sh
npm ci --ignore-scripts
```

Common commands:

- `npm run check` — run formatting, type-aware lint, and TypeScript checks (`vp check`)
- `npm run fix` — auto-fix formatting and lint issues (`vp check --fix`)
- `npm run lint` — run type-aware Oxlint + TypeScript checks (`vp lint`)
- `npm run format` — format files in place (`vp fmt`)
- `npm run typecheck` — run standalone `tsrs --noEmit`
- `npm run test` — run unit tests (`vp test run`)
- `npm run build` — bundle the Node 24 ESM action into `dist/index.mjs` (`vp pack`)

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

Once your PR is merged to `main`, the Release workflow runs an unprivileged `verify` job (`permissions: contents: read`, using `npm ci --ignore-scripts`) that formats, lints, typechecks, tests, and inspects pending changesets (including Changesets prerelease state). When pending changesets exist, the `version` job (`environment: release-pr`, using `npm ci --ignore-scripts`) opens or updates a **Version Packages** PR in `cloudflare/cf-action` via the configured Release GitHub App (`vars.RELEASE_APP_CLIENT_ID` / `secrets.RELEASE_APP_PRIVATE_KEY` so CI checks trigger on the PR, falling back to `github.token`).

When the **Version Packages** PR is merged, `verify` builds `dist/index.mjs` and uploads it with a SHA-256 checksum. The `environment: release`-gated `publish` job verifies that checksum (without running `npm ci` or executing build tooling), smoke-tests `dist/index.mjs`, creates a GitHub-signed compiled tag commit for `vX.Y.Z`, publishes the immutable GitHub Release, and updates the floating major tag (`v1`, `v2`, etc.) for stable releases. `publish` also mints the Release GitHub App token when configured so tag protection rulesets on `v*` can grant bypass solely to the Release App rather than generic `GITHUB_TOKEN`.

If any publishing step fails transiently, re-run the workflow or trigger it manually via `workflow_dispatch` on `main`—each release script is idempotent and completes any remaining steps safely.

### Repository Prerequisites

Before merging a release-ready `package.json` version (such as the initial `1.0.0` release) to `main` in `cloudflare/cf-action`, ensure:

- GitHub Environments `release` (with required reviewers, restricted to `main`) and `release-pr` (restricted to `main`) are configured.
- `vars.RELEASE_APP_CLIENT_ID` and `secrets.RELEASE_APP_PRIVATE_KEY` are configured (scoped to `release-pr` and `release`) if using a dedicated Release GitHub App.
- Immutable Releases and a `v*` Tag Protection Ruleset (bypassed only by the Release App) are enabled.

Note: Version Packages PRs are only generated when at least one PR with a changeset has been merged.
