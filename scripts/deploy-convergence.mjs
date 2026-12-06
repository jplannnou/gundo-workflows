#!/usr/bin/env node
// Vigilante de convergencia de deploy.
//
// Compara el commit que SIRVE un servicio (leido de su URL de salud) con la
// cabeza de la rama por defecto. Si llevan mas de `GRACE_MINUTES` sin
// converger, abre (o actualiza) UN issue por repo con la causa, derivada de las
// ejecuciones de Actions del commit; cuando vuelven a converger, lo comenta y
// lo cierra.
//
// Por que existe: el 06-dic-2026 una CVE bloqueo el deploy de cuatro repos
// durante horas y nada avisó. Los tres modos de fallo eran invisibles:
//   - el Deploy terminaba en verde SIN promover (el gate de `workflow_run` omitia
//     los jobs de promocion);
//   - se paraba en un gate de SHA exacto;
//   - Cloud Build fallaba despues de la aprobacion.
// Ningun check mira "¿lo que sirve produccion es lo que hay en main?". Este si.
//
// Solo usa el GITHUB_TOKEN del llamador (contents:read, actions:read,
// issues:write). Ninguna credencial de nube, ningun secreto.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TAG = "[deploy-convergence]";
const GITHUB_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 10_000;
const HEALTH_ATTEMPTS = 3;
const GITHUB_GET_ATTEMPTS = 3;
const MAX_HEALTH_BYTES = 1_000_000;
// Tope de llamadas `GET /commits/{sha}` para buscar el commit relevante mas
// antiguo. Pasado el tope se da por relevante el siguiente: avisar de mas es
// preferible a callar.
const MAX_COMMIT_LOOKUPS = 25;
// La API de compare devuelve como mucho 300 ficheros: con 300 se asume truncado.
const COMPARE_FILE_CAP = 300;
const MAX_LISTED_JOBS = 12;
const MAX_LISTED_QUEUED = 5;
// Un commit puede tener varios Deploy (p. ej. uno por cada workflow que lo
// dispara por `workflow_run`). Se analizan como mucho estos, los mas recientes.
const MAX_DEPLOY_RUNS = 5;

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9_./-]{1,200}$/;
const FIELD_RE = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/;
const MARKER_RE = /<!-- deploy-convergence:v1 key=([0-9a-f]{12}) -->/;

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);
// Un job "de despliegue" promueve o publica; un job "gate" decide si se puede.
// El verde falso es: ningun job de despliegue corrio, solo se omitieron.
const DEPLOY_JOB_RE = /promot|promov|deploy|despleg|canary|cloud ?build|cloud ?run|rollout|release|publish/i;
const GATE_JOB_RE = /gate|guard|check|verif|certif|resolve|prepar|setup|plan|decide|should/i;

export const ISSUE_TITLE =
  "Deploy sin converger: el servicio no sirve el último commit de la rama por defecto";

// ---------------------------------------------------------------------------
// Saneado. Todo valor interpolado (nombres de jobs y pasos, errores, URLs,
// etiquetas) pasa por aqui: lo escribe un tercero o un fallo, no nosotros.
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

// Solo origen y ruta: nunca credenciales ni query string (pueden llevar tokens).
function cleanUrl(url) {
  try {
    const parsed = new URL(url);
    return clean(`${parsed.protocol}//${parsed.host}${parsed.pathname}`, 200);
  } catch {
    return "URL no valida";
  }
}

// ---------------------------------------------------------------------------
// Utilidades puras
// ---------------------------------------------------------------------------

