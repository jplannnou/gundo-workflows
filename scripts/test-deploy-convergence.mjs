// Contrato del vigilante de convergencia de deploy (scripts/deploy-convergence.mjs).
//
// La API de GitHub y la URL de salud son un fetch simulado: no hay red. Cada
// caso fija una situacion real de la noche del 06-dic-2026 (verde falso, parada
// en el gate de SHA exacto, Cloud Build tras la aprobacion, cola de runner) y
// exige que el issue diga la CAUSA, no solo que algo va mal.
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
const SCRIPT = resolve(here, "deploy-convergence.mjs");
// Solo para la prueba de mutacion: apunta a una copia rota del script.
const MUTANT = process.env.DEPLOY_CONVERGENCE_MODULE;
const { clean, compileIgnore, extractSha, globToRegExp, ISSUE_TITLE, readPath, run, splitList } =
  await import(pathToFileURL(MUTANT ? resolve(MUTANT) : SCRIPT).href);

const REPO = "acme/svc";
const HEAD = "1234567890abcdef1234567890abcdef12345678";
const OLD = "0badc0de0badc0de0badc0de0badc0de0badc0de";
const MID = "feedfacefeedfacefeedfacefeedfacefeedface";
const NOW = Date.parse("2026-12-06T12:00:00Z");
const TOKEN = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
const commit = (sha, minutes) => ({ sha, commit: { committer: { date: ago(minutes) } } });

let nextRunId = 5000;
// Workflows del repo simulado. El `name` de un run es su titulo (run-name), que
// puede no coincidir con el del workflow: el script empareja por workflow_id.
const WORKFLOWS = [
  { id: 101, name: "CI", path: ".github/workflows/ci.yml" },
  { id: 102, name: "Seguridad privada", path: ".github/workflows/private-security.yml" },
  { id: 103, name: "Deploy", path: ".github/workflows/deploy.yml" },
];
const workflowId = (name) => WORKFLOWS.find((workflow) => workflow.name === name)?.id ?? 999;
const workflowRun = (name, over = {}) => ({
  conclusion: "success",
  created_at: ago(100),
  event: "push",
  head_sha: HEAD,
  id: nextRunId++,
  name,
  workflow_id: workflowId(name),
  run_attempt: 1,
  run_started_at: ago(100),
  status: "completed",
  ...over,
});
const job = (name, conclusion, over = {}) => ({ conclusion, name, status: "completed", steps: [], ...over });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });

// Un repo y un servicio simulados. `fetch` responde a las dos APIs; `writes`
// recoge cada escritura que llega a GitHub.
function world(over = {}) {
  const w = {
    branch: "main",
    branchRuns: [],
    commitFiles: {},
    compare: {
      commits: [commit(MID, 120)],
      files: [{ filename: "src/app.ts" }],
      status: "ahead",
      total_commits: 1,
    },
    head: HEAD,
    headDate: ago(120),
    health: { body: { commit: OLD }, type: "json" },
    healthCalls: 0,
    issues: [],
    jobs: {},
    labelStatus: 201,
    repoStatus: 200,
    requests: [],
    runs: [workflowRun("CI"), workflowRun("Seguridad privada")],
    workflows: WORKFLOWS,
    writes: [],
    ...over,
  };

  w.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    w.requests.push({ auth: init.headers?.authorization ?? null, host: u.host, method, url: u.href });

    if (u.host === "health.example.test") {
      w.healthCalls += 1;
      const h = w.health;
      if (h.type === "network") {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      }
      if (h.type === "status") return new Response("down", { status: h.status });
      if (h.type === "text") return new Response(h.text, { status: 200 });
      return json(h.body);
    }
    assert.equal(u.host, "api.github.com", `host inesperado: ${u.host}`);

    const base = `/repos/${REPO}`;
    const path = u.pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") w.writes.push({ body, method, path });

    if (method === "GET" && path === base) {
      return w.repoStatus === 200 ? json({ default_branch: w.branch }) : json({}, w.repoStatus);
    }
    if (method === "GET" && path === `${base}/branches/${w.branch}`) {
      return json({ commit: { commit: { committer: { date: w.headDate } }, sha: w.head } });
    }
    let m = path.match(/^\/repos\/acme\/svc\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/);
    if (method === "GET" && m) {
      if (w.compare === 404) return json({ message: "Not Found" }, 404);
      return json(w.compare);
    }
    m = path.match(/^\/repos\/acme\/svc\/commits\/([0-9a-f]{40})$/);
    if (method === "GET" && m) {
      return json({ files: w.commitFiles[m[1]] ?? [{ filename: "src/other.ts" }], sha: m[1] });
    }
    if (method === "GET" && path === `${base}/actions/workflows`) {
      return json({ total_count: w.workflows.length, workflows: w.workflows });
    }
    if (method === "GET" && path === `${base}/actions/runs`) {
      return json({ workflow_runs: u.searchParams.has("head_sha") ? w.runs : w.branchRuns });
    }
    m = path.match(/^\/repos\/acme\/svc\/actions\/runs\/(\d+)\/jobs$/);
    if (method === "GET" && m) return json({ jobs: w.jobs[m[1]] ?? [] });
    if (method === "GET" && path === `${base}/issues`) {
      assert.equal(u.searchParams.get("state"), "open");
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
      CERTIFYING_WORKFLOWS: "CI,Seguridad privada",
      DEPLOY_WORKFLOW: "Deploy",
      GITHUB_REPOSITORY: REPO,
      GITHUB_TOKEN: TOKEN,
      GRACE_MINUTES: "45",
      HEALTH_URL: "https://health.example.test/health?key=SECRET_QUERY",
      IGNORE_PATHS: "",
      LABEL: "deploy-sin-converger",
      SHA_FIELD: "commit",
      ...extra,
    },
    fetchImpl: w.fetch,
    log: (message) => logs.push(String(message)),
    now: () => NOW,
    sleep: async () => {},
  });
  return { logs, result };
}

