# gundo-workflows

Reusable GitHub Actions workflows and templates for the Gundo platform. One place to change the way every Gundo project builds, tests, scans, signs, and deploys.

## What lives here

| Path | Purpose |
|---|---|
| `.github/workflows/reusable-ci.yml` | Lint + typecheck + build + tests + Trivy scan for any pnpm monorepo |
| `.github/workflows/reusable-private-security.yml` | Free private-repo gate: Trivy + Gitleaks on self-hosted runners only |
| `.github/workflows/reusable-cloudbuild-guard.yml` | Contracts on the caller's `cloudbuild*.yaml`: no dead rescue steps (opt-in) |
| `.github/workflows/reusable-deploy-convergence.yml` | Watchdog: alerts when production serves an older commit than the default branch, and says why |
| `.github/workflows/reusable-build-sign.yml` | Build Docker image → push to Artifact Registry → Cosign sign → SPDX SBOM |
| `.github/workflows/reusable-deploy-cloudrun.yml` | Canary deploy to Cloud Run with SLO-watched auto-rollback |
| `.github/workflows/reusable-deploy-firebase.yml` | Firebase Hosting deploy using WIF (no JSON keys) |
| `.github/workflows/reusable-preview.yml` | Per-PR Cloud Run preview revisions (tagged, zero traffic) |
| `.github/workflows/reusable-publish-npm.yml` | semantic-release publish to GitHub Packages |
| `actions/deploy-reporter/` | Composite action that reports deploy lifecycle to Feedback Hub |
| `cloudbuild/cloudbuild.template.yaml` | Cloud Build pipeline (for repos that prefer GCB over Actions) |
| `scripts/canary-watch.sh` | Cloud Monitoring SLO watcher for canary rollouts |
| `scripts/report-deployment.sh` | POSTs lifecycle events to Feedback Hub DevOps endpoint |
| `scripts/cleanup-pr-tags.sh` | Removes `pr-<n>` Cloud Run tags when a PR closes |
| `scripts/sweep-canary-tags.sh` | Sweeps orphan `canary-*` tags left by earlier runs (dry-run by default) |
| `scripts/install-runner-docker-cache-guard.sh` | Plans or installs the fail-closed Docker cache/runner admission guard |
| `docs/ONBOARDING.md` | Step-by-step guide for adopting these workflows in a new repo |
| `docs/ADR/` | Architecture Decision Records |

## Quick start

In your repo's `.github/workflows/ci.yml`:

```yaml
name: CI
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }

permissions:
  contents: read
  issues: write
  id-token: write
  pull-requests: write

jobs:
  ci:
    uses: jplannnou/gundo-workflows/.github/workflows/reusable-ci.yml@v1
    with:
      workspaces: 'backend,frontend'
    secrets:
      NODE_AUTH_TOKEN: ${{ secrets.NODE_AUTH_TOKEN }}
    # Node sale de `.nvmrc` si existe (input `node-version-file`); si no,
    # de `node-version`, que por defecto es '26'.

  build:
    needs: ci
    if: github.ref == 'refs/heads/main'
    uses: jplannnou/gundo-workflows/.github/workflows/reusable-build-sign.yml@v1
    with:
      gcp-project: gundo-content-engine
      service: gundo-engine
      dockerfile: backend/Dockerfile
      workload-identity-provider: projects/744494884826/locations/global/workloadIdentityPools/github/providers/github-provider
      service-account: ci-deploy@gundo-content-engine.iam.gserviceaccount.com

  deploy:
    needs: build
    uses: jplannnou/gundo-workflows/.github/workflows/reusable-deploy-cloudrun.yml@v1
    with:
      gcp-project: gundo-content-engine
      service: gundo-engine
      image: ${{ needs.build.outputs.image }}
      workload-identity-provider: projects/744494884826/locations/global/workloadIdentityPools/github/providers/github-provider
      service-account: ci-deploy@gundo-content-engine.iam.gserviceaccount.com
      runtime-service-account: gundo-engine-runtime@gundo-content-engine.iam.gserviceaccount.com
      memory: '4Gi'
      max-p95-latency-ms: 2000
    secrets:
      FEEDBACK_HUB_API_KEY: ${{ secrets.FEEDBACK_HUB_API_KEY }}
```

See [docs/ONBOARDING.md](docs/ONBOARDING.md) for the full setup (WIF provider, IAM bindings, secrets, etc.).

## Docker cache hygiene on self-hosted runners

`scripts/install-runner-docker-cache-guard.sh --dry-run` prints the exact hook,
systemd drop-in and state files that would be installed. It performs no Docker
operation. The cleaner remains deferred until every listed listener has loaded
the hook in its actual process environment. `--apply` only stages files. A
separate `--apply --activate-idle-runners <token>` is allowed only after an
external quiescence token confirms dispatch was stopped; it rechecks for a
`Runner.Worker` before every stop and start. The installer never drains queues,
restarts an active job, changes groups, or deletes containers, volumes or
worktrees. It also never runs cache cleanup itself.

