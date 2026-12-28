#!/usr/bin/env bash
set -euo pipefail

readonly WORKFLOW='.github/workflows/reusable-deploy-cloudrun.yml'
readonly PRIVATE_SECURITY_WORKFLOW="${PRIVATE_SECURITY_WORKFLOW:-.github/workflows/reusable-private-security.yml}"
readonly FEEDBACK_HUB_URL='https://gundo-feedback-api-744494884826.us-central1.run.app'
readonly RETIRED_FEEDBACK_HUB_URL='https://gundo-content-engine-xlpp333cua-uc.a.run.app'

if ! grep -Fq "default: '$FEEDBACK_HUB_URL'" "$WORKFLOW"; then
  echo "::error file=$WORKFLOW::Feedback Hub default must point to the live gundo-feedback-api service"
  exit 1
fi

if grep -RFn "$RETIRED_FEEDBACK_HUB_URL" .github actions docs README.md; then
  echo '::error::Retired Feedback Hub service URL is still referenced'
  exit 1
fi

legacy_google_actions=$(grep -REn 'google-github-actions/(auth|setup-gcloud)@v[012]([^0-9]|$)' .github || true)
if [[ -n "$legacy_google_actions" ]]; then
  printf '%s\n' "$legacy_google_actions"
  echo '::error::Google GitHub Actions must use a Node 24-compatible major'
  exit 1
fi

private_security_source="$(< "$PRIVATE_SECURITY_WORKFLOW")"

if ! grep -Fq 'runs-on: [self-hosted, "${{ inputs.runner-label }}"]' <<< "$private_security_source"; then
  echo "::error file=$PRIVATE_SECURITY_WORKFLOW::Private scans must always require a self-hosted runner"
  exit 1
fi

if grep -En 'runs-on:.*(ubuntu|windows|macos)-' <<< "$private_security_source"; then
  echo "::error file=$PRIVATE_SECURITY_WORKFLOW::Private scans must not use GitHub-hosted runners"
  exit 1
fi

if grep -En '(security-events:|upload-sarif|codeql-action)' <<< "$private_security_source"; then
  echo "::error file=$PRIVATE_SECURITY_WORKFLOW::Private scans must not depend on paid GHAS/SARIF upload"
  exit 1
fi

if grep -En 'uses: [^ ]+@(master|main|v[0-9]+([.]|$))' <<< "$private_security_source"; then
  echo "::error file=$PRIVATE_SECURITY_WORKFLOW::Third-party actions must be pinned to a full commit SHA"
  exit 1
fi

for contract in 'fetch-depth: 0' 'trivy fs' '--include-dev-deps' 'gitleaks git' 'node .gundo-workflows/scripts/scan-git-history.mjs --log-opts=' 'Discard a partial clone left by another workflow' 'GUNDO_SYNTHETIC_SECRET' 'issues: write' 'escaneo local fallido' 'Install verified Trivy with retry' '--retry 5' 'checksums.txt' 'Trivy checksum verification failed' "*) baseline='' ;;"; do
  if ! grep -Fq -- "$contract" <<< "$private_security_source"; then
    echo "::error file=$PRIVATE_SECURITY_WORKFLOW::Missing private security contract: $contract"
    exit 1
  fi
done

# Semgrep solo puede ser diff-aware en pull_request y merge_group. En push, cron
# y dispatch tiene que escanear el arbol completo: es el unico sitio donde se ve
# un hallazgo que ya estaba en la rama por defecto (el contrato de arriba exige
# que el resto de eventos caiga a `baseline=''`). Y la base solo se usa si
# existe en el clon; si no, se escanea todo en lugar de nada.
semgrep_baselines=$(grep -n -- '--baseline-commit' <<< "$private_security_source" | grep -Ev '^[0-9]+: *#' || true)
if [[ "$(grep -c . <<< "$semgrep_baselines")" -ne 1 ]] \
  || ! grep -Fq 'baseline_args=(--baseline-commit "$baseline")' <<< "$semgrep_baselines" \
  || ! grep -Fq 'git cat-file -e "${baseline}^{commit}"' <<< "$private_security_source"; then
  echo "::error file=$PRIVATE_SECURITY_WORKFLOW::Semgrep diff-aware debe limitarse a PR y merge queue, con la base verificada"
  exit 1