const withoutCodeSpans = (text) => text.replace(/`[^`\n]*`/g, "");
const created = (w) => w.writes.find((write) => write.method === "POST" && write.path.endsWith("/issues"));

// El token no se imprime, no va al issue y nunca viaja a la URL de salud.
function assertNoLeak(w, logs) {
  const everything = [...logs, ...w.writes.map((write) => JSON.stringify(write.body ?? ""))].join("\n");
  assert.ok(!everything.includes(TOKEN), "el token aparece en logs o escrituras");
  assert.ok(!everything.includes("SECRET_QUERY"), "la query de la URL de salud se filtro");
  for (const request of w.requests.filter((entry) => entry.host === "health.example.test")) {
    assert.equal(request.auth, null, "el token viajo a la URL de salud");
  }
  for (const line of logs.flatMap((entry) => entry.split("\n"))) {
    assert.ok(!line.trimStart().startsWith("::"), `linea de log con comando de workflow: ${line}`);
  }
}

// --- Convergencia ----------------------------------------------------------

test("converge: el servicio sirve la cabeza (identical) y no escribe nada", async () => {
  const w = world({ health: { body: { commit: HEAD }, type: "json" } });
  const { logs, result } = await exec(w);
  assert.equal(result.converged, true);
  assert.equal(result.action, "none");
  assert.equal(w.writes.length, 0);
  assert.ok(!w.requests.some((r) => r.url.includes("/compare/")), "no hacia falta comparar");
  assertNoLeak(w, logs);
});

test("converge: la cabeza ya esta contenida en lo servido (compare behind)", async () => {
  const w = world({ compare: { status: "behind" } });
  const { logs, result } = await exec(w);
  assert.equal(result.converged, true);
  assert.equal(w.writes.length, 0);
  const compare = w.requests.find((r) => r.url.includes("/compare/"));
  assert.ok(compare.url.includes(`/compare/${OLD}...${HEAD}`), "compare debe ser servido...cabeza");
  assertNoLeak(w, logs);
});

test("converge: compare identical", async () => {
  const w = world({ compare: { status: "identical" } });
  assert.equal((await exec(w)).result.converged, true);
});

test("converge: la diferencia solo toca rutas ignoradas", async () => {
  const w = world({
    compare: {
      commits: [commit(MID, 300)],
      files: [{ filename: "docs/guia.md" }, { filename: "README.md" }, { filename: "a/b/c/NOTAS.md" }, { filename: "docs/x/y/z.png" }],
      status: "ahead",
      total_commits: 3,
    },
  });
  const { result } = await exec(w, { IGNORE_PATHS: "docs/**\n**/*.md" });
  assert.equal(result.converged, true);
  assert.equal(w.writes.length, 0);
});

test("no converge si algun fichero queda fuera de las rutas ignoradas", async () => {
  const w = world({
    compare: { commits: [commit(MID, 300)], files: [{ filename: "docs/guia.md" }, { filename: "src/app.ts" }], status: "ahead", total_commits: 2 },
  });
  const { result } = await exec(w, { IGNORE_PATHS: "docs/**,**/*.md" });
  assert.equal(result.converged, false);
  assert.equal(result.action, "created");
});

test("un renombrado desde una ruta relevante hacia una ignorada no converge", async () => {
  const w = world({
    compare: {
      commits: [commit(MID, 300)],
      files: [{ filename: "docs/servidor.md", previous_filename: "src/servidor.ts", status: "renamed" }],
      status: "ahead",
      total_commits: 1,
    },
  });
  const { result } = await exec(w, { IGNORE_PATHS: "docs/**" });
  assert.equal(result.converged, false);
});

test("con 300 ficheros el compare esta truncado y no se da por convergido", async () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/f${i}.md` }));
  const w = world({ compare: { commits: [commit(MID, 300)], files, status: "ahead", total_commits: 1 } });
  const { result } = await exec(w, { IGNORE_PATHS: "docs/**" });
  assert.equal(result.converged, false);
});

