#!/usr/bin/env node
// Vigilante de workflows PROGRAMADOS en rojo.
//
// Un workflow con `schedule` falla de noche, cuando nadie mira, y GitHub solo
// avisa por correo al ultimo que toco el cron. Si ese alguien no esta o no lo
// lee, el rojo se queda para siempre. Este vigilante mira los runs `schedule`
// de la rama por defecto y, si un workflow lleva al menos `MIN_FAILURES`
// ejecuciones seguidas fallidas y `MIN_RED_HOURS` horas en rojo, abre (o
// actualiza) UN issue por repo con todos los que estan asi y por que fallan;
// cuando ninguno supera el umbral, lo comenta y lo cierra.
//
// Por que existe: el 06-dic-2026 se vio que «Mobile smoke (storm guard)» de
// gundo-ecommerce-ui llevaba 96 noches en rojo, «Audit nightly» 24 y la
// «Seguridad privada» semanal de genie-api desde el 05-oct, sin que nadie lo
// viera.
//
// Los runs se piden POR WORKFLOW (`/actions/workflows/{id}/runs`) y el nombre
// que se muestra es el del workflow, nunca `run.name`: con `run-name` ese campo
// es el titulo del run, no el del workflow (gundo-workflows#60).
//
// Solo usa el GITHUB_TOKEN del llamador (contents:read, actions:read,
// issues:write). Ninguna credencial de nube, ningun secreto.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TAG = "[scheduled-red-streak]";
const GITHUB_TIMEOUT_MS = 15_000;
const GITHUB_GET_ATTEMPTS = 3;
// Una sola pagina de runs por workflow. Si viene llena y no aparece ningun
// verde, la racha empieza «al menos desde» el run mas antiguo de la pagina.
const RUNS_PAGE_SIZE = 100;
const WORKFLOW_PAGE_SIZE = 100;
const MAX_WORKFLOW_PAGES = 5;
// El cuerpo de un issue admite 65.536 caracteres: con mas workflows en rojo que
// esto se detallan los mas antiguos y el resto se cuenta.
const MAX_LISTED_WORKFLOWS = 40;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9_./-]{1,200}$/;
// Anclada al final: el marcador real es lo ultimo del cuerpo y un nombre de
// workflow con pinta de marcador no puede suplantarlo.
const MARKER_RE = /<!-- scheduled-red-streak:v1 key=([0-9a-f]{12}) set=([0-9a-f]{12}) -->\s*$/;

// En rojo: el workflow fallo de verdad. `cancelled` y `skipped` no son ni verde
// ni rojo (alguien cancelo, o un `if` lo omitio): se saltan sin romper ni sumar.
// `stale` y `action_required` tampoco dicen nada del codigo. Todo lo demas
// (`success`, `neutral`) corta la racha.
const RED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
const NEUTRAL_CONCLUSIONS = new Set(["cancelled", "skipped", "stale", "action_required"]);

export const ISSUE_TITLE = "Workflows programados en rojo";

// ---------------------------------------------------------------------------
// Saneado. Todo valor interpolado (nombres de workflows, jobs y pasos, rutas,
// errores, etiquetas) pasa por aqui: lo escribe un tercero o un fallo, no
// nosotros.
// ---------------------------------------------------------------------------

const secretValues = new Set();
const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

export function registerSecret(value) {
  if (typeof value === "string" && value.length >= 8) secretValues.add(value);
}

function redact(text) {
  let out = text;
  for (const secret of secretValues) out = out.split(secret).join("[redactado]");
  return out
    .replace(TOKEN_PATTERN, "[redactado]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redactado]");
}

