// Contrato del vigilante de workflows programados en rojo
// (scripts/scheduled-red-streak.mjs).
//
// La API de GitHub es un fetch simulado: no hay red. Cada caso fija una
// situacion real que se vio el 06-dic-2026 (un smoke nocturno en rojo 96 noches,
// un audit 24, una auditoria semanal desde el 05-oct) o una trampa de la API
// (run-name dinamico, ejecuciones canceladas, pagina de runs llena).
//
// Al final, la prueba de mutacion: se rompe a proposito cada guarda clave en una
// copia del script y se exige que su prueba caiga. Una guarda que nunca se ha
// visto fallar no demuestra nada.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(here, "scheduled-red-streak.mjs");
// Solo para la prueba de mutacion: apunta a una copia rota del script.
const MUTANT = process.env.SCHEDULED_RED_STREAK_MODULE;
const { analyzeStreak, clean, ISSUE_TITLE, readConfig, run, splitList } = await import(
  pathToFileURL(MUTANT ? resolve(MUTANT) : SCRIPT).href
);

const REPO = "acme/svc";
const NOW = Date.parse("2026-12-06T12:00:00Z");
const TOKEN = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const LABEL = "programado-en-rojo";
const HOUR = 3_600_000;
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

const SMOKE = { id: 201, name: "Mobile smoke (storm guard)", path: ".github/workflows/mobile-smoke.yml", state: "active" };
const AUDIT = { id: 202, name: "Audit nightly", path: ".github/workflows/audit-nightly.yml", state: "active" };
const SECURITY = { id: 203, name: "Seguridad privada", path: ".github/workflows/private-security.yml", state: "active" };
const OTHER = { id: 204, name: "Otro", path: ".github/workflows/other.yml", state: "active" };

let nextRunId = 9000;

// Un run programado completado, `minutes` minutos antes de NOW. `name` es el
// titulo del run (run-name), que puede no coincidir con el del workflow.
const at = (workflowId, minutes, conclusion, over = {}) => ({
  conclusion,
  created_at: ago(minutes),
  event: "schedule",
  head_branch: "main",
  id: nextRunId++,
  name: `Ejecucion ${nextRunId}`,
  run_attempt: 1,
  status: "completed",
  workflow_id: workflowId,
  ...over,
});

// Runs de un workflow, el mas reciente primero: la noche i esta `first + i*step`
// horas antes de NOW.
const sched = (workflowId, conclusions, { first = 9, step = 24, ...over } = {}) =>
  conclusions.map((conclusion, i) => at(workflowId, (first + i * step) * 60, conclusion, over));

// Tres fallos; el mas antiguo, `hours` horas antes de NOW.
const redSince = (workflowId, hours) => [
  at(workflowId, 9 * 60, "failure"),
  at(workflowId, Math.round((hours * 60) / 2), "failure"),
  at(workflowId, hours * 60, "failure"),
];

const step = (name, conclusion) => ({ conclusion, name, status: "completed" });
const job = (name, conclusion, steps = []) => ({ conclusion, name, status: "completed", steps });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });

// Un repo simulado. `fetch` responde a la API de GitHub; `writes` recoge cada
// escritura que llega a GitHub.
function world(over = {}) {
  const w = {
    branch: "main",
    foreign: {},
    issues: [],
    jobRequests: [],
    jobs: {},
    jobsStatus: 200,
    labelStatus: 201,
    now: NOW,
    repoStatus: 200,
    requests: [],
    runRequests: [],
    runs: {},
    runsStatus: {},
    workflows: [],
    writes: [],
    ...over,
  };

  w.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    w.requests.push({ auth: init.headers?.authorization ?? null, host: u.host, method, url: u.href });
    assert.equal(u.host, "api.github.com", `host inesperado: ${u.host}`);

    const base = `/repos/${REPO}`;
    const path = u.pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") w.writes.push({ body, method, path });

    if (method === "GET" && path === base) {
      return w.repoStatus === 200 ? json({ default_branch: w.branch }) : json({}, w.repoStatus);
    }
    if (method === "GET" && path === `${base}/actions/workflows`) {
      assert.equal(u.searchParams.get("per_page"), "100");
      const page = Number(u.searchParams.get("page") ?? "1");
      return json({ total_count: w.workflows.length, workflows: w.workflows.slice((page - 1) * 100, page * 100) });
    }
    let m = path.match(/^\/repos\/acme\/svc\/actions\/workflows\/(\d+)\/runs$/);
    if (method === "GET" && m) {
      const id = Number(m[1]);
      // Los cuatro filtros que hacen que la pagina de runs sea la correcta.
      assert.equal(u.searchParams.get("event"), "schedule", "debe pedir solo runs schedule");
      assert.equal(u.searchParams.get("branch"), w.branch, "debe pedir la rama por defecto");
      assert.equal(u.searchParams.get("status"), "completed", "debe pedir solo runs completados");
      assert.equal(u.searchParams.get("per_page"), "100");
      w.runRequests.push(id);
      if (w.runsStatus[id]) return json({}, w.runsStatus[id]);
      const all = [...(w.runs[id] ?? []), ...(w.foreign[id] ?? [])];
      return json({ total_count: all.length, workflow_runs: all.slice(0, 100) });
    }
    m = path.match(/^\/repos\/acme\/svc\/actions\/runs\/(\d+)\/jobs$/);
    if (method === "GET" && m) {
      assert.equal(u.searchParams.get("filter"), "latest");
      w.jobRequests.push(Number(m[1]));
      if (w.jobsStatus !== 200) return json({}, w.jobsStatus);
      return json({ jobs: w.jobs[m[1]] ?? [] });
    }
    if (method === "GET" && path === `${base}/issues`) {
      assert.equal(u.searchParams.get("state"), "open");
      assert.equal(u.searchParams.get("labels"), LABEL);
      return json(w.issues.filter((issue) => issue.state === "open"));
    }
    if (method === "POST" && path === `${base}/labels`) return json({}, w.labelStatus);
    if (method === "POST" && path === `${base}/issues`) {
      const issue = { body: body.body, labels: body.labels, number: 77, state: "open", title: body.title };
      w.issues.push(issue);
      return json(issue, 201);
    }
    m = path.match(/^\/repos\/acme\/svc\/issues\/(\d+)$/);
    if (method === "PATCH" && m) {
      const issue = w.issues.find((candidate) => candidate.number === Number(m[1]));
      Object.assign(issue, body);
      return json(issue);
    }
    m = path.match(/^\/repos\/acme\/svc\/issues\/(\d+)\/comments$/);
    if (method === "POST" && m) return json({ id: 1 }, 201);
    throw new Error(`ruta no simulada: ${method} ${path}`);
  };
  return w;
}

