# Changelog

All notable changes to `gundo-workflows` are documented here.

## [Unreleased]

### Added
- `reusable-cloudbuild-guard.yml` + `scripts/cloudbuild-dead-rescue-guard.mjs`: opt-in guard against dead rescue steps in `cloudbuild*.yaml`. A step that writes a `/workspace` file and then exits non-zero (without `allowFailure`) leaves it for nobody: Cloud Build starts no further step, so the "Handle Service Deploy Conflicts" / "Retry Service Deploy" steps that read `/workspace/.deploy_error` never ran. Found on 06-dic-2026 when a secret→literal type change blocked the nutritional-engine-api deploy. Run against every default-branch cloudbuild on that date, it flags exactly the four repos with the pattern (genie-api, gundo-payments-api, gundo-ecommerce-ui, nutritional-engine-api) and passes mastra-nutritional-plan-ai (3 files) and gundo-user-engine-api. Covered by `scripts/test-cloudbuild-dead-rescue-guard.mjs`.
- `reusable-ci.yml`, `reusable-deploy-firebase.yml`, `reusable-publish-npm.yml`: new input `node-version-file` (default `.nvmrc`, relative to the repo root). When the file exists its first line decides the Node version and wins over `node-version`, so CI runs on the same Node as the repo's runtime instead of the reusable's default. `node-version` (still `'22'`) is the fallback for repos without the file; pass `node-version-file: ''` to force it. An alias such as `lts/*` fails the step instead of reaching setup-node. No current consumer changes version: `gundo-user-engine-api` has `.nvmrc` = 22 and the others have no `.nvmrc` (checked 29-oct-2026). Contract and behaviour covered by `scripts/test-node-version-resolution.mjs`.

### Fixed
- Self-hosted runner Docker cache hygiene now coordinates with GitHub Actions
  job admission through one `flock`. The cleaner defers without Docker mutation
  for an active or unknown `Runner.Worker` state, a busy cleaner, or incomplete
  listener-hook activation. The installer defaults to a non-mutating dry-run;
  its explicit idle activation refuses to restart runners while jobs exist.