// Quita secuencias ANSI, caracteres de control, de formato (bidi, ancho cero,
// etiquetas Unicode), privados y sin asignar, backticks y `::`; colapsa blancos
// y acota la longitud. El resultado va siempre dentro de un code span, donde no
// se renderiza markdown ni se notifican menciones.
export function clean(value, max = 120) {
  let text = value === undefined || value === null ? "" : String(value);
  text = text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/[\u2028\u2029\n\r\t]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "")
    .replace(/`/g, "")
    .replace(/:{2,}/g, ":");
  text = redact(text).replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

const code = (value, max = 120) => `\`${clean(value, max)}\``;

// ---------------------------------------------------------------------------
// Utilidades puras
// ---------------------------------------------------------------------------

export function splitList(text) {
  return String(text ?? "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item !== "" && !item.startsWith("#"));
}

const parseDate = (value) => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};
const hoursBetween = (fromMs, toMs) => Math.max(0, Math.floor((toMs - fromMs) / 3_600_000));
const isoUtc = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const short = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

function runLink(repo, id) {
  const number = Number(id);
  return Number.isSafeInteger(number) && number > 0
    ? `https://github.com/${repo}/actions/runs/${number}`
    : "";
}

// Mas reciente primero. Por fecha de creacion y, a igualdad, por id.
const byNewest = (a, b) =>
  (parseDate(b.created_at) ?? 0) - (parseDate(a.created_at) ?? 0) || Number(b.id) - Number(a.id);

// ---------------------------------------------------------------------------
// Configuracion
// ---------------------------------------------------------------------------

export function readConfig(env) {
  const required = (name) => {
    const value = env[name];
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`${TAG} falta la variable obligatoria ${name}`);
    }
    return value.trim();
  };

  const repository = required("GITHUB_REPOSITORY");
  if (!REPO_RE.test(repository)) {
    throw new Error(`${TAG} GITHUB_REPOSITORY debe ser owner/repositorio`);
  }

  const hoursText = (env.MIN_RED_HOURS ?? "").toString().trim();
  const minRedHours = hoursText === "" ? 72 : Number(hoursText);
  if (!Number.isFinite(minRedHours) || minRedHours < 0) {
    throw new Error(`${TAG} min_red_hours debe ser un numero >= 0`);
  }

  const failuresText = (env.MIN_FAILURES ?? "").toString().trim();
  const minFailures = failuresText === "" ? 3 : Number(failuresText);
  if (!Number.isInteger(minFailures) || minFailures < 1) {
    throw new Error(`${TAG} min_failures debe ser un entero >= 1`);
  }

  const label = (env.LABEL ?? "").trim() || "programado-en-rojo";
  if (!/^[^\p{Cc},]{1,50}$/u.test(label)) {
    throw new Error(`${TAG} label debe tener entre 1 y 50 caracteres, sin comas ni control`);
  }

  const dryRun = /^(1|true|yes)$/i.test((env.DRY_RUN ?? "").toString().trim());
  const token = typeof env.GITHUB_TOKEN === "string" ? env.GITHUB_TOKEN.trim() : "";
  if (token === "" && !dryRun) throw new Error(`${TAG} falta la variable obligatoria GITHUB_TOKEN`);

  const apiBase = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  if (!apiBase.startsWith("https://")) throw new Error(`${TAG} GITHUB_API_URL debe ser https`);

  return {
    apiBase,
    dryRun,
    ignore: new Set(splitList(env.IGNORE_WORKFLOWS)),
    label,
    minFailures,
    minRedHours,
    repository,
    token,
  };
}

// ---------------------------------------------------------------------------
// Cliente de la API de GitHub (solo fetch; sin gh, sin dependencias)
// ---------------------------------------------------------------------------

class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function createGitHub({ apiBase, token, fetchImpl, sleep, dryRun, log }) {
  async function call(method, path, body, context, allow = []) {
    const attempts = method === "GET" ? GITHUB_GET_ATTEMPTS : 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const headers = {
        accept: "application/vnd.github+json",
        "user-agent": "gundo-scheduled-red-streak",
        "x-github-api-version": "2022-11-28",
      };
      if (token) headers.authorization = `Bearer ${token}`;
      const init = { headers, method, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }

      let response;
      try {
        response = await fetchImpl(`${apiBase}${path}`, init);
      } catch (error) {
        if (attempt < attempts) {
          await sleep(1_000 * attempt);
          continue;
        }
        const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
        throw new GitHubError(`${TAG} ${context}: GitHub API ${timedOut ? "agotó el tiempo" : "no respondió"}`);
      }
      if (response.status >= 500 && attempt < attempts) {
        await sleep(1_000 * attempt);
        continue;
      }

      const text = await response.text();
      if (!response.ok && !allow.includes(response.status)) {
        throw new GitHubError(`${TAG} ${context}: GitHub API devolvió HTTP ${response.status}`, response.status);
      }
      let data = null;
      if (text !== "") {
        try {
          data = JSON.parse(text);
        } catch {
          if (response.ok) throw new GitHubError(`${TAG} ${context}: GitHub API devolvió JSON invalido`);
        }
      }
      return { data, status: response.status };
    }
    throw new GitHubError(`${TAG} ${context}: sin respuesta`);
  }

  return {
    get: (path, context, allow) => call("GET", path, undefined, context, allow),
    // En dry-run las escrituras no salen: se cuentan y se muestran.
    async write(method, path, body, context, allow) {
      if (dryRun) {
        log(`${TAG} [dry-run] ${method} ${clean(path, 200)}`);
        return { data: { number: 0 }, status: 200 };
      }
      return call(method, path, body, context, allow);
    },
  };
}