async function exec(w, extra = {}) {
  const logs = [];
  const result = await run({
    env: {
      GITHUB_REPOSITORY: REPO,
      GITHUB_TOKEN: TOKEN,
      IGNORE_WORKFLOWS: "",
      LABEL,
      MIN_FAILURES: "3",
      MIN_RED_HOURS: "72",
      ...extra,
    },
    fetchImpl: w.fetch,
    log: (message) => logs.push(String(message)),
    now: () => w.now,
    sleep: async () => {},
  });
  return { logs, result };
}

// Mundo con un solo workflow y sus runs.
const single = (workflow, runs, over = {}) => world({ runs: { [workflow.id]: runs }, workflows: [workflow], ...over });

const withoutCodeSpans = (text) => text.replace(/`[^`\n]*`/g, "");
const created = (w) => w.writes.find((write) => write.method === "POST" && write.path.endsWith("/issues"));
const summarize = (w) => w.writes.map((write) => `${write.method} ${write.path}`);

// El token no se imprime ni va a ningun cuerpo, y ninguna linea de log puede ser
// un comando de workflow.
function assertNoLeak(w, logs, token = TOKEN) {
  const everything = [...logs, ...w.writes.map((write) => JSON.stringify(write.body ?? ""))].join("\n");
  assert.ok(!everything.includes(token), "el token aparece en logs o escrituras");
  for (const line of logs.flatMap((entry) => entry.split("\n"))) {
    assert.ok(!line.trimStart().startsWith("::"), `linea de log con comando de workflow: ${line}`);
  }
}

// --- La racha ---------------------------------------------------------------

test("tres fallos seguidos con mas de 72 h: abre el issue con todo el detalle", async () => {
  const runs = sched(SMOKE.id, ["failure", "failure", "failure", "success"], { first: 9, step: 36 });
  const w = single(SMOKE, runs, {
    jobs: {
      [runs[0].id]: [
        job("Build", "success", [step("Setup", "success")]),
        job("Smoke", "failure", [step("Setup", "success"), step("Run Playwright", "failure")]),
      ],
    },
  });
  const { logs, result } = await exec(w);

  assert.equal(result.action, "created");
  assert.equal(result.issueNumber, 77);
  assert.deepEqual(result.red, [SMOKE.name]);
  assert.deepEqual(summarize(w), [`POST /repos/${REPO}/labels`, `POST /repos/${REPO}/issues`], "asegura la etiqueta antes del issue");

  const issue = created(w).body;
  assert.equal(issue.title, ISSUE_TITLE);
  assert.equal(issue.title, "Workflows programados en rojo");
  assert.deepEqual(issue.labels, [LABEL]);
  const text = issue.body;
  assert.ok(text.includes("### 1. `Mobile smoke (storm guard)` — 3 días en rojo"), text);
  assert.ok(text.includes("- Ruta: `.github/workflows/mobile-smoke.yml`"));
  assert.ok(text.includes("- Fallos seguidos: **3**"));
  assert.ok(text.includes("- En rojo desde: 2026-12-03T03:00:00Z (3 días, 81 h)"), text);
  assert.ok(
    text.includes(`- Último verde: 2026-12-01T15:00:00Z — https://github.com/${REPO}/actions/runs/${runs[3].id}`),
    text,
  );
  assert.ok(text.includes(`- Último fallo: 2026-12-06T03:00:00Z — https://github.com/${REPO}/actions/runs/${runs[0].id}`), text);
  assert.ok(text.includes("- Primer paso fallido: job `Smoke` > paso `Run Playwright` (`failure`)"), text);
  assert.ok(!text.includes("al menos desde"));
  assert.match(text, /<!-- scheduled-red-streak:v1 key=[0-9a-f]{12} set=[0-9a-f]{12} -->$/);
  assertNoLeak(w, logs);
});

test("tres fallos seguidos con menos de 72 h: no abre nada", async () => {
  // Noches a 9, 33 y 57 h: el fallo mas antiguo lleva 57 h.
  const w = single(SMOKE, sched(SMOKE.id, ["failure", "failure", "failure", "success"]));
  const { result } = await exec(w);
  assert.equal(result.action, "none");
  assert.deepEqual(result.red, []);
  assert.equal(w.writes.length, 0);
});

test("dos fallos seguidos con mas de 72 h: no abre nada", async () => {
  // Fallos a 9 y 81 h: la racha es larga en tiempo pero solo suma dos.
  const w = single(SMOKE, sched(SMOKE.id, ["failure", "failure", "success"], { first: 9, step: 72 }));
  const { result } = await exec(w);
  assert.equal(result.action, "none");
  assert.equal(w.writes.length, 0);
});