fi

# Ningun reusable puede resolver a un runner de pago. Tres invariantes, todas
# fail-closed, porque el fallo que las motiva era invisible: `lint-reusable.yml`
# tenia `default: ubuntu-latest` en el input `runner`, y los consumidores que se
# olvidaban de declararlo se iban a minutos facturados sin ninguna senal en su
# propio YAML. Solo se veia mirando `runner_name` en los jobs ya ejecutados.
shopt -s nullglob
for reusable in .github/workflows/reusable-*.yml; do
  if grep -En '^ *runs-on:.*(ubuntu|windows|macos)-' "$reusable"; then
    echo "::error file=$reusable::Los reusables no pueden usar runners GitHub-hosted"
    exit 1
  fi

  if ! grep -Eq '^ *runs-on: \[self-hosted' "$reusable"; then
    echo "::error file=$reusable::runs-on debe empezar por [self-hosted, ...] para no poder caer en un runner de pago"
    exit 1
  fi

  if grep -A8 -E '^      runner(-label)?:' "$reusable" | grep -Eq "default: *['\"]?(ubuntu|windows|macos)-"; then
    echo "::error file=$reusable::El input de runner no puede tener default alojado; usa required: true"
    exit 1
  fi
done
shopt -u nullglob

# Nada de descargas de raw.githubusercontent.com en tiempo de ejecucion.
#
# El 12-09-2026 ese dominio devolvio 503 a ratos (medido desde WSL:
# 503 503 503 200 200 200, con githubstatus en "operativo") y tumbo dos
# despliegues de gundo-user-engine-api por dos pasos que lo usaban sin decirlo:
# `sigstore/cosign-installer` (baja la clave de sigstore de ahi) y
# `setup-gcloud` sin `skip_install` (baja `versions.json` de ahi). Todos los
# consumidores corren en runners de la misma WSL con gcloud instalado.
# Se ignoran los comentarios, que es donde se explica el porque.
fragile_downloads=$(grep -REn 'sigstore/cosign-installer|raw\.githubusercontent\.com' .github actions \
  | grep -Ev '^[^:]+:[0-9]+: *#' || true)
if [[ -n "$fragile_downloads" ]]; then
  printf '%s\n' "$fragile_downloads"
  echo '::error::Descarga fragil de raw.githubusercontent.com (cosign-installer o URL directa): usa releases de github.com con SHA-256 fijado'
  exit 1
fi