// ---------------------------------------------------------------------------
// Racha
// ---------------------------------------------------------------------------

// `runs` son los runs `schedule` COMPLETADOS de UN workflow en la rama por
// defecto. Devuelve null si no hay ninguno. La racha cuenta desde el run mas
// reciente: los fallos seguidos (saltando cancelled/skipped) hasta el primer
// run que no es ni rojo ni neutral.
export function analyzeStreak(runs, { minFailures, minRedHours, nowMs, pageSize = RUNS_PAGE_SIZE }) {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  const ordered = [...runs].sort(byNewest);
  const failures = [];
  let lastGreen = null;
  for (const entry of ordered) {
    if (RED_CONCLUSIONS.has(entry?.conclusion)) {
      failures.push(entry);
    } else if (NEUTRAL_CONCLUSIONS.has(entry?.conclusion)) {
      continue;
    } else {
      lastGreen = entry;
      break;
    }
  }
  const oldest = failures.at(-1);
  const since = parseDate(oldest?.created_at);
  // Con la pagina llena y sin ningun verde, la racha puede ser mas larga que lo
  // que se ve: se dice «al menos».
  const atLeast = failures.length > 0 && lastGreen === null && runs.length >= pageSize;
  const hours = since === null ? 0 : hoursBetween(since, nowMs);
  return {
    atLeast,
    failures: failures.length,
    hours,
    lastFailure: failures[0] ?? null,
    lastGreen,
    red: failures.length >= minFailures && since !== null && nowMs - since >= minRedHours * 3_600_000,
    since,
  };
}

// ---------------------------------------------------------------------------
// Lectura de GitHub
// ---------------------------------------------------------------------------

async function listWorkflows({ gh, repo }) {
  const workflows = [];
  for (let page = 1; page <= MAX_WORKFLOW_PAGES; page += 1) {
    const { data } = await gh.get(
      `/repos/${repo}/actions/workflows?per_page=${WORKFLOW_PAGE_SIZE}&page=${page}`,
      "listando los workflows del repo",
    );
    const batch = Array.isArray(data?.workflows) ? data.workflows : [];
    workflows.push(...batch);
    const total = Number.isSafeInteger(data?.total_count) ? data.total_count : workflows.length;
    if (batch.length < WORKFLOW_PAGE_SIZE || workflows.length >= total) break;
  }
  return workflows;
}

const basename = (path) => String(path ?? "").split("/").at(-1);

function isIgnored(workflow, ignore) {
  if (ignore.size === 0) return false;
  const name = typeof workflow.name === "string" ? workflow.name.trim() : "";
  return ignore.has(name) || ignore.has(workflow.path) || ignore.has(basename(workflow.path));
}

async function readScheduleRuns({ gh, repo, workflow, branch }) {
  const { data } = await gh.get(
    `/repos/${repo}/actions/workflows/${workflow.id}/runs?event=schedule&branch=${encodeURIComponent(branch)}&status=completed&per_page=${RUNS_PAGE_SIZE}`,
    "listando los runs programados de un workflow",
  );
  // El emparejamiento es por `workflow_id`, nunca por `run.name`.
  return (Array.isArray(data?.workflow_runs) ? data.workflow_runs : []).filter(
    (entry) => Number(entry?.workflow_id) === workflow.id,
  );
}

// Primer job y paso fallidos del ultimo fallo. Una lectura que falla no tumba el
// aviso: el workflow sigue en rojo aunque no se sepa donde.
async function readFirstFailure({ gh, repo, run: failed }) {
  const id = Number(failed?.id);
  if (!Number.isSafeInteger(id) || id <= 0) return { unreadable: true };
  let jobs;
  try {
    const { data } = await gh.get(
      `/repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`,
      "listando los jobs del ultimo fallo",
    );
    jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  } catch {
    return { unreadable: true };
  }
  const isRed = (item) => RED_CONCLUSIONS.has(item?.conclusion);
  const job = jobs.find(isRed) ?? jobs.find((item) => item?.conclusion === "cancelled");
  if (!job) return { job: null };
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const step = steps.find(isRed) ?? steps.find((item) => item?.conclusion === "cancelled");
  return { job, step };
}