test("justo en 72 h ya esta en rojo; un minuto antes todavia no", async () => {
  const exact = single(SMOKE, [at(SMOKE.id, 9 * 60, "failure"), at(SMOKE.id, 40 * 60, "failure"), at(SMOKE.id, 72 * 60, "failure")]);
  assert.equal((await exec(exact)).result.action, "created");

  const early = single(SMOKE, [at(SMOKE.id, 9 * 60, "failure"), at(SMOKE.id, 40 * 60, "failure"), at(SMOKE.id, 72 * 60 - 1, "failure")]);
  assert.equal((await exec(early)).result.action, "none");
});

test("cancelled y skipped entre fallos no rompen ni suman a la racha", async () => {
  // failure@9 cancelled@33 failure@57 skipped@81 failure@105 success@129
  const w = single(SMOKE, sched(SMOKE.id, ["failure", "cancelled", "failure", "skipped", "failure", "success"]));
  const { result } = await exec(w);
  assert.equal(result.action, "created");
  const text = created(w).body.body;
  assert.ok(text.includes("- Fallos seguidos: **3**"), text);
  assert.ok(text.includes("(4 días, 105 h)"), text);
});

test("un cancelled o skipped al frente no es un verde: la racha sigue", async () => {
  const w = single(SMOKE, sched(SMOKE.id, ["cancelled", "skipped", "failure", "failure", "failure", "success"]));
  assert.equal((await exec(w)).result.action, "created");
});

test("un success corta la racha: lo anterior no cuenta", async () => {
  // failure@9 failure@33 success@57 failure@81 failure@105 failure@129
  const w = single(SMOKE, sched(SMOKE.id, ["failure", "failure", "success", "failure", "failure", "failure"]));
  const { result } = await exec(w);
  assert.equal(result.action, "none");
  assert.equal(w.writes.length, 0);
});

test("timed_out y startup_failure cuentan como rojo", async () => {
  const w = single(SMOKE, sched(SMOKE.id, ["timed_out", "startup_failure", "failure", "success"], { first: 9, step: 36 }));
  const { result } = await exec(w);
  assert.equal(result.action, "created");
  assert.ok(created(w).body.body.includes("- Fallos seguidos: **3**"));
});

test("run-name dinamico: se empareja por workflow_id, no por el titulo del run", async () => {
  const runs = sched(SMOKE.id, ["failure", "failure", "failure", "success"], {
    first: 9,
    name: "Mobile smoke 2026-12-05 #4412",
    step: 36,
  });
  // Un run de OTRO workflow, mas reciente y en verde, que la API no deberia
  // devolver aqui pero que no puede cortar la racha de este.
  const foreign = [at(999, 1, "success", { name: SMOKE.name })];
  const w = single(SMOKE, runs, { foreign: { [SMOKE.id]: foreign } });
  const { result } = await exec(w);
  assert.equal(result.action, "created");
  const text = created(w).body.body;
  assert.ok(text.includes("`Mobile smoke (storm guard)`"), "el nombre es el del workflow");
  assert.ok(!text.includes("Mobile smoke 2026-12-05"), "el titulo del run no se usa como nombre");
});

test("un workflow sin ejecuciones programadas no cuenta y no se confunde con un verde", async () => {
  const w = world({
    runs: { [SMOKE.id]: sched(SMOKE.id, ["failure", "failure", "failure", "success"], { first: 9, step: 36 }) },
    workflows: [SMOKE, AUDIT],
  });
  const { result } = await exec(w);
  assert.equal(result.scheduled, 1);
  assert.equal(result.checked, 2);
  assert.deepEqual(result.red, [SMOKE.name]);
  assert.deepEqual(w.runRequests, [SMOKE.id, AUDIT.id]);
});

test("lee la rama por defecto del repo, no supone main", async () => {
  const w = single(SMOKE, sched(SMOKE.id, ["failure", "failure", "failure", "success"], { first: 9, step: 36 }), { branch: "trunk" });
  assert.equal((await exec(w)).result.action, "created");
  assert.ok(w.requests.some((r) => r.url.includes("branch=trunk")));
  assert.ok(created(w).body.body.includes("En `trunk` hay"));
});

// --- Pagina de runs llena ---------------------------------------------------

test("100 runs todos en rojo: la racha empieza «al menos desde» el mas antiguo", async () => {
  const w = single(SMOKE, sched(SMOKE.id, Array(100).fill("failure")));
  const { result } = await exec(w);
  assert.equal(result.action, "created");
  const text = created(w).body.body;
  assert.ok(text.includes("al menos 99 días en rojo"), text);
  assert.ok(text.includes("- Fallos seguidos: al menos **100**"), text);
  assert.ok(text.includes("- En rojo al menos desde: "), text);
  assert.ok(text.includes("no aparece en las últimas 100 ejecuciones programadas"), text);
});

test("99 runs todos en rojo: la pagina no esta llena y no se dice «al menos»", async () => {
  const w = single(SMOKE, sched(SMOKE.id, Array(99).fill("failure")));
  assert.equal((await exec(w)).result.action, "created");
  const text = created(w).body.body;
  assert.ok(!text.includes("al menos desde"), text);
  assert.ok(text.includes("- Fallos seguidos: **99**"), text);
});

test("100 runs con un verde al final: se conoce el inicio exacto", async () => {
  const runs = sched(SMOKE.id, [...Array(99).fill("failure"), "success"]);
  const w = single(SMOKE, runs);
  assert.equal((await exec(w)).result.action, "created");
  const text = created(w).body.body;
  assert.ok(!text.includes("al menos desde"), text);
  assert.ok(text.includes(`https://github.com/${REPO}/actions/runs/${runs[99].id}`), text);
});