test("un compare ahead sin ficheros converge: el arbol es el mismo", async () => {
  const w = world({ compare: { commits: [commit(MID, 300)], files: [], status: "ahead", total_commits: 2 } });
  assert.equal((await exec(w)).result.converged, true);
});

// --- Margen de gracia ------------------------------------------------------

test("dentro del margen no abre issue", async () => {
  const w = world({ compare: { commits: [commit(MID, 10)], files: [{ filename: "src/app.ts" }], status: "ahead", total_commits: 1 } });
  const { logs, result } = await exec(w);
  assert.equal(result.converged, false);
  assert.equal(result.action, "within-grace");
  assert.equal(w.writes.length, 0);
  assert.ok(!w.requests.some((r) => r.url.includes("/actions/runs")), "no hace falta diagnosticar dentro del margen");
  assertNoLeak(w, logs);
});

test("el margen se mide desde el commit relevante mas antiguo, no desde uno solo de docs", async () => {
  const DOCS = "d0c5d0c5d0c5d0c5d0c5d0c5d0c5d0c5d0c5d0c5";
  const w = world({
    commitFiles: { [DOCS]: [{ filename: "docs/a.md" }], [MID]: [{ filename: "src/app.ts" }] },
    compare: {
      commits: [commit(MID, 20), commit(DOCS, 300)], // desordenado a proposito
      files: [{ filename: "docs/a.md" }, { filename: "src/app.ts" }],
      status: "ahead",
      total_commits: 2,
    },
  });
  const { result } = await exec(w, { IGNORE_PATHS: "docs/**" });
  assert.equal(result.action, "within-grace");
  assert.equal(result.minutesBehind, 20);
  assert.ok(w.requests.some((r) => r.url.endsWith(`/commits/${DOCS}`)), "debe haber mirado el commit de docs");
});

test("pasado el margen, los minutos salen del commit relevante mas antiguo", async () => {
  const w = world({ compare: { commits: [commit(MID, 61)], files: [{ filename: "src/app.ts" }], status: "ahead", total_commits: 1 } });
  const { result } = await exec(w);
  assert.equal(result.action, "created");
  assert.equal(result.minutesBehind, 61);
  assert.ok(created(w).body.body.includes("**61 min**"));
});

// --- Causa del issue -------------------------------------------------------