## Free security gate for private repositories

Private repositories call the dedicated workflow from their own scheduled or pull-request workflow. Organization repositories pass `gundo-local`; private personal repositories pass `jp-local`.

```yaml
name: Private security

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '17 6 * * 1'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  scan:
    uses: jplannnou/gundo-workflows/.github/workflows/reusable-private-security.yml@v1
    with:
      runner-label: gundo-local
```

The reusable workflow always adds the `self-hosted` label, does not upload private SARIF, and uses no paid security service. Trivy gates critical dependency and configuration findings plus secrets in current files; the open-source Gitleaks CLI scans Git history. A failed scan creates or updates one repository issue, then leaves the check red. Tool releases and third-party actions are versioned and checksum/SHA verified.

### Cloud Build guard

```yaml
jobs:
  cloudbuild-guard:
    uses: jplannnou/gundo-workflows/.github/workflows/reusable-cloudbuild-guard.yml@v1
    with:
      runner-label: gundo-local
```

Fails when a step reads a `/workspace` file that another step writes only right before exiting non-zero. Cloud Build starts no further step after a failure without `allowFailure`, so that reader (a "handle conflict" or "retry" step) never runs. Fix it by removing the rescue or by resolving the problem before the failing step. Enable it once the repo's `cloudbuild*.yaml` passes: `scripts/cloudbuild-dead-rescue-guard.mjs` runs locally on a JSON copy (`npx yaml@2.9.1 --json --single < cloudbuild.yaml`).

### Deploy convergence watchdog

```yaml
name: Deploy convergence
on:
  schedule:
    - cron: "*/30 * * * *"
  workflow_dispatch:

permissions:
  contents: read
  actions: read
  issues: write

jobs:
  convergence:
    uses: jplannnou/gundo-workflows/.github/workflows/reusable-deploy-convergence.yml@v1
    with:
      runner-label: gundo-light                # optional; defaults to gundo-light
      health_url: https://servicio.example.com/health
      sha_field: commit                       # dotted path to the full SHA in the health JSON
      deploy_workflow: Deploy
      certifying_workflows: CI,Seguridad privada
      grace_minutes: 45
      ignore_paths: |
        docs/**
        **/*.md
```

Every 30 minutes it reads the commit the service reports at `health_url` and the head of the default branch. It is converged when they are equal, when the head is already contained in what is served, or when every file that differs matches `ignore_paths`. Otherwise, once the oldest undeployed relevant commit is older than `grace_minutes`, it opens (or updates) **one** issue labelled `deploy-sin-converger` that names the cause from the runs of the head SHA: a green `Deploy` that never promoted (the `workflow_run` gate skipped, so the green is false), the job and step that failed (exact-SHA gate, Cloud Build after approval), a runner queue since a given time, a certifying workflow that is not green, or no `Deploy` run at all. When the service converges it comments and closes that issue. An unreadable health endpoint counts as not converged and the issue says so.

It uses only the caller's `GITHUB_TOKEN` (`contents: read`, `actions: read`, `issues: write`): no cloud credentials and no secrets, enforced by `scripts/validate-workflow-contracts.sh`. The caller file must live on the default branch (GitHub only fires `schedule` there). Set `dry_run: true` to log the issue it would open without writing anything; the logic is in `scripts/deploy-convergence.mjs` and runs locally with `GITHUB_REPOSITORY=owner/repo HEALTH_URL=... SHA_FIELD=commit DEPLOY_WORKFLOW=Deploy node scripts/deploy-convergence.mjs --dry-run`. Full example: `docs/examples/deploy-convergence-caller.yml`.

## Versioning

This repo follows semver via git tags:

- `v1.2.3` — exact pin (reproducible)
- `v1` — major tag, moves forward on minor/patch releases (recommended for consumers)
- `main` — do not use from consumers

Consumer repos pin `@v1` and get improvements automatically. Breaking changes cut a new major.

## Design principles

1. **DRY radical** — any change to how we build, deploy, or observe happens in one repo.
2. **Zero long-lived secrets** — everything is WIF/OIDC or short-lived token.
3. **Fail-safe by default** — canary watch blocks promotion if SLO breaks.
4. **Observable** — every deploy writes to the DevOps dashboard in Command Center.
5. **Progressive enhancement** — new capabilities are opt-in flags, existing callers stay green.

See [docs/ADR/001-reusable-workflows.md](docs/ADR/001-reusable-workflows.md) for the rationale.

## Status

- [x] Fase 0 · Estructura base + reusable workflows (in review)
- [ ] Fase 1 · Piloto en Gundo Engine
- [ ] Fase 2 · Rollout a Finance, Radar, JP Assistant, Feedback Hub BE
- [ ] Fase 3 · Frontends con WIF + preview deploys
- [ ] Fase 4 · Libs con semantic-release
- [ ] Fase 5 · Supply chain hardening (Binary Authorization)
- [ ] Fase 6 · DevOps dashboard en Command Center