// --- Que workflows se miran -------------------------------------------------

test("un workflow desactivado no se mira aunque tenga runs en rojo", async () => {
  const disabled = { ...SMOKE, state: "disabled_manually" };
  const w = single(disabled, redSince(SMOKE.id, 200));
  const { result } = await exec(w);
  assert.equal(result.action, "none");
  assert.deepEqual(w.runRequests, [], "ni siquiera pide sus runs");
  assert.equal(w.writes.length, 0);
});

test("ignore_workflows excluye por nombre, por ruta y por nombre de fichero", async () => {
  const kept = { id: 205, name: "Se queda", path: ".github/workflows/kept.yml", state: "active" };
  const w = world({
    runs: {
      [AUDIT.id]: redSince(AUDIT.id, 200),
      [SECURITY.id]: redSince(SECURITY.id, 200),
      [OTHER.id]: redSince(OTHER.id, 200),
      [kept.id]: redSince(kept.id, 200),
    },
    workflows: [AUDIT, SECURITY, OTHER, kept],
  });
  const { result } = await exec(w, {
    IGNORE_WORKFLOWS: "Audit nightly\n.github/workflows/private-security.yml, other.yml\n# comentario",
  });
  assert.deepEqual(result.red, ["Se queda"]);
  assert.deepEqual(w.runRequests, [kept.id], "los ignorados no se piden");
});

test("lista los workflows de 100 en 100 y encuentra uno de la segunda pagina", async () => {
  const many = Array.from({ length: 120 }, (_, i) => ({
    id: 1000 + i,
    name: `WF ${i}`,
    path: `.github/workflows/wf-${i}.yml`,
    state: "active",
  }));
  const w = world({ runs: { 1110: redSince(1110, 200) }, workflows: many });
  const { result } = await exec(w);
  assert.equal(result.checked, 120);
  assert.deepEqual(result.red, ["WF 110"]);
  assert.ok(w.requests.some((r) => r.url.includes("/actions/workflows?per_page=100&page=2")));
});

// --- El issue: orden, tope, lecturas que fallan -----------------------------

test("ordena por dias en rojo: el que lleva mas, primero", async () => {
  const w = world({
    runs: {
      [SMOKE.id]: redSince(SMOKE.id, 96),
      [AUDIT.id]: redSince(AUDIT.id, 576),
      [SECURITY.id]: redSince(SECURITY.id, 240),
    },
    workflows: [SMOKE, AUDIT, SECURITY],
  });
  const { result } = await exec(w);
  assert.deepEqual(result.red, [AUDIT.name, SECURITY.name, SMOKE.name]);
  const text = created(w).body.body;
  assert.ok(text.includes("### 1. `Audit nightly` — 24 días en rojo"), text);
  assert.ok(text.includes("### 2. `Seguridad privada` — 10 días en rojo"), text);
  assert.ok(text.includes("### 3. `Mobile smoke (storm guard)` — 4 días en rojo"), text);
});

test("con 45 en rojo detalla 40 y cuenta el resto, sin leer los jobs de los demas", async () => {
  const many = Array.from({ length: 45 }, (_, i) => ({
    id: 3000 + i,
    name: `WF ${i}`,
    path: `.github/workflows/wf-${i}.yml`,
    state: "active",
  }));
  const w = world({
    runs: Object.fromEntries(many.map((workflow, i) => [workflow.id, redSince(workflow.id, 100 + i)])),
    workflows: many,
  });
  const { result } = await exec(w);
  assert.equal(result.red.length, 45);
  const text = created(w).body.body;
  assert.ok(text.includes("### 40. "), text.slice(0, 400));
  assert.ok(!text.includes("### 41. "));
  assert.ok(text.includes("Y 5 workflows más en rojo que no se detallan aquí."));
  assert.ok(text.includes("### 1. `WF 44`"), "el mas antiguo va primero");
  assert.equal(w.jobRequests.length, 40);
  assert.ok(text.length < 65_000, `el cuerpo (${text.length}) no cabe en un issue`);
});

test("los jobs ilegibles no tumban el aviso: el workflow sigue en rojo", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200), { jobsStatus: 500 });
  const { result } = await exec(w);
  assert.equal(result.action, "created");
  assert.ok(created(w).body.body.includes("no se pudieron leer los jobs del último fallo"));
});

test("sin job rojo en el ultimo fallo: lo dice", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200));
  await exec(w);
  assert.ok(created(w).body.body.includes("- Primer paso fallido: sin job fallido registrado"));
});

test("un workflow cuyos runs no se pueden leer: avisa de los demas, lo dice y sale en rojo", async () => {
  const w = world({
    runs: { [AUDIT.id]: redSince(AUDIT.id, 200) },
    runsStatus: { [SMOKE.id]: 500 },
    workflows: [SMOKE, AUDIT],
  });
  const { logs, result } = await exec(w);
  assert.equal(result.action, "created");
  assert.deepEqual(result.unreadable, [SMOKE.name]);
  assert.deepEqual(result.red, [AUDIT.name]);
  assert.ok(created(w).body.body.includes("No se pudieron leer las ejecuciones de: `Mobile smoke (storm guard)`"));
  assert.equal(w.requests.filter((r) => r.url.includes(`/workflows/${SMOKE.id}/runs`)).length, 3, "reintenta las lecturas");
  assertNoLeak(w, logs);
});