export function splitList(text) {
  return String(text ?? "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item !== "" && !item.startsWith("#"));
}

// Glob estilo `.gitignore` reducido, anclado a la raiz del repo:
//   `*` un segmento, `?` un caracter, `**` cualquier profundidad,
//   `**/` cero o mas directorios. Un patron sin `/` solo casa en la raiz: se
//   prefiere avisar de mas a ignorar de mas (`package.json` no debe tapar
//   `backend/package.json`). Un patron que acaba en `/` equivale a `dir/**`.
export function globToRegExp(glob) {
  let pattern = String(glob).trim().replace(/^\.?\//, "");
  if (pattern.endsWith("/")) pattern += "**";
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export function compileIgnore(patterns) {
  const expressions = patterns.map(globToRegExp);
  return (path) => typeof path === "string" && expressions.some((re) => re.test(path));
}

// Una renombrado cuenta por sus dos rutas: mover `src/x.js` a `docs/x.js`
// cambia `src/`, aunque el destino este ignorado.
function fileIsIgnored(file, isIgnored) {
  if (!isIgnored(file?.filename)) return false;
  return file.previous_filename === undefined || isIgnored(file.previous_filename);
}

export function readPath(root, path) {
  let current = root;
  for (const segment of String(path).split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

// SHA completo de 40 hex. Tolera un valor con prefijo o sufijo (`sha-<40>`)
// siempre que contenga exactamente un SHA de 40 hex inequivoco.
export function extractSha(value) {
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  if (SHA_RE.test(text)) return text;
  const tokens = text.match(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g);
  return tokens && new Set(tokens).size === 1 ? tokens[0] : null;
}

const parseDate = (value) => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};
const minutesBetween = (fromMs, toMs) => Math.max(0, Math.floor((toMs - fromMs) / 60_000));
const isoUtc = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const shortSha = (sha) => (typeof sha === "string" ? sha.slice(0, 12) : "");

function runLink(repo, id) {
  const number = Number(id);
  return Number.isSafeInteger(number) && number > 0
    ? `https://github.com/${repo}/actions/runs/${number}`
    : "";
}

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

  const healthUrl = required("HEALTH_URL");
  let parsedUrl;
  try {
    parsedUrl = new URL(healthUrl);
  } catch {
    throw new Error(`${TAG} health_url no es una URL valida`);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error(`${TAG} health_url debe ser http(s)`);
  }

  const shaField = required("SHA_FIELD");
  if (!FIELD_RE.test(shaField)) {
    throw new Error(`${TAG} sha_field debe ser una ruta con puntos, por ejemplo build.commit`);
  }

  const graceText = (env.GRACE_MINUTES ?? "").toString().trim();
  const graceMinutes = graceText === "" ? 45 : Number(graceText);
  if (!Number.isFinite(graceMinutes) || graceMinutes < 0) {
    throw new Error(`${TAG} grace_minutes debe ser un numero >= 0`);
  }

  const label = (env.LABEL ?? "").trim() || "deploy-sin-converger";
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
    certifying: splitList(env.CERTIFYING_WORKFLOWS),
    deployWorkflow: required("DEPLOY_WORKFLOW"),
    dryRun,
    graceMinutes,
    healthUrl,
    ignorePaths: splitList(env.IGNORE_PATHS),
    label,
    repository,
    shaField,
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
        "user-agent": "gundo-deploy-convergence",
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
// Commit servido
// ---------------------------------------------------------------------------

export async function readServedCommit({ fetchImpl, url, field, sleep }) {
  let reason = "";
  for (let attempt = 1; attempt <= HEALTH_ATTEMPTS; attempt += 1) {
    reason = await tryReadServed({ fetchImpl, url, field });
    if (typeof reason !== "string") return { sha: reason.sha };
    if (attempt < HEALTH_ATTEMPTS) await sleep(2_000 * attempt);
  }
  return { reason, sha: null };
}

async function tryReadServed({ fetchImpl, url, field }) {
  let response;
  try {
    // Sin cabecera de autorizacion: la URL de salud es publica y nunca recibe el token.
    response = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": "gundo-deploy-convergence" },
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return timedOut ? "tiempo de espera agotado" : `error de red (${clean(error?.cause?.code ?? error?.code ?? error?.name, 40)})`;
  }
  if (!response.ok) return `HTTP ${Number(response.status) || "desconocido"}`;

  let text;
  try {
    text = await response.text();
  } catch {
    return "no se pudo leer el cuerpo de la respuesta";
  }
  if (text.length > MAX_HEALTH_BYTES) return "respuesta demasiado grande";
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return "la respuesta no es JSON";
  }
  const value = readPath(json, field);
  if (value === undefined) return `el campo ${clean(field, 80)} no existe en la respuesta`;
  const sha = extractSha(value);
  if (sha === null) return `el campo ${clean(field, 80)} no contiene un SHA completo de 40 hex`;
  return { sha };
}

// ---------------------------------------------------------------------------
// Convergencia
// ---------------------------------------------------------------------------

const commitDate = (commit) =>
  parseDate(commit?.commit?.committer?.date) ?? parseDate(commit?.commit?.author?.date);

async function compareState({ gh, repo, served, head }) {
  const { data, status } = await gh.get(
    `/repos/${repo}/compare/${served}...${head}?per_page=100&page=1`,
    "comparando el commit servido con la cabeza",
    [404, 422],
  );
  if (status === 404 || status === 422 || !data) return { state: "unknown-served" };
  if (data.status === "identical" || data.status === "behind") return { state: data.status };
  if (data.status !== "ahead" && data.status !== "diverged") return { state: "unknown-served" };
  const files = Array.isArray(data.files) ? data.files : null;
  return {
    commits: Array.isArray(data.commits) ? data.commits : [],
    // Pagina 1: los `commits` vienen del mas antiguo al mas nuevo. Los `files`
    // solo vienen en la pagina 1, con tope de 300.
    files,
    state: data.status,
    total: Number.isSafeInteger(data.total_commits) ? data.total_commits : null,
    truncated: files === null || files.length >= COMPARE_FILE_CAP,
  };
}

// Primer commit (el mas antiguo) que toca alguna ruta no ignorada.
async function oldestRelevantCommit({ gh, repo, commits, isIgnored, hasIgnore }) {
  const ordered = [...commits].sort((a, b) => (commitDate(a) ?? 0) - (commitDate(b) ?? 0));
  if (ordered.length === 0) return { commit: null, exhausted: false };
  if (!hasIgnore) return { commit: ordered[0], exhausted: false };
  let lookups = 0;
  for (const candidate of ordered) {
    if (lookups >= MAX_COMMIT_LOOKUPS) return { commit: candidate, exhausted: true };
    lookups += 1;
    const { data } = await gh.get(
      `/repos/${repo}/commits/${candidate.sha}`,
      "leyendo los ficheros de un commit sin desplegar",
    );
    const files = Array.isArray(data?.files) ? data.files : null;
    if (files === null || files.length >= COMPARE_FILE_CAP) return { commit: candidate, exhausted: false };
    if (!files.every((file) => fileIsIgnored(file, isIgnored))) return { commit: candidate, exhausted: false };
  }
  return { commit: ordered[0], exhausted: false };
}

// ---------------------------------------------------------------------------
// Causa: ejecuciones de Actions del commit
// ---------------------------------------------------------------------------

// El `name` de un run NO es el nombre del workflow: si el workflow declara
// `run-name`, la API devuelve ahi el titulo del run («Deploy · CI · <sha>»).
// Por eso cada nombre configurado se resuelve a los ids de workflow que lo
// llevan (o cuya ruta coincide) y los runs se emparejan por `workflow_id`.
async function resolveWorkflows({ gh, repo, names }) {
  const { data } = await gh.get(`/repos/${repo}/actions/workflows?per_page=100`, "listando los workflows del repo");
  const workflows = Array.isArray(data?.workflows) ? data.workflows : [];
  const ids = new Map();
  for (const name of names) {
    const matching = workflows
      .filter((workflow) => (typeof workflow?.name === "string" && workflow.name.trim() === name) || workflow?.path === name)
      .map((workflow) => Number(workflow.id))
      .filter(Number.isSafeInteger);
    ids.set(name, new Set(matching));
  }
  return ids;
}

const runsOf = (runs, ids) =>
  runs
    .filter((run) => ids?.has(Number(run?.workflow_id)))
    .sort((a, b) => (parseDate(b.created_at) ?? 0) - (parseDate(a.created_at) ?? 0));

const latestRun = (runs, ids) => runsOf(runs, ids)[0];

// Con varios Deploy para la cabeza se cuenta el que mejor explica el estado:
// uno en curso decide; uno que promovio pesa mas que uno que fallo; y un verde
// falso (p. ej. el Deploy que dispara un workflow hermano y se salta la
// promocion) solo es la causa si no hay otro. A igualdad, el mas reciente.
const DEPLOY_PRIORITY = { "in-progress": 0, queued: 0, waiting: 0, "green-not-serving": 1, failed: 2, "false-green": 3 };

function stateText(run) {
  if (!run) return "sin ejecución para este commit";
  return run.status === "completed" ? `completed / ${run.conclusion ?? "sin conclusión"}` : String(run.status);
}

function describeJobs(jobs) {
  return jobs
    .slice(0, MAX_LISTED_JOBS)
    .map((job) => `  - ${code(job?.name, 80)}: ${code(job?.conclusion ?? job?.status, 30)}`);
}

function firstFailure(jobs) {
  const job =
    jobs.find((candidate) => FAILED_CONCLUSIONS.has(candidate?.conclusion)) ??
    jobs.find((candidate) => candidate?.conclusion === "action_required");
  if (!job) return null;
  const step = Array.isArray(job.steps)
    ? job.steps.find((candidate) => FAILED_CONCLUSIONS.has(candidate?.conclusion))
    : undefined;
  return { job, step };
}

function analyzeDeploy({ run, jobs, now, repo, name }) {
  const label = code(name, 80);
  if (!run) {
    return {
      details: [`No existe ninguna ejecución de ${label} para el commit de la cabeza.`],
      headline: `No hay ninguna ejecución de ${label} para el commit de la cabeza`,
      hint:
        "Ningún Deploy se disparó para este commit. Revisa que los workflows de certificación terminen en verde y que el filtro de `workflow_run` del Deploy los admita; si el commit ya es bueno, lanza el Deploy a mano con `workflow_dispatch`.",
      key: "no-run",
      kind: "no-deploy-run",
    };
  }

  const link = runLink(repo, run.id);
  const started = parseDate(run.run_started_at) ?? parseDate(run.created_at);
  const since = started === null ? "" : ` desde ${isoUtc(started)} (${minutesBetween(started, now)} min)`;
  const header = `Ejecución de ${label}: ${link} — evento ${code(run.event, 30)}, estado ${code(stateText(run), 60)}${since}`;
  const key = `${run.id}:${run.run_attempt ?? 1}:${run.status}:${run.conclusion ?? ""}`;

  if (run.status !== "completed") {
    const pending = jobs.filter((job) => job?.status && job.status !== "completed");
    const queued = pending.filter((job) => job.status === "queued" || job.status === "waiting");
    const details = [header];
    for (const job of (queued.length > 0 ? queued : pending).slice(0, MAX_LISTED_QUEUED)) {
      const labels = Array.isArray(job.labels) ? job.labels.map((l) => clean(l, 30)).join(", ") : "";
      const created = parseDate(job.created_at);
      const wait = created === null ? "" : `, esperando desde ${isoUtc(created)} (${minutesBetween(created, now)} min)`;
      details.push(`  - job ${code(job.name, 80)}: ${code(job.status, 20)}${labels ? `, runner ${code(labels, 80)}` : ""}${wait}`);
    }
    if (run.status === "waiting") {
      return {
        details,
        headline: `El Deploy espera una aprobación${since}`,
        hint: "El deploy espera la aprobación de un entorno protegido. Apruébalo o recházalo en el run.",
        key,
        kind: "waiting",
      };
    }
    if (run.status === "in_progress") {
      return {
        details,
        headline: `El Deploy sigue en ejecución${since}`,
        hint: "El deploy sigue corriendo. Si lleva demasiado tiempo, mira el paso en curso (Cloud Build o Cloud Run suelen ser los lentos).",
        key,
        kind: "in-progress",
      };
    }
    return {
      details,
      headline: `El Deploy está en cola de runner${since}`,
      hint: "El deploy no ha arrancado: comprueba que los runners con las etiquetas indicadas estén en línea y sin la cola saturada.",
      key,
      kind: "queued",
    };
  }

  const failure = firstFailure(jobs);
  if (failure || (run.conclusion && !["success", "skipped", "neutral"].includes(run.conclusion))) {
    const details = [header];
    let where = "sin job fallido registrado";
    if (failure) {
      where = `job ${code(failure.job.name, 80)}${failure.step ? ` > paso ${code(failure.step.name, 80)}` : ""}`;
      details.push(`Primer fallo: ${where} (${code(failure.step?.conclusion ?? failure.job.conclusion, 30)})`);
    }
    details.push(...describeJobs(jobs));
    return {
      details,
      headline: `El Deploy terminó en ${code(run.conclusion, 30)}: ${where}`,
      hint: "Abre el log del paso indicado. Si fue un fallo transitorio, relanza con «Re-run failed jobs»; si es una puerta (SHA exacto, aprobación) o Cloud Build, corrige la causa y relanza.",
      key: `${key}:${clean(failure?.job?.name, 40)}:${clean(failure?.step?.name, 40)}`,
      kind: "failed",
    };
  }

  // Aqui el run termino en success/skipped/neutral y el servicio NO sirve el
  // commit: o no promovio nada (verde falso) o promovio y no se ve.
  const deployJobs = jobs.filter((job) => DEPLOY_JOB_RE.test(job?.name ?? "") && !GATE_JOB_RE.test(job?.name ?? ""));
  const deployRan = deployJobs.some((job) => job.conclusion === "success");
  const deploySkipped = deployJobs.some((job) => job.conclusion === "skipped");
  const nothingRan = jobs.length > 0 && jobs.every((job) => job.conclusion === "skipped");
  const falseGreen = run.conclusion === "skipped" || nothingRan || (deploySkipped && !deployRan);
  const details = [header, ...describeJobs(jobs)];
  if (falseGreen) {
    return {
      details,
      headline:
        run.conclusion === "skipped"
          ? `Deploy omitido (skipped) sin promover: no desplegó nada`
          : "Deploy en verde sin promover (verde falso)",
      hint: "El run terminó en verde pero los jobs de promoción se omitieron (condición `if`, gate de `workflow_run` o de SHA exacto). Mira por qué se omitieron y relanza el Deploy sobre la cabeza cuando el gate lo permita.",
      key: `${key}:false-green`,
      kind: "false-green",
    };
  }
  return {
    details,
    headline: "El Deploy terminó bien pero el servicio sigue sirviendo otro commit",
    hint: "El deploy dice haber promovido, pero el tráfico sigue en otra revisión: revisa un rollback tras el canary, que la URL de salud apunte al servicio correcto y que el campo del commit se actualice.",
    key: `${key}:green-not-serving`,
    kind: "green-not-serving",
  };
}

async function diagnose({ branch, gh, repo, head, config, now }) {
  const { data } = await gh.get(
    `/repos/${repo}/actions/runs?head_sha=${head}&per_page=100`,
    "listando las ejecuciones del commit",
  );
  const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  const workflowIds = await resolveWorkflows({ gh, names: [config.deployWorkflow, ...config.certifying], repo });

  const certifying = config.certifying.map((name) => ({ name, run: latestRun(runs, workflowIds.get(name)) }));

  const analyzed = [];
  for (const deployRun of runsOf(runs, workflowIds.get(config.deployWorkflow)).slice(0, MAX_DEPLOY_RUNS)) {
    let jobs = [];
    if (Number.isSafeInteger(Number(deployRun.id))) {
      const response = await gh.get(
        `/repos/${repo}/actions/runs/${Number(deployRun.id)}/jobs?filter=latest&per_page=100`,
        "listando los jobs del Deploy",
      );
      jobs = Array.isArray(response.data?.jobs) ? response.data.jobs : [];
    }
    analyzed.push({ deploy: analyzeDeploy({ jobs, name: config.deployWorkflow, now, repo, run: deployRun }), run: deployRun });
  }
  // `analyzed` va del mas reciente al mas antiguo y el sort es estable.
  const ranked = [...analyzed].sort(
    (a, b) => (DEPLOY_PRIORITY[a.deploy.kind] ?? 9) - (DEPLOY_PRIORITY[b.deploy.kind] ?? 9),
  );
  const deploy = ranked[0]?.deploy ?? analyzeDeploy({ jobs: [], name: config.deployWorkflow, now, repo, run: undefined });
  if (ranked.length > 1) {
    const others = ranked
      .slice(1)
      .map((entry) => `${runLink(repo, entry.run.id)} (evento ${code(entry.run.event, 30)}, ${code(stateText(entry.run), 60)})`);
    deploy.details.push(
      `Hay ${ranked.length} ejecuciones de ${code(config.deployWorkflow, 80)} para este commit; arriba, la que explica el estado. Las otras: ${others.join(", ")}`,
    );
  }
  if ((workflowIds.get(config.deployWorkflow)?.size ?? 0) === 0) {
    deploy.details.push(
      `No hay ningún workflow llamado ${code(config.deployWorkflow, 80)} en el repo: revisa \`deploy_workflow\` en el llamador.`,
    );
  }

  // Sin Deploy para la cabeza, lo primero que hay que mirar es la certificación.
  if (deploy.kind === "no-deploy-run") {
    const blocking = certifying.find((entry) => !(entry.run?.status === "completed" && entry.run?.conclusion === "success"));
    if (blocking) {
      deploy.headline = `No hay Deploy para la cabeza: ${code(blocking.name, 80)} está en ${code(stateText(blocking.run), 60)}`;
      deploy.hint =
        "El Deploy espera a la certificación y esta no está en verde para este commit. Arregla o relanza ese workflow; el Deploy debería dispararse solo.";
    }
    // Contexto: el ultimo Deploy de la rama, por si la cabeza es solo docs y el
    // deploy pendiente es de un commit anterior.
    const last = await lastDeployOfBranch({ branch, config, gh, ids: workflowIds.get(config.deployWorkflow), now, repo });
    if (last) deploy.details.push(last);
  }

  return { certifying, deploy };
}

async function lastDeployOfBranch({ branch, config, gh, ids, now, repo }) {
  const { data } = await gh.get(
    `/repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=50&exclude_pull_requests=true`,
    "listando las ejecuciones recientes de la rama",
  );
  const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  const run = latestRun(runs, ids);
  if (!run) return "";
  const created = parseDate(run.created_at);
  const age = created === null ? "" : `, hace ${minutesBetween(created, now)} min`;
  const sha = extractSha(run.head_sha);
  return `Último ${code(config.deployWorkflow, 80)} de la rama: ${runLink(repo, run.id)} — commit ${sha ? code(shortSha(sha)) : "desconocido"}, estado ${code(stateText(run), 60)}${age}`;
}

// ---------------------------------------------------------------------------
// Redaccion del issue
// ---------------------------------------------------------------------------

function renderBody(report) {
  const { repo, branch, config } = report;
  const lines = [];
  lines.push("## Deploy sin converger", "");
  if (report.served.sha) {
    lines.push(
      `El servicio sirve ${code(shortSha(report.served.sha))} pero ${code(branch, 80)} está en ${code(shortSha(report.head.sha))}. ` +
        `Lleva **${report.minutesBehind ?? "?"} min** sin converger (margen: ${config.graceMinutes} min).`,
    );
  } else {
    lines.push(
      `No se pudo leer el commit servido. ${code(branch, 80)} está en ${code(shortSha(report.head.sha))} desde hace **${report.minutesBehind ?? "?"} min** (margen: ${config.graceMinutes} min).`,
    );
  }
  lines.push("", `**Causa:** ${report.cause.headline}`, "", "### Estado");
  if (report.served.sha) {
    lines.push(`- Commit servido: ${code(report.served.sha)} (leído de ${code(cleanUrl(config.healthUrl), 200)}, campo ${code(config.shaField, 80)})`);
  } else {
    lines.push(`- Commit servido: no se pudo leer — ${clean(report.served.reason, 160)} (${code(cleanUrl(config.healthUrl), 200)}, campo ${code(config.shaField, 80)})`);
  }
  lines.push(`- Commit de ${code(branch, 80)}: ${code(report.head.sha)}`);
  if (report.served.sha) {
    lines.push(`- Comparación: https://github.com/${repo}/compare/${report.served.sha}...${report.head.sha}`);
  }
  if (report.undeployed) {
    const { count, oldest, exhausted } = report.undeployed;
    const oldestText = oldest
      ? `; el más antiguo con cambios relevantes: ${code(shortSha(oldest.sha))} (hace ${report.minutesBehind} min${exhausted ? ", estimado" : ""})`
      : "";
    lines.push(`- Commits sin desplegar: ${count ?? "desconocido"}${oldestText}`);
  }
  lines.push("", "### Certificación del commit de la cabeza");
  if (report.certifying.length === 0) {
    lines.push("- No hay workflows de certificación configurados.");
  }
  for (const entry of report.certifying) {
    const link = entry.run ? ` — ${runLink(repo, entry.run.id)}` : "";
    const event = entry.run?.event ? `, evento ${code(entry.run.event, 30)}` : "";
    lines.push(`- ${code(entry.name, 80)}: ${code(stateText(entry.run), 60)}${event}${link}`);
  }
  lines.push("", `### Deploy (${code(config.deployWorkflow, 80)})`);
  for (const detail of report.deploy.details) lines.push(detail.startsWith("  ") ? detail : `- ${detail}`);
  lines.push("", "### Qué hacer", report.cause.hint);
  lines.push(
    "",
    `Este issue se actualiza solo en cada comprobación y se cierra cuando el servicio sirva el commit de ${code(branch, 80)} (o la diferencia solo toque rutas ignoradas).`,
    "",
    `<!-- deploy-convergence:v1 key=${report.key} -->`,
  );
  return lines.join("\n");
}

function renderComment(report) {
  return [
    `Actualización: ${report.cause.headline}`,
    "",
    report.served.sha
      ? `Servido ${code(shortSha(report.served.sha))}, cabeza ${code(shortSha(report.head.sha))}, **${report.minutesBehind ?? "?"} min** sin converger.`
      : `Commit servido ilegible (${clean(report.served.reason, 160)}), cabeza ${code(shortSha(report.head.sha))}, **${report.minutesBehind ?? "?"} min**.`,
    "",
    "El detalle completo está en la descripción del issue.",
  ].join("\n");
}

const stateKey = (parts) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);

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
  const isIgnored = compileIgnore(config.ignorePaths);

  const repository = (await gh.get(`/repos/${repo}`, "leyendo el repositorio")).data;
  const branch = repository?.default_branch;
  if (typeof branch !== "string" || !BRANCH_RE.test(branch)) {
    throw new Error(`${TAG} no pude leer la rama por defecto de ${clean(repo)}`);
  }
  const branchPath = branch.split("/").map(encodeURIComponent).join("/");
  const headData = (await gh.get(`/repos/${repo}/branches/${branchPath}`, "leyendo la cabeza de la rama")).data;
  const headSha = extractSha(headData?.commit?.sha);
  if (!headSha) throw new Error(`${TAG} no pude leer el commit de la cabeza de ${clean(branch)}`);
  const head = { date: commitDate(headData.commit), sha: headSha };

  const served = await readServedCommit({
    fetchImpl,
    field: config.shaField,
    sleep,
    url: config.healthUrl,
  });

  // --- ¿Convergió? ---------------------------------------------------------
  let converged = false;
  let why = "";
  let undeployed = null;
  let referenceDate = head.date;
  let servedUnknownToRepo = false;

  if (served.sha === head.sha) {
    converged = true;
    why = "el servicio sirve la cabeza";
  } else if (served.sha) {
    const comparison = await compareState({ gh, head: head.sha, repo, served: served.sha });
    if (comparison.state === "identical" || comparison.state === "behind") {
      converged = true;
      why = "la cabeza ya está contenida en el commit servido";
    } else if (comparison.state === "unknown-served") {
      servedUnknownToRepo = true;
    } else if (!comparison.truncated && (comparison.files ?? []).every((file) => fileIsIgnored(file, isIgnored))) {
      converged = true;
      why =
        comparison.files.length === 0
          ? "la cabeza no cambia ningún fichero respecto al commit servido"
          : "la diferencia solo toca rutas ignoradas";
    } else {
      const found = await oldestRelevantCommit({
        commits: comparison.commits,
        gh,
        hasIgnore: config.ignorePaths.length > 0,
        isIgnored,
        repo,
      });
      referenceDate = commitDate(found.commit) ?? head.date;
      undeployed = {
        count: comparison.total ?? comparison.commits.length,
        exhausted: found.exhausted,
        oldest: found.commit,
      };
    }
  }

  if (converged) {
    const issues = await listOpenIssues({ config, gh, repo });
    say(`convergido: ${why} (servido ${clean(shortSha(served.sha))}, cabeza ${clean(shortSha(head.sha))})`);
    let closed = 0;
    for (const issue of issues) {
      await gh.write(
        "POST",
        `/repos/${repo}/issues/${issue.number}/comments`,
        { body: `Convergido: ${clean(why, 120)}. El servicio sirve ${code(shortSha(served.sha))}; la cabeza de ${code(branch, 80)} es ${code(shortSha(head.sha))}. Cierro el issue.` },
        "comentando la convergencia",
      );
      await gh.write(
        "PATCH",
        `/repos/${repo}/issues/${issue.number}`,
        { state: "closed", state_reason: "completed" },
        "cerrando el issue de convergencia",
      );
      closed += 1;
    }
    const result = { action: closed > 0 ? "closed" : "none", closed, converged: true, headSha: head.sha, servedSha: served.sha, why };
    finish(env, result);
    return result;
  }

  // --- No convergió: ¿dentro del margen? ----------------------------------
  const referenceMs = referenceDate ?? null;
  const minutesBehind = referenceMs === null ? null : minutesBetween(referenceMs, nowMs);
  const base = { converged: false, headSha: head.sha, minutesBehind, servedSha: served.sha };
  // Sin fecha no hay forma de saber si es reciente: se avisa.
  if (minutesBehind !== null && minutesBehind < config.graceMinutes) {
    say(`sin converger hace ${minutesBehind} min, dentro del margen de ${config.graceMinutes} min: no abro issue`);
    const result = { ...base, action: "within-grace" };
    finish(env, result);
    return result;
  }

  const issues = await listOpenIssues({ config, gh, repo });
  const diagnosis = await diagnose({ branch, config, gh, head: head.sha, now: nowMs, repo });
  let cause = diagnosis.deploy;
  if (!served.sha && !servedUnknownToRepo) {
    cause = {
      ...diagnosis.deploy,
      headline: `No se pudo leer el commit servido: ${clean(served.reason, 160)}`,
      hint: `Comprueba que el servicio responde en la URL de salud, que devuelve JSON y que ${code(config.shaField, 80)} contiene el SHA completo del commit. ${diagnosis.deploy.hint}`,
      kind: "health-unreadable",
    };
  } else if (servedUnknownToRepo) {
    cause = {
      ...diagnosis.deploy,
      headline: `El commit servido ${code(shortSha(served.sha))} no existe en el repositorio o no comparte historia con la cabeza`,
      hint: `La imagen en servicio no sale de este repositorio o de su historia (¿rama borrada, forzado o servicio equivocado?). ${diagnosis.deploy.hint}`,
      kind: "served-unknown",
    };
  }

  const report = {
    branch,
    cause,
    certifying: diagnosis.certifying,
    config,
    deploy: diagnosis.deploy,
    head,
    key: stateKey([served.sha ?? "", head.sha, cause.kind, cause.key]),
    minutesBehind,
    repo,
    served,
    undeployed,
  };
  const body = renderBody(report);

  const existing = issues[0];
  let result;
  if (existing) {
    const previousKey = MARKER_RE.exec(existing.body ?? "")?.[1];
    await gh.write("PATCH", `/repos/${repo}/issues/${existing.number}`, { body }, "actualizando el issue de convergencia");
    if (previousKey !== report.key) {
      await gh.write(
        "POST",
        `/repos/${repo}/issues/${existing.number}/comments`,
        { body: renderComment(report) },
        "comentando el cambio de causa",
      );
    }
    say(`issue #${existing.number} actualizado (${clean(cause.kind)})`);
    result = { ...base, action: "updated", issueNumber: existing.number, kind: cause.kind };
  } else {
    if (!config.dryRun) await ensureLabel({ config, gh, repo });
    const created = await gh.write(
      "POST",
      `/repos/${repo}/issues`,
      { body, labels: [config.label], title: ISSUE_TITLE },
      "creando el issue de convergencia",
    );
    const number = created.data?.number;
    if (!config.dryRun && !Number.isSafeInteger(number)) {
      throw new Error(`${TAG} creando el issue de convergencia: GitHub no devolvió el número`);
    }
    say(config.dryRun ? `se abriría un issue (${clean(cause.kind)})` : `issue #${number} creado (${clean(cause.kind)})`);
    result = { ...base, action: "created", issueNumber: number, kind: cause.kind };
  }

  if (config.dryRun) {
    say(`[dry-run] título: ${ISSUE_TITLE}`);
    for (const line of body.split("\n")) log(`    ${line}`);
  }
  finish(env, result);
  return result;
}

async function listOpenIssues({ config, gh, repo }) {
  const { data } = await gh.get(
    `/repos/${repo}/issues?labels=${encodeURIComponent(config.label)}&state=open&per_page=100`,
    "buscando el issue de convergencia abierto",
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
      color: "d93f0b",
      description: "El servicio no sirve el último commit de la rama por defecto",
      name: config.label,
    },
    "creando la etiqueta del vigilante",
    [422],
  );
}

function finish(env, result) {
  const summary = [
    `### Convergencia de deploy`,
    `- convergido: ${result.converged ? "sí" : "no"}`,
    `- acción: ${clean(result.action, 40)}`,
    `- servido: ${clean(shortSha(result.servedSha)) || "ilegible"}`,
    `- cabeza: ${clean(shortSha(result.headSha))}`,
  ].join("\n");
  try {
    if (env.GITHUB_OUTPUT) {
      appendFileSync(
        env.GITHUB_OUTPUT,
        `converged=${result.converged}\naction=${clean(result.action, 40)}\n`,
      );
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
  run({ env }).catch((error) => {
    console.error(clean(error?.message ?? error, 300));
    process.exitCode = 1;
  });
}