- `reusable-deploy-cloudrun.yml`: point the Feedback Hub reporter default at the live `gundo-feedback-api` service. The previous `gundo-content-engine` service was retired, so every lifecycle event returned HTTP 404 while deploys continued without DORA telemetry.
- All reusable workflows now use `google-github-actions/setup-gcloud@v3`, whose action runtime is Node 24. This removes the Node 20 deprecation warning before GitHub disables that runtime.
- `reusable-deploy-cloudrun.yml`: **barrido de tags `canary-*` huérfanos de runs anteriores**, más `timeout-minutes: 30` en el step de despliegue. Cierra el hueco que dejaban abiertos los tres arreglos previos de limpieza (`5c9cfeed` untag en promote/rollback, `815bacaa` limpieza al cancelar, `e4f545e` tag calculado antes de gcloud): **los tres son AUTOLIMPIEZA** — cada run retira solo su propio `canary-<sha>` — así que ninguno cubre los caminos en los que el job deja de existir sin ejecutar nada, ni siquiera los `always()` (runner self-hosted apagado o reiniciado, job agotado por timeout mientras `gcloud run deploy` está bloqueado esperando al plano de control). Y como ningún run miraba los tags de otros runs, **un solo escape se volvía permanente**. Medido en vivo el 15-ago-2026: 29 tags huérfanos supervivientes — 17 en `genie-ui` (2-7 de mayo, anteriores a toda limpieza), 11 en `genie-api` (10-11 de julio, con revisiones que tardaron entre 3h30m y 9h52m en aprovisionar: `Deploying revision succeeded in 9h52m14.38s`) y 1 en `gundo-ecommerce-ui` (29 de julio). Ahora cada despliegue barre primero lo que quedó colgado, así que un escape se cura en el despliegue siguiente en vez de quedarse para siempre. El barrido nunca hace fallar el deploy (`continue-on-error`) y solo retira tags al 0% de tráfico y con más de 60 minutos de vida, de modo que no puede tocar un canary en vuelo.
- `reusable-deploy-cloudrun.yml`: pass deploy flags as a bash array (one per line via `$RUNNER_TEMP/deploy-flags.txt` + `mapfile -t flags` + `"${flags[@]}"`) instead of as a single string interpolated raw via `${{ steps.flags.outputs.flags }}`. The old approach let bash re-parse `--set-env-vars` values: any `|` (pipe) or `||` (logical OR) in a value was treated as a shell operator. Engine PR #48 hit this on `SELLER_NOTIFICATION_PHONES=phone1|phone2` — the deploy step exited with code 127 ("command not found") because bash truncated the gcloud command at the first `|`, executed the suffix as a separate command, and the `--tag=canary-X` flag never reached gcloud (revision was created, but with no tag → unable to capture by tag → step failed). Same trap was waiting for any consumer using `env-vars-separator: '||'` (Feedback Hub for `ALLOWED_ORIGINS`). Array expansion preserves each token verbatim, so values may now contain any shell metacharacter without escaping. Discovered 2026-05-08 on Engine migration; Radar pilot worked only because its env values are pipe-free.
- `reusable-deploy-cloudrun.yml`: resolve the new canary revision by tag (jq filter on `status.traffic[].tag`) instead of `status.traffic[0].revisionName`. After `gcloud run deploy --no-traffic --tag=canary-X`, the first traffic entry is still the **previous** revision serving 100%, not the newly created canary. The old code captured the wrong revision, so the subsequent promote step ran `--to-revisions=<previous>=100 --remove-tags=canary-X` — effectively a no-op that stripped the canary tag and left the new revision orphaned at 0%. Discovered 2026-05-08 on the Radar pilot migration (jplannnou/Gundo_Radar#42) where the deploy "succeeded" but the new code never received traffic. The new lookup mirrors what the Radar/Engine/Feedback inline `ci.yml` jobs always did. Includes a 5-retry loop with 3s backoff so eventual consistency on `status.traffic` doesn't cause a false negative on fast deploys.
- `reusable-deploy-cloudrun.yml`: remove `canary-<sha>` tag after promote/rollback to prevent revisions from being pinned indefinitely. Pinned tags kept old revisions running 24/7 even when a service template was updated to safe defaults — the bug surfaced as €76/day Cloud Run bleed across Engine + Radar + Finance + Genie in May 2026 (122 stale canary tags accumulated). Promote now uses `--to-revisions=$REV=100 --remove-tags=$TAG` (atomic), rollback uses the same pattern when restoring the stable revision. Behavior is unchanged for consumers; cleanup happens transparently.
- `reusable-deploy-cloudrun.yml`: added an `if: always()` cleanup step that runs `--remove-tags` even when the job is cancelled mid-flight (concurrency `cancel-in-progress`, manual cancel, runner timeout). Without this guard, a cancelled deploy that already created the canary revision would leave the tag pinned forever — same end state as the pre-fix bug. Edge case discovered 2026-05-08 when consecutive merges to `main` cancelled an in-progress Engine deploy and orphaned `canary-1820f93`. Idempotent: `--remove-tags` on a missing tag is a no-op.

### Added
- `reusable-deploy-cloudrun.yml`: 7 new optional inputs to cover the flag surface used by Engine, Radar and Feedback Hub before they migrate off their inline `ci.yml` deploy jobs:
  - `cpu-boost` (boolean, default false) — `--cpu-boost`
  - `session-affinity` (boolean, default false) — `--session-affinity`
  - `allow-unauthenticated` (boolean, default false) — emits `--allow-unauthenticated` when true, `--no-allow-unauthenticated` when false (secure by default)
  - `vpc-connector` (string, default '') — `--vpc-connector=<name>`
  - `vpc-egress` (string, default '') — `--vpc-egress=all-traffic|private-ranges-only`
  - `cloudsql-instances` (string, default '') — `--add-cloudsql-instances=<list>`
  - `port` (string, default '') — `--port=<n>` (Cloud Run defaults to 8080 when omitted)
- `reusable-deploy-cloudrun.yml`: new input `env-vars-separator` (default `,`). Pass `||` (or any non-comma char) when env values contain commas (URLs, allow-lists). The step prepends gcloud's `^<sep>^` sentinel automatically. Mirrors the existing pattern used in `gundo-feedback/cloudbuild.yaml` for `ALLOWED_ORIGINS`.
- `reusable-deploy-cloudrun.yml`: new input `verify-signature` (boolean, default `true`). Set to `false` when the image was built outside `reusable-build-sign.yml` (e.g. plain `gcloud builds submit` with no Cosign step). Required for the Engine / Radar / Feedback Hub migration pilot because their existing `cloudbuild.yaml` build pipelines do not yet sign images. Tech debt: those repos should add a Cosign sign step to their Cloud Build config and flip this back to `true`.

### Added
- `reusable-deploy-cloudrun.yml`: new input `public-access` (bool, default `false`). When `true`, grants `allUsers/run.invoker` at the **service level** before the canary deploy. Idempotent. Prevents the silent prod outage that occurs when a tag-pinned `allUsers` binding is removed via `--remove-tags`. See incident memory `incident-cloud-run-remove-tags-strips-iam-2026-05-08.md` (gundo-ecommerce-ui PR #377 admin merge took prod down ~5min). Public B2C services (gundo-ecommerce-ui, ultrapersonalizacion.gundo.life, etc.) should set `public-access: true`. Internal/private services keep the default `false`.
- Initial repo structure (Fase 0 of the Deploy Unificado Gundo plan).
- `reusable-ci.yml` — lint + typecheck + build + test + Trivy scan matrix over pnpm workspaces.
- `reusable-build-sign.yml` — Docker build + push to Artifact Registry + Cosign keyless sign + SPDX SBOM via syft + image scan.
- `reusable-deploy-cloudrun.yml` — canary deploy with SLO-watched auto-rollback, reports lifecycle to Feedback Hub.
- `reusable-deploy-firebase.yml` — Firebase Hosting deploy using Workload Identity Federation.
- `reusable-preview.yml` — per-PR Cloud Run preview revisions (tagged, zero traffic).
- `reusable-publish-npm.yml` — semantic-release publish to GitHub Packages.
- `actions/deploy-reporter/` — composite action to report deploy lifecycle events.
- `cloudbuild/cloudbuild.template.yaml` — templated Cloud Build pipeline for non-GHA repos.
- `scripts/canary-watch.sh` — Cloud Monitoring SLO watcher with consecutive-breach logic.
- `scripts/report-deployment.sh` — POST lifecycle events to Feedback Hub DevOps endpoint.
- `scripts/cleanup-pr-tags.sh` — removes `pr-<n>` tags when PRs close.
- `docs/README.md`, `docs/ONBOARDING.md`, `docs/ADR/001-reusable-workflows.md`, `docs/examples/engine-ci.yml`.

### Pending before tagging `v1`
- First pilot run on Gundo Engine (validate SLO watcher with real Cloud Monitoring data).
- Intentional rollback drill (verify auto-rollback path end-to-end).
- Feedback Hub `/api/devops/deployments` endpoint live in production.