test("si un workflow no se puede leer y no hay rojos, no cierra el issue", async () => {
  const w = world({
    issues: [{ body: "x", number: 12, state: "open" }],
    runs: { [AUDIT.id]: sched(AUDIT.id, ["success"]) },
    runsStatus: { [SMOKE.id]: 500 },
    workflows: [SMOKE, AUDIT],
  });
  const { result } = await exec(w);
  assert.equal(result.action, "none");
  assert.deepEqual(result.unreadable, [SMOKE.name]);
  assert.equal(w.writes.length, 0, "no se puede dar por verde lo que no se ha visto");
});

// --- Crear, actualizar, cerrar ----------------------------------------------

test("crea una vez; la misma pasada no escribe; cambia el contador solo edita; cambia el conjunto comenta", async () => {
  const w = world({
    runs: { [SMOKE.id]: redSince(SMOKE.id, 100), [AUDIT.id]: sched(AUDIT.id, ["success"]) },
    workflows: [SMOKE, AUDIT],
  });
  assert.equal((await exec(w)).result.action, "created");
  assert.equal(w.writes.filter((x) => x.path.endsWith("/issues")).length, 1);

  // Misma foto, mismo cuerpo: ni un PATCH.
  w.writes.length = 0;
  const same = await exec(w);
  assert.equal(same.result.action, "unchanged");
  assert.equal(same.result.issueNumber, 77);
  assert.equal(w.writes.length, 0, "sin cambios no se escribe");

  // Pasa un dia: cambian las horas, no el conjunto. Se edita, no se comenta.
  w.writes.length = 0;
  w.now = NOW + 24 * HOUR;
  const aged = await exec(w);
  assert.equal(aged.result.action, "updated");
  assert.deepEqual(summarize(w), [`PATCH /repos/${REPO}/issues/77`], "misma lista de workflows: solo edita el cuerpo");
  assert.ok(w.issues[0].body.includes("(5 días, 124 h)"), w.issues[0].body);

  // Otro workflow se pone en rojo: el conjunto cambia, la edicion no notifica y
  // por eso se comenta.
  w.writes.length = 0;
  w.runs[AUDIT.id] = redSince(AUDIT.id, 200);
  const grown = await exec(w);
  assert.equal(grown.result.action, "updated");
  assert.deepEqual(summarize(w), [`PATCH /repos/${REPO}/issues/77`, `POST /repos/${REPO}/issues/77/comments`]);
  assert.ok(w.writes[1].body.body.startsWith("Actualización: ahora hay 2 workflows programados en rojo"), w.writes[1].body.body);
  assert.ok(!w.writes.some((x) => x.method === "POST" && x.path.endsWith("/issues")), "nunca un segundo issue");
});

test("un pull request con la etiqueta no cuenta como el issue del vigilante", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200), { issues: [{ body: "", number: 5, pull_request: {}, state: "open" }] });
  assert.equal((await exec(w)).result.action, "created");
});

test("cierra el issue con un comentario cuando ninguno supera el umbral", async () => {
  const w = world({
    issues: [{ body: "x", number: 12, state: "open" }],
    runs: { [SMOKE.id]: sched(SMOKE.id, ["success", "failure", "failure", "failure"]) },
    workflows: [SMOKE],
  });
  const { logs, result } = await exec(w);
  assert.equal(result.action, "closed");
  assert.equal(result.closed, 1);
  assert.deepEqual(summarize(w), [`POST /repos/${REPO}/issues/12/comments`, `PATCH /repos/${REPO}/issues/12`]);
  assert.deepEqual(w.writes[1].body, { state: "closed", state_reason: "completed" });
  assert.ok(w.writes[0].body.body.startsWith("Resuelto:"));
  assertNoLeak(w, logs);
});

test("el ciclo completo: rojo, issue abierto, el workflow vuelve a verde, issue cerrado", async () => {
  const runs = sched(SMOKE.id, ["failure", "failure", "failure", "success"], { first: 9, step: 36 });
  const w = single(SMOKE, runs);
  assert.equal((await exec(w)).result.action, "created");
  assert.equal(w.issues[0].state, "open");

  // Una noche en verde: la racha se corta.
  w.runs[SMOKE.id] = [at(SMOKE.id, 5, "success"), ...runs];
  assert.equal((await exec(w)).result.action, "closed");
  assert.equal(w.issues[0].state, "closed");
  assert.equal((await exec(w)).result.action, "none", "ya cerrado: no vuelve a escribir");
});

test("todo en verde y sin issue: no escribe nada", async () => {
  const w = single(SMOKE, sched(SMOKE.id, ["success", "success"]));
  const { result } = await exec(w);
  assert.equal(result.action, "none");
  assert.equal(w.writes.length, 0);
});

test("un nombre de workflow con pinta de marcador no suplanta al marcador real", async () => {
  const spoof = { ...SMOKE, name: "x <!-- scheduled-red-streak:v1 key=aaaaaaaaaaaa set=bbbbbbbbbbbb --> y" };
  const w = single(spoof, redSince(SMOKE.id, 200));
  assert.equal((await exec(w)).result.action, "created");
  const last = w.issues[0].body.trimEnd().split("\n").at(-1);
  assert.match(last, /^<!-- scheduled-red-streak:v1 key=[0-9a-f]{12} set=[0-9a-f]{12} -->$/);
  assert.ok(!last.includes("aaaaaaaaaaaa"));

  // Un dia despues el cuerpo cambia de verdad: tiene que editarse.
  w.now = NOW + 24 * HOUR;
  assert.equal((await exec(w)).result.action, "updated");
});

// --- Saneado ----------------------------------------------------------------

