#!/usr/bin/env node
// Guarda: ningún paso de Cloud Build puede depender de un archivo que otro paso
// escribe justo antes de salir con error.
//
// Cloud Build no arranca ningún paso más cuando uno falla sin `allowFailure`.
// Un paso que escribe /workspace/.deploy_error y hace `exit 1` deja ese archivo
// para nadie: el «rescate» que lo lee (manejar el conflicto, reintentar) no
// llega a correr. Eso pasó en nutritional-engine-api el 06-dic-2026: el deploy
// cayó por un cambio de tipo de variable y los pasos «Handle Service Deploy
// Conflicts» y «Retry Service Deploy», que parecían cubrirlo, eran código
// muerto en cuatro repos (genie-api, gundo-payments-api, gundo-ecommerce-ui y
// el propio NE).
//
// Uso: node cloudbuild-dead-rescue-guard.mjs --label <archivo.yaml> <archivo.json>
// El JSON es el cloudbuild ya parseado (la reusable lo convierte con la CLI de
// `yaml`). Sale con 1 y una anotación ::error por cada rescate muerto.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const WRITE = /(?:^|[^<>&])>>?\s*["']?\/workspace\/(\.[\w.-]+)/g;
const OPEN = /^\s*(?:if|case|while|until|for)\b/;
const CLOSE_AT_END = /(?:^|[;\s])(?:fi|esac|done)\s*$/;
const CLOSE = /^\s*(?:fi|esac|done)\b/;
const BRANCH = /^\s*(?:else|elif)\b|;;\s*$/;
const HARD_EXIT = /^\s*exit\s+[1-9]\d*\s*$/;

function stepScript(step) {
  const args = Array.isArray(step.args) ? step.args : [];
  return [step.script ?? "", ...args].filter((a) => typeof a === "string").join("\n");
}

function tolerates(step) {
  if (step.allowFailure === true) return true;
  return Array.isArray(step.allowExitCodes) && step.allowExitCodes.some((c) => Number(c) !== 0);
}

/**
 * Archivos de /workspace que el paso escribe en un tramo que termina, sin
 * condición, en un `exit` distinto de 0: solo existen cuando el paso falla.
 */
export function failureOnlyMarkers(script) {
  const lines = script.split("\n");
  const markers = new Set();
  lines.forEach((line, index) => {
    for (const match of line.matchAll(WRITE)) {
      let depth = 0;
      for (const next of lines.slice(index + 1)) {
        if (depth === 0 && (CLOSE.test(next) || BRANCH.test(next))) break;
        if (OPEN.test(next) && !CLOSE_AT_END.test(next)) depth += 1;
        else if (CLOSE.test(next)) depth -= 1;
        if (depth === 0 && HARD_EXIT.test(next)) {
          markers.add(match[1]);
          break;
        }
      }
    }
  });
  return markers;
}

/** Devuelve un hallazgo por cada paso que lee un marcador de fallo de otro. */
export function findDeadRescues(build) {
  const steps = Array.isArray(build?.steps) ? build.steps : [];
  const named = steps.map((step, i) => ({ step, name: step.id ?? `#${i}`, script: stepScript(step) }));
  const findings = [];
  for (const writer of named) {
    if (tolerates(writer.step)) continue;
    for (const marker of failureOnlyMarkers(writer.script)) {
      for (const reader of named) {
        if (reader === writer || !reader.script.includes(`/workspace/${marker}`)) continue;
        findings.push({ writer: writer.name, reader: reader.name, marker });
      }
    }
  }
  return findings;
}

function main(argv) {
  const labelAt = argv.indexOf("--label");
  const label = labelAt >= 0 ? argv[labelAt + 1] : undefined;
  const file = argv.filter((_, i) => i !== labelAt && i !== labelAt + 1)[0];
  if (!file) {
    console.error("uso: cloudbuild-dead-rescue-guard.mjs [--label <yaml>] <cloudbuild.json>");
    return 2;
  }
  const findings = findDeadRescues(JSON.parse(readFileSync(file, "utf8")));
  const shown = label ?? file;
  for (const f of findings) {
    console.log(
      `::error file=${shown}::Rescate muerto: «${f.reader}» lee /workspace/${f.marker}, que «${f.writer}» ` +
        `solo escribe justo antes de salir con error. Cloud Build no arranca más pasos tras un fallo sin ` +
        `allowFailure, así que «${f.reader}» nunca corre con ese archivo. Quita el rescate o resuélvelo ` +
        `antes del paso que falla.`,
    );
  }
  if (findings.length === 0) console.log(`${shown}: sin rescates muertos`);
  return findings.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