test("verde falso: Deploy en success con los jobs de promocion omitidos", async () => {
  const deploy = workflowRun("Deploy", { event: "workflow_run" });
  const w = world({
    jobs: { [deploy.id]: [job("Gate de SHA exacto", "success"), job("Promote to Cloud Run", "skipped"), job("Cloud Build deploy", "skipped")] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  const { logs, result } = await exec(w);
  assert.equal(result.kind, "false-green");
  const issue = created(w).body;
  assert.equal(issue.title, ISSUE_TITLE);
  assert.deepEqual(issue.labels, ["deploy-sin-converger"]);
  assert.ok(issue.body.includes("Deploy en verde sin promover (verde falso)"));
  assert.ok(issue.body.includes(`https://github.com/${REPO}/actions/runs/${deploy.id}`));
  assert.ok(issue.body.includes(OLD) && issue.body.includes(HEAD), "debe llevar el SHA servido y el de la cabeza");
  assert.ok(issue.body.includes(`/compare/${OLD}...${HEAD}`));
  assert.ok(/`CI`: `completed \/ success`/.test(issue.body), "debe listar la certificacion");
  assert.ok(/`Seguridad privada`: `completed \/ success`/.test(issue.body));
  assert.ok(issue.body.includes("`Promote to Cloud Run`: `skipped`"));
  assert.ok(w.writes.some((x) => x.path.endsWith("/labels")), "debe asegurar la etiqueta antes de crear");
  assertNoLeak(w, logs);
});

test("verde falso: el run entero omitido (skipped)", async () => {
  const deploy = workflowRun("Deploy", { conclusion: "skipped" });
  const w = world({ jobs: { [deploy.id]: [job("Gate", "skipped"), job("Deploy", "skipped")] }, runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy] });
  const { result } = await exec(w);
  assert.equal(result.kind, "false-green");
  assert.ok(created(w).body.body.includes("Deploy omitido (skipped) sin promover"));
});

// El `name` de un run es su run-name («Deploy · CI · <sha>»), no el del
// workflow: emparejar por nombre daba «no hay Deploy» con Deploy presente
// (06-dic-2026, en el primer dry-run real contra payments).
test("Deploy con run-name dinamico: se empareja por workflow_id, no por el titulo del run", async () => {
  const deploy = workflowRun("Deploy", { event: "workflow_run", name: `Deploy · CI · ${HEAD}` });
  const w = world({
    jobs: { [deploy.id]: [job("Gate", "success"), job("Promote to Cloud Run", "skipped")] },
    runs: [workflowRun("CI", { name: "fix: algo" }), workflowRun("Seguridad privada"), deploy],
  });
  const { result } = await exec(w);
  assert.equal(result.kind, "false-green");
  const body = created(w).body.body;
  assert.ok(body.includes(`/actions/runs/${deploy.id}`), body);
  assert.ok(/`CI`: `completed \/ success`/.test(body), "CI con run-name tambien certifica");
});

test("un run de otro workflow con el mismo titulo no cuenta como Deploy", async () => {
  const impostor = { ...workflowRun("Deploy", { conclusion: "failure" }), workflow_id: 999 };
  const w = world({ runs: [workflowRun("CI"), workflowRun("Seguridad privada"), impostor] });
  assert.equal((await exec(w)).result.kind, "no-deploy-run");
});

test("dos Deploy para la cabeza: el verde falso mas reciente no tapa el fallo del otro", async () => {
  const failed = workflowRun("Deploy", { conclusion: "failure", created_at: ago(90), event: "workflow_run" });
  const falseGreen = workflowRun("Deploy", { created_at: ago(80), event: "workflow_run" });
  const w = world({
    jobs: {
      [failed.id]: [job("Verify current main revision", "failure", { steps: [{ conclusion: "failure", name: "Exact SHA" }] })],
      [falseGreen.id]: [job("Verify current main revision", "success"), job("Canary deploy", "skipped")],
    },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), falseGreen, failed],
  });
  const { result } = await exec(w);
  assert.equal(result.kind, "failed");
  const body = created(w).body.body;
  assert.ok(body.includes(`/actions/runs/${failed.id}`));
  assert.ok(body.includes("Hay 2 ejecuciones de `Deploy` para este commit"), body);
  assert.ok(body.includes(`/actions/runs/${falseGreen.id}`), "lista el otro run");
});

test("dos Deploy para la cabeza: el que sigue en curso decide", async () => {
  const falseGreen = workflowRun("Deploy", { created_at: ago(30), event: "workflow_run" });
  const running = workflowRun("Deploy", { conclusion: null, created_at: ago(40), status: "in_progress" });
  const w = world({
    jobs: { [falseGreen.id]: [job("Canary deploy", "skipped")], [running.id]: [] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), falseGreen, running],
  });
  assert.equal((await exec(w)).result.kind, "in-progress");
});

test("deploy_workflow que no existe en el repo: el issue lo dice", async () => {
  const w = world({ workflows: WORKFLOWS.filter((workflow) => workflow.name !== "Deploy") });
  const { result } = await exec(w);
  assert.equal(result.kind, "no-deploy-run");
  assert.ok(created(w).body.body.includes("No hay ningún workflow llamado `Deploy` en el repo"));
});