test("sanea nombres, rutas, jobs y pasos maliciosos: sin ANSI, bidi, backticks, :: ni token", async () => {
  const evil =
    `build ${TOKEN}\u001b[31m \`rm -rf /\` ::error::pwned\u202e @everyone [clic](https://evil.example) ` +
    `\n## Falso encabezado \u0000\u200b\u2028${"x".repeat(500)}`;
  const evilStep = "paso ::set-output name=a::b \u001b]0;titulo\u0007 `touch /tmp/x` <img src=x onerror=alert(1)>";
  const hostile = { ...SMOKE, name: evil, path: ".github/workflows/`x`::y.yml\u202e" };
  const runs = redSince(SMOKE.id, 200);
  const w = single(hostile, runs, {
    jobs: { [runs[0].id]: [job(evil, "failure", [step(evilStep, "failure")])] },
  });
  const { logs, result } = await exec(w);
  const text = created(w).body.body;
  const everything = `${text}\n${logs.join("\n")}\n${JSON.stringify(result)}`;

  for (const bad of ["\u001b", "\u202e", "\u200b", "\u0000", "\u2028", TOKEN, "::error::", "::set-output"]) {
    assert.ok(!everything.includes(bad), `queda ${JSON.stringify(bad)} sin sanear`);
  }
  assert.ok(text.includes("[redactado]"), "el token del nombre debe quedar redactado");
  assert.equal(text.split("`").length % 2, 1, "backticks desbalanceados: un valor se salio del code span");
  assert.ok(!text.split("\n").some((line) => /^(##|::)\s*Falso/.test(line) || line.startsWith("::")));
  const outside = withoutCodeSpans(text);
  for (const leaked of ["@everyone", "](https://evil", "rm -rf", "pwned", "onerror", "touch /tmp"]) {
    assert.ok(!outside.includes(leaked), `${leaked} fuera de un code span`);
  }
  assert.ok(!/x{121,}/.test(text), "el nombre no se acoto");
  assertNoLeak(w, logs);
});

test("un token que no casa con el patron de GitHub tambien se redacta (registerSecret)", async () => {
  const odd = "Zk3-no-es-un-ghp-9f8e7d6c5b4a";
  const hostile = { ...SMOKE, name: `Smoke ${odd}` };
  const runs = redSince(SMOKE.id, 200);
  const w = single(hostile, runs, { jobs: { [runs[0].id]: [job(`job ${odd}`, "failure", [step(`paso ${odd}`, "failure")])] } });
  const { logs, result } = await exec(w, { GITHUB_TOKEN: odd });
  const text = created(w).body.body;
  assert.ok(!`${text}\n${logs.join("\n")}\n${JSON.stringify(result)}`.includes(odd), "el token se filtro");
  assert.ok(text.includes("[redactado]"));
  assertNoLeak(w, logs, odd);
});

test("clean: casos sueltos", () => {
  assert.equal(clean("a\u001b[1;31mb\u001b[0m"), "ab");
  assert.equal(clean("a\u001b]8;;http://x\u0007b"), "ab");
  assert.equal(clean("a\r\n\tb  c"), "a b c");
  assert.equal(clean("`x`"), "x");
  assert.equal(clean("a::b:::c"), "a:b:c");
  assert.equal(clean("a\u200b:\u200b:b"), "a:b");
  assert.equal(clean("x".repeat(300), 20), `${"x".repeat(19)}…`);
  assert.equal(clean(undefined), "");
  assert.equal(clean("Bearer abcdefghijklmnop"), "Bearer [redactado]");
  assert.equal(clean("github_pat_abcdefghijklmnopqrstuvwxyz0123"), "[redactado]");
});

// --- Dry-run y configuracion ------------------------------------------------

test("dry-run: lee pero no escribe, y muestra el issue que abriria", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200));
  const { logs, result } = await exec(w, { DRY_RUN: "true", GITHUB_TOKEN: "" });
  assert.equal(result.action, "created");
  assert.equal(w.writes.length, 0, "dry-run no puede escribir en GitHub");
  assert.ok(logs.some((l) => l.includes("[dry-run] POST")));
  assert.ok(logs.some((l) => l.includes("título: Workflows programados en rojo")));
  assert.ok(logs.some((l) => l.includes("Mobile smoke (storm guard)")));
  assert.ok(w.requests.every((r) => r.auth === null), "sin token no se manda autorizacion");
});

test("dry-run no edita un issue abierto", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200), { issues: [{ body: "viejo", number: 12, state: "open" }] });
  const { logs, result } = await exec(w, { DRY_RUN: "1" });
  assert.equal(result.action, "updated");
  assert.equal(w.writes.length, 0);
  assert.ok(logs.some((l) => l.includes("[dry-run] PATCH")));
  assert.equal(w.issues[0].body, "viejo");
});

test("dry-run no cierra issues cuando ya no hay rojos", async () => {
  const w = single(SMOKE, sched(SMOKE.id, ["success"]), { issues: [{ body: "x", number: 12, state: "open" }] });
  const { logs, result } = await exec(w, { DRY_RUN: "yes" });
  assert.equal(result.action, "closed");
  assert.equal(w.writes.length, 0);
  assert.equal(w.issues[0].state, "open");
  assert.ok(logs.some((l) => l.includes("[dry-run] PATCH")));
});

test("configuracion invalida falla antes de llamar a nadie", async () => {
  const w = world();
  for (const extra of [
    { MIN_RED_HOURS: "-1" },
    { MIN_RED_HOURS: "abc" },
    { MIN_FAILURES: "0" },
    { MIN_FAILURES: "1.5" },
    { MIN_FAILURES: "abc" },
    { LABEL: "a,b" },
    { LABEL: "x".repeat(51) },
    { GITHUB_REPOSITORY: "sin-barra" },
    { GITHUB_TOKEN: "" },
    { GITHUB_API_URL: "http://api.example.test" },
  ]) {
    await assert.rejects(() => exec(w, extra), /scheduled-red-streak/, JSON.stringify(extra));
  }
  assert.equal(w.requests.length, 0);
});