async function listOpenIssues({ config, gh, repo }) {
  const { data } = await gh.get(
    `/repos/${repo}/issues?labels=${encodeURIComponent(config.label)}&state=open&per_page=100`,
    "buscando el issue de programados en rojo abierto",
  );
  return (Array.isArray(data) ? data : [])
    .filter((issue) => !issue.pull_request && Number.isSafeInteger(issue.number))
    .sort((a, b) => a.number - b.number);
}

// Si la etiqueta no existe, un issue creado sin ella no se volveria a encontrar
// y cada pasada abriria otro: se crea antes y cualquier fallo distinto de
// "ya existe" (422) aborta en lugar de degradar a un issue sin etiqueta.
async function ensureLabel({ config, gh, repo }) {
  await gh.write(
    "POST",
    `/repos/${repo}/labels`,
    {
      color: "b60205",
      description: "Workflow programado (schedule) en rojo varias noches seguidas",
      name: config.label,
    },
    "creando la etiqueta del vigilante",
    [422],
  );
}

// ---------------------------------------------------------------------------
// Redaccion del issue
// ---------------------------------------------------------------------------

const daysOf = (hours) => Math.floor(hours / 24);

function renderEntry(entry, index, { repo }) {
  const { streak, workflow, failure } = entry;
  const days = daysOf(streak.hours);
  const lead = streak.atLeast ? "al menos " : "";
  const lines = [
    `### ${index + 1}. ${code(workflow.name, 120)} — ${lead}${plural(days, "día", "días")} en rojo`,
    `- Ruta: ${code(workflow.path, 200)}`,
    `- Fallos seguidos: ${lead}**${streak.failures}**`,
    `- En rojo ${streak.atLeast ? "al menos desde" : "desde"}: ${isoUtc(streak.since)} (${lead}${plural(days, "día", "días")}, ${streak.hours} h)`,
  ];
  if (streak.lastGreen) {
    const greenAt = parseDate(streak.lastGreen.created_at);
    const link = runLink(repo, streak.lastGreen.id);
    lines.push(`- Último verde: ${greenAt === null ? "fecha desconocida" : isoUtc(greenAt)}${link ? ` — ${link}` : ""}`);
  } else if (streak.atLeast) {
    lines.push(`- Último verde: no aparece en las últimas ${RUNS_PAGE_SIZE} ejecuciones programadas`);
  } else {
    lines.push("- Último verde: ninguna ejecución programada en verde registrada");
  }
  const last = streak.lastFailure;
  const lastAt = parseDate(last?.created_at);
  const lastLink = runLink(repo, last?.id);
  lines.push(`- Último fallo: ${lastAt === null ? "fecha desconocida" : isoUtc(lastAt)}${lastLink ? ` — ${lastLink}` : ""}`);
  if (failure.unreadable) {
    lines.push("- Primer paso fallido: no se pudieron leer los jobs del último fallo");
  } else if (!failure.job) {
    lines.push("- Primer paso fallido: sin job fallido registrado");
  } else {
    const where = `job ${code(failure.job.name, 80)}${failure.step ? ` > paso ${code(failure.step.name, 80)}` : ""}`;
    lines.push(`- Primer paso fallido: ${where} (${code(failure.step?.conclusion ?? failure.job.conclusion, 30)})`);
  }
  return lines;
}

