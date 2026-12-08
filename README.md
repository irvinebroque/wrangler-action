# Cloudflare GitHub Action (`cf-action`)

GitHub Action for deploying Cloudflare Workers and [Worker Previews](https://developers.cloudflare.com/workers/configuration/previews/) with the [`cf` CLI](https://developers.cloudflare.com/cf/).

## Quick Start

A single workflow handles both production deployments on `push` to `main` and full pull request preview lifecycles (deploying a Preview, creating a GitHub Deployment, posting a sticky PR comment, and deleting the Preview when the PR closes):

```yaml
name: Deploy

on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read

concurrency:
  group: deploy-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action != 'closed' }}

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: "24"
          cache: "npm"
      - run: npm ci
      - uses: cloudflare/cf-action@v1
        with:
          api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
```

### Automatic Lifecycle Behavior

When `command` is omitted, `cf-action` selects the right `cf` command automatically from the GitHub event:

| GitHub Event                                         | Command Run                                     | GitHub Integrations                                                              |
| ---------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `push` (or `workflow_dispatch`, etc.)                | `cf deploy`                                     | `production` GitHub Deployment + Job Summary                                     |
| `pull_request` (`opened`, `synchronize`, `reopened`) | `cf previews deploy --preview-name pr-<number>` | `preview/pr-<number>` GitHub Deployment + Sticky PR Comment + Job Summary        |
| `pull_request` (`closed`)                            | `cf previews delete pr-<number> --force`        | Deactivates `preview/pr-<number>` deployments + Updates PR Comment + Job Summary |

> **Fork & Dependabot pull requests:** When a pull request from a fork or `dependabot[bot]` runs without a `CLOUDFLARE_API_TOKEN` (GitHub withholds Actions secrets for both by default), `cf-action` emits a notice and exits cleanly rather than failing the check. Never combine `pull_request_target` with checking out untrusted fork code—doing so exposes repository secrets and write tokens to PR code; `cf-action` automatically refuses automatic deploys and preview cleanups on fork `pull_request_target` events.
>
> **PRs closed with merge conflicts & GitHub Environments:** GitHub Actions does not trigger `pull_request` workflows for pull requests that have merge conflicts, so previews on conflicted PRs closed without merging must be removed manually (`cf previews delete pr-<number>`) or via a scheduled cleanup job. Also note that creating per-PR GitHub Deployments (`preview/pr-<number>`) automatically registers an entry per PR under **Settings → Environments**; marking deployments inactive on PR close destroys the deployment status, while deleting the environment entries themselves requires `administration: write` (unavailable to `GITHUB_TOKEN`).
>
> **Tokens, Account ID & permissions:** Scope your Cloudflare API token to the minimum required permissions (typically **Account → Workers Scripts: Edit**). Pass `account-id` as a repository variable (`${{ vars.CLOUDFLARE_ACCOUNT_ID }}`) rather than a secret—when set, it is used to build Cloudflare Dashboard links in PR comments, GitHub Deployments, and Job Summaries (if you prefer not to publish Dashboard links on public repos, omit `account-id` or keep it only in `cloudflare.config.ts`). On the GitHub side, `deployments: write` enables GitHub Deployments and `pull-requests: write` enables sticky PR comments (if omitted, `cf-action` logs a message and continues without failing your deploy). `github-token` expects `${{ github.token }}` or a GitHub App installation token (bot identity) so sticky PR comments are updated in place.
>
> **Pinning versions, caching & production isolation:** For stricter supply-chain security, pin `cloudflare/cf-action` to an immutable release tag (for example `@v1.0.0`), a full **release tag commit SHA** (not a `main` branch commit SHA, since `dist/index.mjs` is only built onto release tags), or a GitHub Actions workflow dependency lockfile (`.github/workflows/actions.lock`). In production repositories with branch protection, prefer splitting the Quick Start into two jobs: a `pull_request` preview job and a `push: main`-only production job bound to a protected GitHub Environment (`environment: production`), with separate scoped Cloudflare API tokens and `cache-mode: none` (omitting `cache: "npm"`) so untrusted PR code or caches cannot reach production credentials. Install `cf` in your project's `devDependencies` (locked by your lockfile) or pin an exact `cf-version` so CI does not dynamically install a floating `cf` range—if your workflow configures a private npm registry, install `cf` in `devDependencies` because `cf-action`'s fallback installer scrubs npm credentials and `NPM_CONFIG_*` settings.

## Inputs

| Input               | Description                                                                                                                                                                     | Default                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `api-token`         | Cloudflare API token. Falls back to `CLOUDFLARE_API_TOKEN` in `env`.                                                                                                            | —                           |
| `account-id`        | Cloudflare Account ID. Falls back to `CLOUDFLARE_ACCOUNT_ID` in `env` or `cloudflare.config.ts`. Included in Dashboard links when set—prefer `vars.CLOUDFLARE_ACCOUNT_ID`.      | —                           |
| `command`           | Explicit `cf` subcommand and arguments (for example `deploy --dry-run` or `workers versions create`). Overrides automatic lifecycle selection.                                  | Auto                        |
| `working-directory` | Directory to run `cf` commands in.                                                                                                                                              | Repository root             |
| `cf-version`        | Semver version, range, or npm dist-tag of `cf` to install and run (for example `1`, `1.0.0-rc.9`, `latest`). When omitted, uses local `cf` or installs `cf@^1.0.0-rc.9`.        | Local `cf` or `^1.0.0-rc.9` |
| `worker`            | Worker name passed via `--worker`. Also scopes GitHub Deployment environments per Worker (`production/<worker>` and `preview/<worker>/<name>`).                                 | —                           |
| `mode`              | Mode passed via `--mode` (evaluates `cloudflare.config.ts` with `ctx.mode`). Also scopes GitHub Deployment environments (`<mode>`, `<mode>/<worker>`, `preview/<mode>/<name>`). | —                           |
| `preview-name`      | Custom preview name for `previews deploy` / `previews delete`.                                                                                                                  | `pr-<number>` on PRs        |
| `secrets`           | Newline-separated list of environment variable names to upload via `cf`'s native `--secrets-file` (automatically skipped on PR-close preview deletion).                         | —                           |
| `github-token`      | GitHub token for PR comments and GitHub Deployments. Set to `""` to disable both.                                                                                               | `${{ github.token }}`       |
| `comment`           | Post and update a sticky PR comment with the preview URL (`"true"` or `"false"`).                                                                                               | `"true"`                    |

## Outputs

| Output                   | Description                                                          |
| ------------------------ | -------------------------------------------------------------------- |
| `deployment-url`         | Primary URL of the deployment (production URL or stable preview URL) |
| `preview-url`            | Stable Preview URL (for Worker Preview deployments)                  |
| `preview-deployment-url` | Immutable Preview deployment URL (for Worker Preview deployments)    |
| `preview-name`           | Preview name                                                         |
| `preview-id`             | Preview resource ID                                                  |
| `preview-deployment-id`  | Preview deployment ID                                                |
| `worker-name`            | Name of the deployed Worker                                          |
| `version-id`             | Uploaded or deployed Worker version ID                               |
| `command-output`         | Standard output from `cf`                                            |
| `command-stderr`         | Standard error from `cf`                                             |

## Common Examples

### Uploading Secrets

List secret names in `secrets` and pass their values in the step's `env:` block. `cf-action` writes them to a temporary `0600` JSON file, passes `--secrets-file` to `cf`, and removes the file immediately after the command finishes.

```yaml
- uses: cloudflare/cf-action@v1
  with:
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
    secrets: |
      DATABASE_URL
      API_KEY
  env:
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
    API_KEY: ${{ secrets.API_KEY }}
```

### Environments / Modes

Use `mode` to evaluate `cloudflare.config.ts` with `ctx.mode` (passing `--mode <mode>` to `cf`). On `deploy`, non-`production` modes report non-production GitHub Deployments (`<mode>` or `<mode>/<worker>`); on pull requests, `mode` also scopes preview deployments and sticky PR comments so multi-mode previews do not collide:

```yaml
- uses: cloudflare/cf-action@v1
  with:
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
    mode: ${{ github.ref == 'refs/heads/staging' && 'staging' || '' }}
```

### Monorepo / Multi-Worker Repositories

Use `working-directory` and `worker`. Passing `worker` scopes both sticky PR comments and GitHub Deployment environments (`production/<worker>` and `preview/<worker>/<name>`) per Worker so multiple Workers in the same PR do not overwrite or deactivate each other.

```yaml
- uses: cloudflare/cf-action@v1
  with:
    working-directory: apps/api
    worker: api-worker
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

### Running Custom `cf` Commands

Pass any `cf` command via `command`:

```yaml
- uses: cloudflare/cf-action@v1
  with:
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    command: deploy --dry-run
```

```yaml
- uses: cloudflare/cf-action@v1
  with:
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    command: workers versions create --tag release-${{ github.sha }}
```

## Migrating from `cloudflare/wrangler-action@v4`

1. **Migrate your project config to `cf`:** `cf` uses `cloudflare.config.ts` instead of `wrangler.toml` / `wrangler.jsonc`. Run `npx cf migrate` in your project (or stay on `cloudflare/wrangler-action@v4` if you still use Wrangler).
2. **Switch inputs to kebab-case:**
   - `apiToken` → `api-token`
   - `accountId` → `account-id`
   - `workingDirectory` → `working-directory`
   - `wranglerVersion` → `cf-version`
   - `environment` → `mode` (evaluates `cloudflare.config.ts` with `ctx.mode` via `--mode`)
   - `gitHubToken` → `github-token` (now defaults to `${{ github.token }}`)
3. **Remove manual PR preview wiring:** On `pull_request` workflows, omit `command` to get automatic preview deployment, sticky PR comments, GitHub Deployments (`preview/pr-<number>`), and cleanup on PR close.
4. **Removed legacy options:**
   - `preCommands` / `postCommands` → use standard GitHub Actions `run:` steps before/after `cf-action`.
   - `vars` → declare non-secret bindings in `cloudflare.config.ts`.
   - `packageManager` → install dependencies in a prior step (`npm ci`, `pnpm install`, etc.); `cf-action` automatically detects local `cf` in `node_modules`.
   - Multiline `command` (multiple sequential commands per step) → use a separate step for each `cf` command.
   - Legacy Cloudflare Pages (`pages deploy`) → migrate to Workers with static assets or stay on `cloudflare/wrangler-action@v4`.