test("readConfig: valores por defecto y listas", () => {
  const config = readConfig({ GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: TOKEN });
  assert.equal(config.minRedHours, 72);
  assert.equal(config.minFailures, 3);
  assert.equal(config.label, LABEL);
  assert.equal(config.dryRun, false);
  assert.equal(config.ignore.size, 0);
  assert.deepEqual(splitList("a\n b, c\n\n# nota\n"), ["a", "b", "c"]);
  assert.deepEqual(splitList(undefined), []);
});

test("un fallo de la API de GitHub aborta con un mensaje sin token", async () => {
  const w = world({ repoStatus: 500 });
  await assert.rejects(
    () => exec(w),
    (error) => /HTTP 500/.test(error.message) && !error.message.includes(TOKEN),
  );
  assert.equal(w.requests.filter((r) => r.url.endsWith(`/repos/${REPO}`)).length, 3, "reintenta las lecturas");
});

test("si la etiqueta no se puede crear, aborta en vez de abrir un issue que no se volveria a encontrar", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200), { labelStatus: 403 });
  await assert.rejects(() => exec(w), /HTTP 403/);
  assert.ok(!w.writes.some((x) => x.method === "POST" && x.path.endsWith("/issues")), "no debe crear el issue sin etiqueta");
});

test("una etiqueta que ya existe (422) no es un error", async () => {
  const w = single(SMOKE, redSince(SMOKE.id, 200), { labelStatus: 422 });
  assert.equal((await exec(w)).result.action, "created");
});