function renderBody({ branch, config, entries, repo, unreadable }) {
  const lines = [
    "## Workflows programados en rojo",
    "",
    `En ${code(branch, 80)} hay **${plural(entries.length, "workflow programado", "workflows programados")}** (\`schedule\`) con al menos ${plural(config.minFailures, "fallo seguido", "fallos seguidos")} y ${config.minRedHours} h en rojo. ` +
      "Un workflow que falla de noche no avisa a nadie por sí solo: este issue los reúne, el que más días lleva primero.",
    "",
  ];
  const listed = entries.slice(0, MAX_LISTED_WORKFLOWS);
  listed.forEach((entry, index) => lines.push(...renderEntry(entry, index, { repo }), ""));
  if (entries.length > listed.length) {
    lines.push(`Y ${plural(entries.length - listed.length, "workflow más", "workflows más")} en rojo que no se detallan aquí.`, "");
  }
  if (unreadable.length > 0) {
    lines.push(`No se pudieron leer las ejecuciones de: ${unreadable.map((name) => code(name, 80)).join(", ")}.`, "");
  }
  lines.push(
    "### Qué hacer",
    "Abre el log del paso indicado y arregla la causa, o desactiva el workflow si ya no hace falta. " +
      "Relanzarlo a mano no cierra el aviso: solo cuenta la siguiente ejecución programada (`schedule`) en verde. " +
      "Para silenciar uno a propósito, añádelo a `ignore_workflows` en el llamador.",
    "",
    "Las ejecuciones canceladas u omitidas no suman ni cortan la racha. " +
      `Este issue se actualiza solo en cada comprobación y se cierra cuando ningún workflow programado de ${code(branch, 80)} supere el umbral.`,
  );
  return lines.join("\n");
}

const setKey = (entries) => short(entries.map((entry) => entry.workflow.id).sort((a, b) => a - b).join(","));

const withMarker = (body, entries) => `${body}\n\n<!-- scheduled-red-streak:v1 key=${short(body)} set=${setKey(entries)} -->`;

