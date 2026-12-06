import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { failureOnlyMarkers, findDeadRescues } from "./cloudbuild-dead-rescue-guard.mjs";

const bash = (...lines) => ({ entrypoint: "bash", args: ["-c", lines.join("\n")] });

// Forma real de nutritional-engine-api, genie-api, payments y ecommerce-ui
// antes del 06-dic-2026 (recortada a lo que importa).
const deploy = {
  id: "Deploy to Cloud Run",
  ...bash(
    "set -euo pipefail",
    'env_vars=$(cat /workspace/.env_vars)',
    'if ! output=$(gcloud run deploy "${deploy_args[@]}" 2>&1); then',
    '  echo "${output}" > /workspace/.deploy_error',
    '  echo "${output}" >&2',
    "  exit 1",
    "fi",
  ),
};
const handle = {
  id: "Handle Service Deploy Conflicts",
  waitFor: ["Deploy to Cloud Run"],
  ...bash("if [ ! -f /workspace/.deploy_error ]; then", "  exit 0", "fi", "output=$(cat /workspace/.deploy_error)"),
};
const retry = {
  id: "Retry Service Deploy",
  waitFor: ["Handle Service Deploy Conflicts"],
  ...bash("if [ ! -f /workspace/.deploy_error ]; then", "  exit 0", "fi", "gcloud run deploy svc"),
};

test("el patrón real de deploy + rescate es un rescate muerto, por cada lector", () => {
  const findings = findDeadRescues({ steps: [deploy, handle, retry] });
  assert.deepEqual(
    findings.map((f) => `${f.writer} -> ${f.reader} ${f.marker}`),
    [
      "Deploy to Cloud Run -> Handle Service Deploy Conflicts .deploy_error",
      "Deploy to Cloud Run -> Retry Service Deploy .deploy_error",
    ],
  );
});

test("con allowFailure (o un allowExitCodes no nulo) en el paso que falla, el rescate sí corre", () => {
  assert.deepEqual(findDeadRescues({ steps: [{ ...deploy, allowFailure: true }, handle, retry] }), []);
  assert.deepEqual(findDeadRescues({ steps: [{ ...deploy, allowExitCodes: [1] }, handle] }), []);
  assert.equal(findDeadRescues({ steps: [{ ...deploy, allowExitCodes: [0] }, handle] }).length, 1);
});

test("sin lectores no hay hallazgo: quitar el rescate es un arreglo válido", () => {
  assert.deepEqual(findDeadRescues({ steps: [deploy] }), []);
});

test("un archivo de trabajo seguido de una guarda condicional no es un marcador de fallo", () => {
  const prepare = bash(
    'echo "${env_vars}" > /workspace/.env_vars',
    'if [ -z "${env_vars}" ]; then',
    "  exit 1",
    "fi",
    '[ -s /workspace/.env_vars ] || exit 1',
  );
  assert.deepEqual([...failureOnlyMarkers(prepare.args[1])], []);
  assert.deepEqual(findDeadRescues({ steps: [{ id: "Prepare", ...prepare }, { id: "Deploy", ...deploy }] }), []);
});

test("un marcador escrito en la rama buena de un if/else no cuenta", () => {
  const script = bash(
    "if gcloud run deploy svc; then",
    "  echo ok > /workspace/.deployed",
    "else",
    "  exit 1",
    "fi",
  ).args[1];
  assert.deepEqual([...failureOnlyMarkers(script)], []);
});

test("un if anidado dentro del tramo no confunde el cierre del bloque", () => {
  const script = bash(
    "if ! out=$(gcloud run deploy svc 2>&1); then",
    "  echo \"${out}\" >> /workspace/.err",
    "  if [ -n \"${DEBUG:-}\" ]; then echo debug; fi",
    "  if [ -n \"${VERBOSE:-}\" ]; then",
    "    echo verbose",
    "  fi",
    "  exit 2",
    "fi",
  ).args[1];
  assert.deepEqual([...failureOnlyMarkers(script)], [".err"]);
});

test("la CLI anota cada hallazgo con el archivo YAML y sale con 1; sin hallazgos, con 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "cb-guard-"));
  try {
    const script = new URL("./cloudbuild-dead-rescue-guard.mjs", import.meta.url).pathname.replace(
      /^\/([A-Za-z]:)/,
      "$1",
    );
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ steps: [deploy, handle] }));
    let failed;
    try {
      execFileSync(process.execPath, [script, "--label", "cloudbuild.yaml", bad], { encoding: "utf8" });
    } catch (error) {
      failed = error;
    }
    assert.equal(failed?.status, 1);
    assert.match(failed.stdout, /::error file=cloudbuild\.yaml::Rescate muerto: «Handle Service Deploy Conflicts»/);

    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ steps: [deploy] }));
    const out = execFileSync(process.execPath, [script, "--label", "cloudbuild.yaml", good], { encoding: "utf8" });
    assert.match(out, /sin rescates muertos/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