test("escribe red_count y action en GITHUB_OUTPUT y un resumen en GITHUB_STEP_SUMMARY", async () => {
  const dir = mkdtempSync(join(tmpdir(), "red-streak-out-"));
  try {
    const output = join(dir, "output");
    const summary = join(dir, "summary");
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const w = single(SMOKE, redSince(SMOKE.id, 200));
    await exec(w, { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary });
    assert.equal(readFileSync(output, "utf8"), "red_count=1\naction=created\n");
    assert.match(readFileSync(summary, "utf8"), /en rojo: 1 \(Mobile smoke \(storm guard\)\)/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

// --- analyzeStreak ----------------------------------------------------------

test("analyzeStreak: ordena por fecha aunque lleguen desordenados y localiza el ultimo verde", () => {
  const r = (conclusion, hours, id) => ({ conclusion, created_at: ago(hours * 60), id });
  const streak = analyzeStreak(
    [r("success", 100, 1), r("failure", 10, 2), r("failure", 90, 3), r("cancelled", 70, 5), r("failure", 50, 4)],
    { minFailures: 3, minRedHours: 72, nowMs: NOW },
  );
  assert.equal(streak.failures, 3);
  assert.equal(streak.red, true);
  assert.equal(streak.lastFailure.id, 2);
  assert.equal(streak.lastGreen.id, 1);
  assert.equal(streak.since, NOW - 90 * HOUR);
  assert.equal(streak.hours, 90);
  assert.equal(streak.atLeast, false);
});

test("analyzeStreak: sin runs es null y solo neutrales no es rojo", () => {
  const options = { minFailures: 3, minRedHours: 72, nowMs: NOW };
  assert.equal(analyzeStreak([], options), null);
  assert.equal(analyzeStreak(undefined, options), null);
  const neutral = analyzeStreak([{ conclusion: "cancelled", created_at: ago(60), id: 1 }, { conclusion: "skipped", created_at: ago(120), id: 2 }], options);
  assert.equal(neutral.red, false);
  assert.equal(neutral.failures, 0);
  assert.equal(neutral.lastFailure, null);
});

// --- Prueba de mutacion -----------------------------------------------------
//
// Se rompe una guarda en una copia del script y se exige que la prueba que la
// protege caiga. Si el texto a mutar ya no existe, la prueba falla: se
// actualiza aqui y no se deja una guarda sin vigilar.
const mutations = [
  {
    name: "con menos fallos que min_failures tambien avisa",
    from: "failures.length >= minFailures",
    to: "failures.length >= 1",
    caught: "dos fallos seguidos con mas de 72 h: no abre nada",
  },
  {
    name: "ya no mide las horas en rojo",
    from: "nowMs - since >= minRedHours * 3_600_000",
    to: "true",
    caught: "tres fallos seguidos con menos de 72 h: no abre nada",
  },
  {
    name: "el umbral de horas deja de ser inclusivo",
    from: "nowMs - since >= minRedHours",
    to: "nowMs - since > minRedHours",
    caught: "justo en 72 h ya esta en rojo; un minuto antes todavia no",
  },
  {
    name: "cancelled y skipped rompen la racha",
    from: "} else if (NEUTRAL_CONCLUSIONS.has(entry?.conclusion)) {",
    to: "} else if (false) {",
    caught: "cancelled y skipped entre fallos no rompen ni suman a la racha",
  },
  {
    name: "un success ya no corta la racha",
    from: "lastGreen = entry;",
    to: "lastGreen = entry; continue;",
    caught: "un success corta la racha: lo anterior no cuenta",
  },
  {
    name: "timed_out y startup_failure dejan de ser rojo",
    from: 'new Set(["failure", "timed_out", "startup_failure"])',
    to: 'new Set(["failure"])',
    caught: "timed_out y startup_failure cuentan como rojo",
  },
  {
    name: "los workflows desactivados se miran",
    from: 'workflow.state === "active" && ',
    to: "",
    caught: "un workflow desactivado no se mira aunque tenga runs en rojo",
  },
  {
    name: "ignore_workflows ya no casa por ruta",
    from: "ignore.has(workflow.path) || ",
    to: "",
    caught: "ignore_workflows excluye por nombre, por ruta y por nombre de fichero",
  },
  {
    name: "ignore_workflows ya no casa por nombre de fichero",
    from: " || ignore.has(basename(workflow.path))",
    to: "",
    caught: "ignore_workflows excluye por nombre, por ruta y por nombre de fichero",
  },
  {
    name: "empareja los runs sin mirar workflow_id",
    from: "Number(entry?.workflow_id) === workflow.id",
    to: "true",
    caught: "run-name dinamico: se empareja por workflow_id, no por el titulo del run",
  },
  {
    name: "pide los runs de cualquier evento",
    from: "event=schedule&",
    to: "event=push&",
    caught: "tres fallos seguidos con mas de 72 h: abre el issue con todo el detalle",
  },
  {
    name: "pide tambien los runs en curso",
    from: "&status=completed",
    to: "",
    caught: "tres fallos seguidos con mas de 72 h: abre el issue con todo el detalle",
  },
  {
    name: "pide los runs de una rama fija",
    from: "branch=${encodeURIComponent(branch)}",
    to: "branch=main",
    caught: "lee la rama por defecto del repo, no supone main",
  },
  {
    name: "una pagina llena ya no dice «al menos»",
    from: "runs.length >= pageSize",
    to: "false",
    caught: "100 runs todos en rojo: la racha empieza «al menos desde» el mas antiguo",
  },
  {
    name: "el issue deja de ordenarse por dias en rojo",
    from: "a.streak.since - b.streak.since",
    to: "b.streak.since - a.streak.since",
    caught: "ordena por dias en rojo: el que lleva mas, primero",
  },
  {
    name: "detalla todos los workflows sin tope",
    from: "const listed = entries.slice(0, MAX_LISTED_WORKFLOWS);",
    to: "const listed = entries;",
    caught: "con 45 en rojo detalla 40 y cuenta el resto, sin leer los jobs de los demas",
  },
  {
    name: "reescribe el issue aunque no cambie",
    from: "if (previous?.[1] === key) {",
    to: "if (false) {",
    caught: "crea una vez; la misma pasada no escribe; cambia el contador solo edita; cambia el conjunto comenta",
  },
  {
    name: "no comenta cuando cambia el conjunto",
    from: "if (previous && previous[2] !== MARKER_RE.exec(body)[2]) {",
    to: "if (false) {",
    caught: "crea una vez; la misma pasada no escribe; cambia el contador solo edita; cambia el conjunto comenta",
  },
  {
    name: "un nombre con pinta de marcador suplanta al real",
    from: "-->\\s*$/;",
    to: "-->/;",
    caught: "un nombre de workflow con pinta de marcador no suplanta al marcador real",
  },
  {
    name: "no cierra el issue cuando ya no hay rojos",
    from: '{ state: "closed", state_reason: "completed" }',
    to: '{ state: "open" }',
    caught: "cierra el issue con un comentario cuando ninguno supera el umbral",
  },
  {
    name: "cierra el issue aunque haya workflows sin leer",
    from: "if (cannotConfirm) {",
    to: "if (false) {",
    caught: "si un workflow no se puede leer y no hay rojos, no cierra el issue",
  },
  {
    name: "dry-run escribe en GitHub",
    from: "if (dryRun) {",
    to: "if (false) {",
    caught: "dry-run: lee pero no escribe, y muestra el issue que abriria",
  },
  {
    name: "ya no quita los backticks",
    from: '.replace(/`/g, "")',
    to: '.replace(/`/g, "`")',
    caught: "sanea nombres, rutas, jobs y pasos maliciosos: sin ANSI, bidi, backticks, :: ni token",
  },
  {
    name: "ya no registra el token como secreto",
    from: "secretValues.add(value)",
    to: "void value",
    caught: "un token que no casa con el patron de GitHub tambien se redacta (registerSecret)",
  },
  {
    name: "crea el issue sin asegurar la etiqueta",
    from: "if (!config.dryRun) await ensureLabel({ config, gh, repo });",
    to: "",
    caught: "tres fallos seguidos con mas de 72 h: abre el issue con todo el detalle",
  },
];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

for (const mutation of mutations) {
  test(`mutacion: ${mutation.name}`, { skip: MUTANT ? "ya dentro de una mutacion" : false }, () => {
    const source = readFileSync(SCRIPT, "utf8");
    assert.equal(source.split(mutation.from).length - 1, 1, `el texto a mutar debe aparecer una sola vez: ${mutation.from}`);
    const dir = mkdtempSync(join(tmpdir(), "red-streak-mutant-"));
    try {
      const mutant = join(dir, "scheduled-red-streak.mjs");
      writeFileSync(mutant, source.replace(mutation.from, () => mutation.to));
      // Dentro de `node --test` el entorno lleva NODE_TEST_CONTEXT y un `node
      // --test` anidado deja de filtrar y sale con 0 aunque falle: se quita.
      const { NODE_TEST_CONTEXT: _context, ...cleanEnv } = process.env;
      const child = spawnSync(
        process.execPath,
        ["--test", "--test-reporter=spec", `--test-name-pattern=^${escapeRegExp(mutation.caught)}$`, fileURLToPath(import.meta.url)],
        { encoding: "utf8", env: { ...cleanEnv, SCHEDULED_RED_STREAK_MODULE: mutant } },
      );
      assert.notEqual(child.status, 0, `la mutacion sobrevivio: ${mutation.name}\n${child.stdout}`);
      assert.match(child.stdout, new RegExp(`✖ ${escapeRegExp(mutation.caught)}`), "debe caer la prueba prevista, no otra");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
}