# Cada setup-gcloud debe llevar `skip_install: true` en su bloque `with:`.
# awk POSIX a proposito (sin ENDFILE de gawk): la WSL de los runners trae mawk.
gcloud_without_skip=$(awk '
  FNR == 1 { if (pending != "") print pending; pending = "" }
  /^[[:space:]]*#/ { next }
  pending != "" {
    if ($0 ~ /skip_install:[[:space:]]*true[[:space:]]*$/) { pending = ""; next }
    if ($0 ~ /^[[:space:]]*- / || $0 ~ /^[[:space:]]*$/) { print pending; pending = "" }
  }
  /google-github-actions\/setup-gcloud@/ { pending = FILENAME ":" FNR }
  END { if (pending != "") print pending }
' .github/workflows/*.yml actions/*/action.yml 2>/dev/null || true)
if [[ -n "$gcloud_without_skip" ]]; then
  printf '%s\n' "$gcloud_without_skip"
  echo '::error::setup-gcloud sin skip_install: true baja versions.json de raw.githubusercontent.com en cada ejecucion'
  exit 1
fi

# Vigilantes (convergencia de deploy y workflows programados en rojo): corren en
# el repo del llamador con SU GITHUB_TOKEN y nada mas. Si un dia ganan
# `id-token`, un secreto o un login de nube, dejan de ser vigilantes inofensivos
# y pasan a ser una puerta a produccion que corre varias veces al dia; por eso el
# contrato es cerrado y no una lista negra de permisos. Se ignoran los
# comentarios, que es donde se explica el porque.
#
# Argumentos: ruta del reusable, tema (sale en los mensajes: "El vigilante de
# <tema>") y nombre del script de scripts/ que debe ejecutar.
check_watchdog_contract() {
  local workflow="$1" topic="$2" script="$3"
  local subject="El vigilante de $topic"

  if [[ ! -f "$workflow" ]]; then
    echo "::error file=$workflow::Falta el reusable del vigilante de $topic"
    exit 1
  fi
  local code permissions run_interpolation
  code="$(grep -Ev '^[[:space:]]*#' "$workflow" || true)"

  permissions=$(awk '
    /^permissions:[[:space:]]*$/ { in_block = 1; next }
    in_block && /^[^[:space:]#]/ { in_block = 0 }
    in_block && /^[[:space:]]+[^[:space:]#]/ { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, ""); print }
  ' <<< "$code" | sort | paste -sd, -)
  if [[ "$permissions" != 'actions: read,contents: read,issues: write' ]] \
    || [[ "$(grep -Ec '^[[:space:]]*permissions:' <<< "$code")" -ne 1 ]]; then
    echo "::error file=$workflow::$subject solo puede usar permissions contents: read, actions: read e issues: write, una sola vez y a nivel de workflow (encontrado: ${permissions:-ninguno})"
    exit 1
  fi

  if grep -En 'id-token|secrets[.:]|google-github-actions/|aws-actions/|workload_identity_provider|credentials_json|AWS_(ACCESS|SECRET)' <<< "$code"; then
    echo "::error file=$workflow::$subject no puede usar credenciales de nube, id-token ni secretos: solo el GITHUB_TOKEN del llamador"
    exit 1
  fi

  if ! grep -Fq 'GITHUB_TOKEN: ${{ github.token }}' <<< "$code"; then
    echo "::error file=$workflow::$subject debe recibir GITHUB_TOKEN de github.token"
    exit 1
  fi

  if ! grep -Fq "node .gundo-workflows/scripts/$script" <<< "$code"; then
    echo "::error file=$workflow::$subject debe ejecutar scripts/$script"
    exit 1
  fi

  # Los inputs llegan por `env`; interpolarlos en un `run:` permitiria inyectar
  # comandos desde un valor con comillas o `$(...)`.
  run_interpolation=$(awk '
    /^[[:space:]]*run:/ {
      match($0, /^[[:space:]]*/); run_indent = RLENGTH; in_run = ($0 ~ /run:[[:space:]]*[|>]/)
      if ($0 ~ /\$\{\{/) print FNR ": " $0
      next
    }
    in_run {
      match($0, /^[[:space:]]*/)
      if ($0 !~ /^[[:space:]]*$/ && RLENGTH <= run_indent) { in_run = 0; next }
      if ($0 ~ /\$\{\{/) print FNR ": " $0
    }
  ' <<< "$code" || true)
  if [[ -n "$run_interpolation" ]]; then
    printf '%s\n' "$run_interpolation"
    echo "::error file=$workflow::Un run: del vigilante interpola \${{ }}; pasa el valor por env"
    exit 1
  fi
}

check_watchdog_contract \
  "${CONVERGENCE_WORKFLOW:-.github/workflows/reusable-deploy-convergence.yml}" \
  'convergencia' 'deploy-convergence.mjs'
check_watchdog_contract \
  "${RED_STREAK_WORKFLOW:-.github/workflows/reusable-scheduled-red-streak.yml}" \
  'programados en rojo' 'scheduled-red-streak.mjs'

echo 'Workflow contracts are current.'