function renderComment({ entries }) {
  const names = entries.slice(0, MAX_LISTED_WORKFLOWS).map((entry) => code(entry.workflow.name, 80));
  return [
    `Actualización: ahora hay ${plural(entries.length, "workflow programado", "workflows programados")} en rojo: ${names.join(", ")}.`,
    "",
    "El detalle completo está en la descripción del issue.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Ejecucion
// ---------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run({
  env = process.env,
  fetchImpl = globalThis.fetch,
  log = console.log,
  now = () => Date.now(),
  sleep = defaultSleep,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error(`${TAG} fetch no está disponible`);
  const config = readConfig(env);
  registerSecret(config.token);
  const say = (message) => log(`${TAG} ${message}`);
  const gh = createGitHub({
    apiBase: config.apiBase,
    dryRun: config.dryRun,
    fetchImpl,
    log,
    sleep,
    token: config.token,
  });
  const repo = config.repository;
  const nowMs = now();

  const repository = (await gh.get(`/repos/${repo}`, "leyendo el repositorio")).data;
  const branch = repository?.default_branch;
  if (typeof branch !== "string" || !BRANCH_RE.test(branch)) {
    throw new Error(`${TAG} no pude leer la rama por defecto de ${clean(repo)}`);
  }

  const workflows = (await listWorkflows({ gh, repo })).filter(
    (workflow) => Number.isSafeInteger(Number(workflow?.id)) && workflow.state === "active" && !isIgnored(workflow, config.ignore),
  );

  const red = [];
  const unreadable = [];
  let scheduled = 0;
  for (const raw of workflows) {
    const workflow = { id: Number(raw.id), name: raw.name, path: raw.path };
    let runs;
    try {
      runs = await readScheduleRuns({ branch, gh, repo, workflow });
    } catch (error) {
      unreadable.push(clean(workflow.name, 80));
      say(`no pude leer los runs de ${clean(workflow.name, 80)}: ${clean(error?.message, 160)}`);
      continue;
    }
    const streak = analyzeStreak(runs, { minFailures: config.minFailures, minRedHours: config.minRedHours, nowMs });
    if (streak === null) continue;
    scheduled += 1;
    if (streak.red) red.push({ streak, workflow });
  }
  // Los mas antiguos primero: son los que llevan mas dias en rojo.
  red.sort((a, b) => a.streak.since - b.streak.since || String(a.workflow.name).localeCompare(String(b.workflow.name)));
  say(
    `${workflows.length} workflows activos, ${scheduled} con ejecuciones programadas, ${red.length} en rojo` +
      (unreadable.length > 0 ? `, ${unreadable.length} sin poder leer` : ""),
  );

  const base = { checked: workflows.length, red: red.map((entry) => clean(entry.workflow.name, 120)), scheduled, unreadable };
  const issues = await listOpenIssues({ config, gh, repo });

  // --- Nada en rojo: cerrar -------------------------------------------------
  if (red.length === 0) {
    // Con lecturas fallidas no se puede asegurar que todo este verde.
    const cannotConfirm = unreadable.length > 0;
    if (cannotConfirm) {
      say("no cierro el issue: faltan workflows por leer");
      const result = { ...base, action: "none" };
      finish(env, result);
      return result;
    }
    let closed = 0;
    for (const issue of issues) {
      await gh.write(
        "POST",
        `/repos/${repo}/issues/${issue.number}/comments`,
        {
          body: `Resuelto: ningún workflow programado de ${code(branch, 80)} lleva ${plural(config.minFailures, "fallo seguido", "fallos seguidos")} y ${config.minRedHours} h en rojo. Cierro el issue.`,
        },
        "comentando que ya no hay programados en rojo",
      );
      await gh.write(
        "PATCH",
        `/repos/${repo}/issues/${issue.number}`,
        { state: "closed", state_reason: "completed" },
        "cerrando el issue de programados en rojo",
      );
      closed += 1;
    }
    const result = { ...base, action: closed > 0 ? "closed" : "none", closed };
    finish(env, result);
    return result;
  }

  // --- Hay workflows en rojo: crear o actualizar ----------------------------
  // Los jobs solo se leen de los que se van a detallar.
  const entries = [];
  for (const [index, entry] of red.entries()) {
    const failure = index < MAX_LISTED_WORKFLOWS ? await readFirstFailure({ gh, repo, run: entry.streak.lastFailure }) : null;
    entries.push({ ...entry, failure });
  }
  const body = withMarker(renderBody({ branch, config, entries, repo, unreadable }), entries);

  const existing = issues[0];
  let result;
  if (existing) {
    const previous = MARKER_RE.exec(existing.body ?? "");
    const key = MARKER_RE.exec(body)[1];
    if (previous?.[1] === key) {
      say(`issue #${existing.number} sin cambios`);
      result = { ...base, action: "unchanged", issueNumber: existing.number };
    } else {
      await gh.write("PATCH", `/repos/${repo}/issues/${existing.number}`, { body }, "actualizando el issue de programados en rojo");
      // Editar el cuerpo no notifica a nadie: si cambia QUE workflows estan en
      // rojo, se comenta para que el aviso llegue.
      if (previous && previous[2] !== MARKER_RE.exec(body)[2]) {
        await gh.write(
          "POST",
          `/repos/${repo}/issues/${existing.number}/comments`,
          { body: renderComment({ entries }) },
          "comentando el cambio de workflows en rojo",
        );
      }
      say(`issue #${existing.number} actualizado`);
      result = { ...base, action: "updated", issueNumber: existing.number };
    }
  } else {
    if (!config.dryRun) await ensureLabel({ config, gh, repo });
    const created = await gh.write(
      "POST",
      `/repos/${repo}/issues`,
      { body, labels: [config.label], title: ISSUE_TITLE },
      "creando el issue de programados en rojo",
    );
    const number = created.data?.number;
    if (!config.dryRun && !Number.isSafeInteger(number)) {
      throw new Error(`${TAG} creando el issue de programados en rojo: GitHub no devolvió el número`);
    }
    say(config.dryRun ? "se abriría un issue" : `issue #${number} creado`);
    result = { ...base, action: "created", issueNumber: number };
  }

  if (config.dryRun) {
    say(`[dry-run] título: ${ISSUE_TITLE}`);
    for (const line of body.split("\n")) log(`    ${line}`);
  }
  finish(env, result);
  return result;
}

function finish(env, result) {
  const summary = [
    "### Workflows programados en rojo",
    `- workflows con schedule: ${result.scheduled}`,
    `- en rojo: ${result.red.length}${result.red.length > 0 ? ` (${result.red.map((name) => clean(name, 80)).join(", ")})` : ""}`,
    `- acción: ${clean(result.action, 40)}`,
    ...(result.unreadable.length > 0 ? [`- sin poder leer: ${result.unreadable.length}`] : []),
  ].join("\n");
  try {
    if (env.GITHUB_OUTPUT) {
      appendFileSync(env.GITHUB_OUTPUT, `red_count=${result.red.length}\naction=${clean(result.action, 40)}\n`);
    }
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  } catch {
    // Las salidas son un extra: no deben tumbar la comprobacion.
  }
}

const isExecutedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isExecutedDirectly) {
  const env = { ...process.env };
  if (process.argv.includes("--dry-run")) env.DRY_RUN = "true";
  run({ env })
    .then((result) => {
      // Un workflow que no se pudo leer deja la pasada en rojo: el vigilante no
      // puede dar por bueno lo que no vio.
      if (result.unreadable.length > 0) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(clean(error?.message ?? error, 300));
      process.exitCode = 1;
    });
}