test("paso fallido en el gate de SHA exacto: job > paso", async () => {
  const deploy = workflowRun("Deploy", { conclusion: "failure" });
  const w = world({
    jobs: {
      [deploy.id]: [
        job("Deploy backend", "failure", {
          steps: [
            { conclusion: "success", name: "Checkout" },
            { conclusion: "failure", name: "Exige SHA exacto en main" },
            { conclusion: "skipped", name: "Cloud Build submit" },
          ],
        }),
      ],
    },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  const { result } = await exec(w);
  assert.equal(result.kind, "failed");
  const text = created(w).body.body;
  assert.ok(text.includes("job `Deploy backend` > paso `Exige SHA exacto en main`"), text);
  assert.ok(!text.includes("verde falso"));
});

test("paso fallido: Cloud Build despues de la aprobacion", async () => {
  const deploy = workflowRun("Deploy", { conclusion: "failure" });
  const w = world({
    jobs: {
      [deploy.id]: [
        job("Aprobacion", "success"),
        job("Deploy", "failure", { steps: [{ conclusion: "success", name: "Auth" }, { conclusion: "failure", name: "Cloud Build" }] }),
      ],
    },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  const { result } = await exec(w);
  assert.equal(result.kind, "failed");
  assert.ok(created(w).body.body.includes("job `Deploy` > paso `Cloud Build`"));
});

test("en cola de runner: dice desde cuando y con que etiquetas", async () => {
  const deploy = workflowRun("Deploy", { conclusion: null, run_started_at: ago(90), status: "queued" });
  const w = world({
    jobs: { [deploy.id]: [{ conclusion: null, created_at: ago(90), labels: ["self-hosted", "gundo-local"], name: "Deploy", status: "queued" }] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  const { result } = await exec(w);
  assert.equal(result.kind, "queued");
  const text = created(w).body.body;
  assert.ok(text.includes("cola de runner desde 2026-12-06T10:30:00Z (90 min)"), text);
  assert.ok(text.includes("self-hosted, gundo-local"));
});

test("Deploy en curso o esperando aprobacion", async () => {
  const running = workflowRun("Deploy", { conclusion: null, status: "in_progress" });
  let w = world({ runs: [workflowRun("CI"), workflowRun("Seguridad privada"), running] });
  assert.equal((await exec(w)).result.kind, "in-progress");
  const waiting = workflowRun("Deploy", { conclusion: null, status: "waiting" });
  w = world({ runs: [workflowRun("CI"), workflowRun("Seguridad privada"), waiting] });
  assert.equal((await exec(w)).result.kind, "waiting");
});

test("sin ejecucion de Deploy: lo dice, culpa a la certificacion que no esta verde y da el ultimo Deploy de la rama", async () => {
  const w = world({
    branchRuns: [workflowRun("Deploy", { created_at: ago(500), head_sha: OLD })],
    runs: [workflowRun("CI", { conclusion: "failure" })],
  });
  const { result } = await exec(w);
  assert.equal(result.kind, "no-deploy-run");
  const text = created(w).body.body;
  assert.ok(text.includes("No hay Deploy para la cabeza: `CI` está en `completed / failure`"), text);
  assert.ok(text.includes("`Seguridad privada`: `sin ejecución para este commit`"));
  assert.ok(text.includes("Último `Deploy` de la rama"));
});

test("Deploy en verde y promovido pero el servicio sigue en otro commit", async () => {
  const deploy = workflowRun("Deploy");
  const w = world({
    jobs: { [deploy.id]: [job("Gate", "success"), job("Promote", "success")] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  assert.equal((await exec(w)).result.kind, "green-not-serving");
});

test("el commit servido no existe en el repositorio (compare 404)", async () => {
  const w = world({ compare: 404 });
  const { result } = await exec(w);
  assert.equal(result.converged, false);
  assert.equal(result.kind, "served-unknown");
  assert.ok(created(w).body.body.includes("no existe en el repositorio"));
});

// --- Salud ilegible --------------------------------------------------------

for (const [name, health, expected] of [
  ["red caida", { type: "network" }, "error de red (ECONNREFUSED)"],
  ["HTTP 503", { status: 503, type: "status" }, "HTTP 503"],
  ["no es JSON", { text: "<html>502</html>", type: "text" }, "la respuesta no es JSON"],
  ["campo ausente", { body: { version: "x" }, type: "json" }, "el campo commit no existe"],
  ["no es un SHA", { body: { commit: "abc1234" }, type: "json" }, "no contiene un SHA completo"],
]) {
  test(`salud ilegible (${name}): no converge y lo dice, tras 3 intentos`, async () => {
    const w = world({ health, headDate: ago(300) });
    const { logs, result } = await exec(w);
    assert.equal(result.converged, false);
    assert.equal(result.kind, "health-unreadable");
    assert.equal(w.healthCalls, 3);
    assert.ok(!w.requests.some((r) => r.url.includes("/compare/")));
    const text = created(w).body.body;
    assert.ok(text.includes("No se pudo leer el commit servido"), text);
    assert.ok(text.includes(expected), text);
    // La URL va en su propio bloque de código y debe ser exactamente origen + ruta, sin query.
    const servedLine = text.split("\n").find((line) => line.startsWith("- Commit servido:")) ?? "";
    const shownUrls = [...servedLine.matchAll(/`([^`]*)`/g)].map((m) => m[1]).filter((s) => s.startsWith("https:"));
    assert.deepEqual(shownUrls, ["https://health.example.test/health"], "muestra la URL sin query");
    assertNoLeak(w, logs);
  });
}

test("salud ilegible con la cabeza reciente: dentro del margen no avisa", async () => {
  const w = world({ health: { type: "network" }, headDate: ago(5) });
  assert.equal((await exec(w)).result.action, "within-grace");
});

test("salud con el SHA en una ruta anidada y con prefijo", async () => {
  const w = world({ health: { body: { build: { info: [{ sha: `sha-${HEAD}` }] } }, type: "json" } });
  const { result } = await exec(w, { SHA_FIELD: "build.info.0.sha" });
  assert.equal(result.converged, true);
});

// --- Crear, actualizar, cerrar --------------------------------------------

test("crea una vez; la siguiente pasada con la misma causa solo edita; si la causa cambia, comenta", async () => {
  const deploy = workflowRun("Deploy", { event: "workflow_run" });
  const w = world({
    jobs: { [deploy.id]: [job("Gate", "success"), job("Promote", "skipped")] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  assert.equal((await exec(w)).result.action, "created");
  assert.equal(w.writes.filter((x) => x.path.endsWith("/issues")).length, 1);

  w.writes.length = 0;
  const same = await exec(w);
  assert.equal(same.result.action, "updated");
  assert.equal(same.result.issueNumber, 77);
  assert.deepEqual(w.writes.map((x) => `${x.method} ${x.path}`), [`PATCH /repos/${REPO}/issues/77`], "misma causa: solo edita el cuerpo");
  assert.ok(!w.writes.some((x) => x.path.endsWith("/issues") && x.method === "POST"), "no debe crear un segundo issue");

  w.writes.length = 0;
  deploy.conclusion = "failure";
  w.jobs[deploy.id] = [job("Deploy", "failure", { steps: [{ conclusion: "failure", name: "Cloud Build" }] })];
  const changed = await exec(w);
  assert.equal(changed.result.action, "updated");
  assert.deepEqual(w.writes.map((x) => `${x.method} ${x.path}`), [`PATCH /repos/${REPO}/issues/77`, `POST /repos/${REPO}/issues/77/comments`]);
  assert.ok(w.writes[1].body.body.startsWith("Actualización: El Deploy terminó en"));
});

test("un pull request con la etiqueta no cuenta como el issue del vigilante", async () => {
  const w = world({ issues: [{ body: "", number: 5, pull_request: {}, state: "open" }] });
  assert.equal((await exec(w)).result.action, "created");
});

test("cierra el issue abierto al converger, con comentario", async () => {
  const w = world({
    health: { body: { commit: HEAD }, type: "json" },
    issues: [{ body: "x", number: 12, state: "open" }],
  });
  const { logs, result } = await exec(w);
  assert.equal(result.action, "closed");
  assert.deepEqual(
    w.writes.map((x) => `${x.method} ${x.path}`),
    [`POST /repos/${REPO}/issues/12/comments`, `PATCH /repos/${REPO}/issues/12`],
  );
  assert.deepEqual(w.writes[1].body, { state: "closed", state_reason: "completed" });
  assert.ok(w.writes[0].body.body.startsWith("Convergido:"));
  assertNoLeak(w, logs);
});

test("con un issue abierto y de nuevo dentro del margen no lo toca", async () => {
  const w = world({
    compare: { commits: [commit(MID, 5)], files: [{ filename: "src/app.ts" }], status: "ahead", total_commits: 1 },
    issues: [{ body: "viejo", number: 12, state: "open" }],
  });
  assert.equal((await exec(w)).result.action, "within-grace");
  assert.equal(w.writes.length, 0);
});

test("si la etiqueta no se puede crear, aborta en vez de abrir un issue que no se volveria a encontrar", async () => {
  const w = world({ labelStatus: 403 });
  await assert.rejects(() => exec(w), /HTTP 403/);
  assert.ok(!w.writes.some((x) => x.method === "POST" && x.path.endsWith("/issues")), "no debe crear el issue sin etiqueta");
});

test("una etiqueta que ya existe (422) no es un error", async () => {
  const w = world({ labelStatus: 422 });
  assert.equal((await exec(w)).result.action, "created");
});

test("lee la rama por defecto del repo, no supone main", async () => {
  const w = world({ branch: "v1", health: { body: { commit: HEAD }, type: "json" } });
  assert.equal((await exec(w)).result.converged, true);
  assert.ok(w.requests.some((r) => r.url.endsWith("/branches/v1")));
});

// --- Saneado ---------------------------------------------------------------

test("sanea un nombre de job malicioso: sin ANSI, bidi, backticks, :: ni token", async () => {
  const evil =
    `build ${TOKEN}\u001b[31m \`rm -rf /\` ::error::pwned\u202e @everyone [clic](https://evil.example) ` +
    `\n## Falso encabezado \u0000\u200b\u2028${"x".repeat(500)}`;
  const evilStep = "paso ::set-output name=a::b \u001b]0;titulo\u0007 `touch /tmp/x` <img src=x onerror=alert(1)>";
  const deploy = workflowRun("Deploy", { conclusion: "failure" });
  const w = world({
    jobs: { [deploy.id]: [job(evil, "failure", { steps: [{ conclusion: "failure", name: evilStep }] })] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  const { logs } = await exec(w);
  const text = created(w).body.body;
  const everything = `${text}\n${logs.join("\n")}`;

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

// --- Dry-run y configuracion ----------------------------------------------

test("dry-run: lee pero no escribe, y muestra el issue que abriria", async () => {
  const deploy = workflowRun("Deploy");
  const w = world({
    jobs: { [deploy.id]: [job("Gate", "success"), job("Promote", "skipped")] },
    runs: [workflowRun("CI"), workflowRun("Seguridad privada"), deploy],
  });
  const { logs, result } = await exec(w, { DRY_RUN: "true", GITHUB_TOKEN: "" });
  assert.equal(result.action, "created");
  assert.equal(w.writes.length, 0, "dry-run no puede escribir en GitHub");
  assert.ok(logs.some((l) => l.includes("[dry-run] POST")));
  assert.ok(logs.some((l) => l.includes("Deploy en verde sin promover")));
  assert.ok(w.requests.every((r) => r.auth === null), "sin token no se manda autorizacion");
});

test("dry-run no cierra issues al converger", async () => {
  const w = world({ health: { body: { commit: HEAD }, type: "json" }, issues: [{ body: "x", number: 12, state: "open" }] });
  const { result } = await exec(w, { DRY_RUN: "1" });
  assert.equal(result.action, "closed");
  assert.equal(w.writes.length, 0);
});

test("configuracion invalida falla antes de llamar a nadie", async () => {
  const w = world();
  for (const extra of [
    { HEALTH_URL: "ftp://x" },
    { HEALTH_URL: "no-es-url" },
    { SHA_FIELD: "a..b" },
    { SHA_FIELD: "__proto__;x" },
    { GRACE_MINUTES: "-3" },
    { GRACE_MINUTES: "abc" },
    { LABEL: "a,b" },
    { GITHUB_REPOSITORY: "sin-barra" },
    { GITHUB_TOKEN: "" },
    { DEPLOY_WORKFLOW: "" },
  ]) {
    await assert.rejects(() => exec(w, extra), /deploy-convergence/, JSON.stringify(extra));
  }
  assert.equal(w.requests.length, 0);
});

test("un fallo de la API de GitHub aborta con un mensaje sin token", async () => {
  const w = world({ repoStatus: 500 });
  await assert.rejects(
    () => exec(w),
    (error) => /HTTP 500/.test(error.message) && !error.message.includes(TOKEN),
  );
  assert.equal(w.requests.filter((r) => r.url.endsWith(`/repos/${REPO}`)).length, 3, "reintenta las lecturas");
});

// --- Utilidades ------------------------------------------------------------

test("globs: ** cruza directorios, * no, y un patron sin barra solo casa en la raiz", () => {
  const match = (glob, path) => globToRegExp(glob).test(path);
  assert.ok(match("docs/**", "docs/a.md"));
  assert.ok(match("docs/**", "docs/a/b/c.md"));
  assert.ok(!match("docs/**", "src/docs/a.md"));
  assert.ok(match("**/*.md", "README.md"));
  assert.ok(match("**/*.md", "a/b/c.md"));
  assert.ok(!match("**/*.md", "a/b/c.mdx"));
  assert.ok(match("docs/*.md", "docs/a.md"));
  assert.ok(!match("docs/*.md", "docs/sub/a.md"));
  assert.ok(match("docs/", "docs/a/b.txt"));
  assert.ok(match("LICENSE", "LICENSE"));
  assert.ok(!match("package.json", "backend/package.json"), "no debe ignorar el package.json de un subdirectorio");
  assert.ok(match("a?.txt", "ab.txt"));
  assert.ok(!match("a.txt", "axtxt"), "el punto es literal");
  assert.ok(compileIgnore(["docs/**", "**/*.md"])("x/y.md"));
  assert.ok(!compileIgnore([])("x/y.md"));
});

test("splitList, readPath y extractSha", () => {
  assert.deepEqual(splitList("docs/**\n**/*.md, LICENSE\n\n# comentario\n"), ["docs/**", "**/*.md", "LICENSE"]);
  assert.deepEqual(splitList(undefined), []);
  assert.equal(readPath({ a: { b: [{ c: 7 }] } }, "a.b.0.c"), 7);
  assert.equal(readPath({ a: 1 }, "a.b"), undefined);
  assert.equal(readPath({}, "constructor"), undefined);
  assert.equal(readPath({}, "__proto__"), undefined);
  assert.equal(extractSha(HEAD.toUpperCase()), HEAD);
  assert.equal(extractSha(` ${HEAD}\n`), HEAD);
  assert.equal(extractSha(`v1.2.3+${HEAD}`), HEAD);
  assert.equal(extractSha(`${HEAD}${HEAD}`), null);
  assert.equal(extractSha("abc1234"), null);
  assert.equal(extractSha(`${HEAD} ${OLD}`), null, "dos SHA distintos son ambiguos");
  assert.equal(extractSha(12345), null);
});

// --- Prueba de mutacion ----------------------------------------------------
//
// Se rompe una guarda en una copia del script y se exige que la prueba que la
// protege caiga. Si el texto a mutar ya no existe, la prueba falla: se
// actualiza aqui y no se deja una guarda sin vigilar.
const mutations = [
  {
    name: "sin margen de gracia (siempre avisa)",
    from: "if (minutesBehind !== null && minutesBehind < config.graceMinutes) {",
    to: "if (false) {",
    caught: "dentro del margen no abre issue",
  },
  {
    name: "ya no detecta el verde falso",
    from: "(deploySkipped && !deployRan)",
    to: "false",
    caught: "verde falso: Deploy en success con los jobs de promocion omitidos",
  },
  {
    name: "ya no quita los backticks",
    from: '.replace(/`/g, "")',
    to: '.replace(/`/g, "`")',
    caught: "sanea un nombre de job malicioso: sin ANSI, bidi, backticks, :: ni token",
  },
  {
    name: "behind deja de contar como convergido",
    from: 'data.status === "identical" || data.status === "behind"',
    to: 'data.status === "identical"',
    caught: "converge: la cabeza ya esta contenida en lo servido (compare behind)",
  },
  {
    name: "ignora un renombrado desde una ruta relevante",
    from: "file.previous_filename === undefined || isIgnored(file.previous_filename)",
    to: "true",
    caught: "un renombrado desde una ruta relevante hacia una ignorada no converge",
  },
  {
    name: "el token viaja a la URL de salud",
    from: 'headers: { accept: "application/json", "user-agent": "gundo-deploy-convergence" },',
    to: 'headers: { accept: "application/json", authorization: "Bearer filtrado" },',
    caught: "salud ilegible (red caida): no converge y lo dice, tras 3 intentos",
  },
  {
    name: "no cierra el issue al converger",
    from: '{ state: "closed", state_reason: "completed" }',
    to: '{ state: "open" }',
    caught: "cierra el issue abierto al converger, con comentario",
  },
  {
    name: "crea el issue sin asegurar la etiqueta",
    from: "if (!config.dryRun) await ensureLabel({ config, gh, repo });",
    to: "",
    caught: "verde falso: Deploy en success con los jobs de promocion omitidos",
  },
  {
    name: "dry-run escribe en GitHub",
    from: "if (dryRun) {",
    to: "if (false) {",
    caught: "dry-run: lee pero no escribe, y muestra el issue que abriria",
  },
];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

for (const mutation of mutations) {
  test(`mutacion: ${mutation.name}`, { skip: MUTANT ? "ya dentro de una mutacion" : false }, () => {
    const source = readFileSync(SCRIPT, "utf8");
    assert.equal(source.split(mutation.from).length - 1, 1, `el texto a mutar debe aparecer una sola vez: ${mutation.from}`);
    const dir = mkdtempSync(join(tmpdir(), "convergence-mutant-"));
    try {
      const mutant = join(dir, "deploy-convergence.mjs");
      writeFileSync(mutant, source.replace(mutation.from, () => mutation.to));
      // Dentro de `node --test` el entorno lleva NODE_TEST_CONTEXT y un `node
      // --test` anidado deja de filtrar y sale con 0 aunque falle: se quita.
      const { NODE_TEST_CONTEXT: _context, ...cleanEnv } = process.env;
      const child = spawnSync(
        process.execPath,
        ["--test", "--test-reporter=spec", `--test-name-pattern=^${escapeRegExp(mutation.caught)}$`, fileURLToPath(import.meta.url)],
        { encoding: "utf8", env: { ...cleanEnv, DEPLOY_CONVERGENCE_MODULE: mutant } },
      );
      assert.notEqual(child.status, 0, `la mutacion sobrevivio: ${mutation.name}\n${child.stdout}`);
      assert.match(child.stdout, new RegExp(`✖ ${escapeRegExp(mutation.caught)}`), "debe caer la prueba prevista, no otra");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
}
