import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { autofixEntries, escapeWorkflowData, evaluateTrivyReport, formatAnnotations, publishExtras } from "./gate-trivy-report.mjs";

const activeNodeForge = {
  ghsa_id: "GHSA-86w9-cpqp-85rv", cve_id: "CVE-2026-85393", withdrawn_at: null,
  vulnerabilities: [{ package: { ecosystem: "npm", name: "node-forge" } }],
};
function vulnerability({ id, packageName, severity = "HIGH", references = [] }) {
  return { VulnerabilityID: id, PkgName: packageName, Severity: severity, References: references };
}
function report(results) { return { SchemaVersion: 2, Results: results }; }
function npm(vulnerabilities, extras = {}) { return { Target: "package-lock.json", Class: "lang-pkgs", Type: "npm", Vulnerabilities: vulnerabilities, ...extras }; }
function fixtureFetch(records, requested) {
  return async (url) => {
    requested.push(url);
    const record = url.includes("CVE-2026-93687") ? records.braces : records.nodeForge;
    return { ok: true, json: async () => url.includes("?") ? [record] : record };
  };
}
async function readFixture(name) {
  return JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}
const withdrawnBraces = await readFixture("github-advisory-braces-withdrawn.json");

test("withdrawn npm advisory is suppressed while active node-forge remains blocking", async () => {
  const requested = [];
  const result = await evaluateTrivyReport(await readFixture("trivy-withdrawn-and-active.json"), { severity: "HIGH,CRITICAL", fetchImpl: fixtureFetch({ braces: withdrawnBraces, nodeForge: activeNodeForge }, requested) });
  assert.equal(result.blocking, 1);
  assert.deepEqual(result.suppressed, ["GHSA-vfj7-8cjw-p6xm"]);
  assert.deepEqual(result.retained, ["CVE-2026-85393"]);
  assert.equal(requested.length, 2);
});

test("withdrawn-only report passes and lower severity stays outside the configured floor", async () => {
  const requested = [];
  const result = await evaluateTrivyReport(await readFixture("trivy-withdrawn-only.json"), { severity: "HIGH,CRITICAL", fetchImpl: fixtureFetch({ braces: withdrawnBraces }, requested) });
  assert.equal(result.blocking, 0);
  assert.deepEqual(result.suppressed, ["GHSA-vfj7-8cjw-p6xm"]);
  assert.equal(requested.length, 1);
});

test("secrets and misconfigurations remain blocking without advisory lookups", async () => {
  const requested = [];
  const result = await evaluateTrivyReport(await readFixture("trivy-secret-misconfiguration.json"), { severity: "HIGH,CRITICAL", fetchImpl: fixtureFetch({}, requested) });
  assert.equal(result.blocking, 2);
  assert.deepEqual(requested, []);
});

test("sanitized Trivy 0.74 secret and config result shapes remain blocking", async () => {
  const secret = await evaluateTrivyReport(await readFixture("trivy-v074-secret-sanitized.json"), { severity: "HIGH,CRITICAL" });
  const config = await evaluateTrivyReport(await readFixture("trivy-v074-config-sanitized.json"), { severity: "HIGH,CRITICAL" });
  assert.equal(secret.blocking, 1);
  assert.equal(config.blocking, 1);
});

test("filtered Trivy 0.74 secret target may omit Secrets after severity filtering", async () => {
  const clean = await evaluateTrivyReport(await readFixture("trivy-v074-filtered-secret-clean-sanitized.json"), { severity: "HIGH,CRITICAL" });
  const explicitEmpty = await evaluateTrivyReport(report([{ Target: "deploy.sh", Class: "secret", Secrets: [] }]), { severity: "HIGH,CRITICAL" });
  assert.equal(clean.blocking, 0);
  assert.equal(explicitEmpty.blocking, 0);
});

test("sanitized Trivy 0.74 clean config omits findings without becoming schema failure", async () => {
  const clean = await evaluateTrivyReport(await readFixture("trivy-v074-config-clean-sanitized.json"), { severity: "HIGH,CRITICAL" });
  assert.equal(clean.blocking, 0);
});

test("malicious identifiers and references fail closed without an external request", async () => {
  const requested = [];
  await assert.rejects(evaluateTrivyReport(await readFixture("trivy-malicious-reference.json"), { severity: "HIGH,CRITICAL", fetchImpl: fixtureFetch({}, requested) }));
  assert.deepEqual(requested, []);
});

test("API errors and malformed metadata retain the finding", async () => {
  const finding = report([npm([vulnerability({ id: "CVE-2026-93687", packageName: "braces" })])]);
  const unavailable = await evaluateTrivyReport(finding, { severity: "HIGH,CRITICAL", fetchImpl: async () => ({ ok: false }) });
  const malformed = await evaluateTrivyReport(finding, { severity: "HIGH,CRITICAL", fetchImpl: async () => ({ ok: true, json: async () => [{}] }) });
  assert.equal(unavailable.blocking, 1);
  assert.equal(malformed.blocking, 1);
});

test("withdrawal timestamp must be canonical past RFC3339 UTC", async () => {
  const finding = await readFixture("trivy-withdrawn-only.json");
  for (const withdrawn_at of ["0", "2026-02-30T12:53:02Z", "2999-01-01T00:00:00Z"]) {
    const result = await evaluateTrivyReport(finding, {
      severity: "HIGH,CRITICAL",
      fetchImpl: fixtureFetch({ braces: { ...withdrawnBraces, withdrawn_at } }, []),
    });
    assert.equal(result.blocking, 1, withdrawn_at);
  }
});

test("unknown or malformed Trivy findings fail closed", async () => {
  for (const invalid of [
    { SchemaVersion: 2, Results: [{}] },
    report([npm([null])]),
    report([{ Target: "deploy.sh", Class: "secret", Secrets: [{ RuleID: "fixture", Severity: "UNKNOWN" }] }]),
    report([{ Target: "Dockerfile", Class: "config", Type: "dockerfile", Misconfigurations: [{ Severity: "HIGH" }] }]),
    { SchemaVersion: 999, Results: [] },
    { SchemaVersion: "evil", Results: [] },
    { Results: [] },
  ]) {
    await assert.rejects(evaluateTrivyReport(invalid, { severity: "HIGH,CRITICAL", fetchImpl: async () => { throw new Error("must-not-fetch"); } }));
  }
});

test("Trivy PASS misconfiguration is schema failure; reported FAIL remains blocking", async () => {
  const base = { Target: "Dockerfile", Class: "config", Type: "dockerfile", Misconfigurations: [{ ID: "DS-0002", Severity: "HIGH", Status: "PASS" }] };
  const failed = await evaluateTrivyReport(report([{ ...base, Misconfigurations: [{ ID: "DS-0002", Severity: "HIGH", Status: "FAIL" }] }]), { severity: "HIGH,CRITICAL" });
  await assert.rejects(evaluateTrivyReport(report([base]), { severity: "HIGH,CRITICAL" }));
  assert.equal(failed.blocking, 1);
});

test("class-specific primary fields reject missing identifiers and incoherent arrays", async () => {
  const invalid = [
    report([{ Target: "deploy.sh", Class: "secret", Secrets: [{ Severity: "LOW" }] }]),
    report([{ Target: "Dockerfile", Class: "config", Type: "dockerfile", Misconfigurations: [{ Severity: "LOW", Status: "FAIL" }] }]),
    report([{ Target: "package-lock.json", Class: "evil", Type: "npm", Vulnerabilities: [] }]),
    report([{ Target: "deploy.sh", Class: "secret", Secrets: [], Vulnerabilities: [] }]),
    report([{ Target: "Dockerfile", Class: "config", Type: "dockerfile", Secrets: [] }]),
    report([{ Target: "package-lock.json", Class: "lang-pkgs", Type: "npm", Secrets: [] }]),
    report([{ Target: "", Class: "lang-pkgs", Type: "npm", Vulnerabilities: [] }]),
  ];
  for (const input of invalid) await assert.rejects(evaluateTrivyReport(input, { severity: "HIGH,CRITICAL" }));
});

test("only lang-pkgs npm advisories may query withdrawal metadata", async () => {
  const requested = [];
  const osNpm = report([{
    Target: "os-packages", Class: "os-pkgs", Type: "npm",
    Vulnerabilities: [vulnerability({ id: "CVE-2026-93687", packageName: "braces" })],
  }]);
  const result = await evaluateTrivyReport(osNpm, { severity: "HIGH,CRITICAL", fetchImpl: fixtureFetch({ braces: withdrawnBraces }, requested) });
  assert.equal(result.blocking, 1);
  assert.deepEqual(requested, []);
});

test("MisconfSummary must agree with all reported failing misconfigurations", async () => {
  const corrupt = report([{
    Target: "Dockerfile", Class: "config", Type: "dockerfile",
    MisconfSummary: { Successes: 0, Failures: 1 },
  }]);
  await assert.rejects(evaluateTrivyReport(corrupt, { severity: "HIGH,CRITICAL" }));
});

test("a GHSA finding must match the returned GHSA even when a different reference is present", async () => {
  const requested = [];
  const result = await evaluateTrivyReport(report([npm([vulnerability({
    id: "GHSA-86w9-cpqp-85rv", packageName: "braces", references: ["https://github.com/advisories/GHSA-vfj7-8cjw-p6xm"],
  })])]), { severity: "HIGH,CRITICAL", fetchImpl: fixtureFetch({ braces: withdrawnBraces }, requested) });
  assert.equal(result.blocking, 1);
  assert.deepEqual(result.retained, ["GHSA-86w9-cpqp-85rv"]);
  assert.match(requested[0], /GHSA-86w9-cpqp-85rv$/);
});

test("workflow runs Trivy JSON gate and retains scanner transport failures", async () => {
  const workflow = await readFile(new URL("../.github/workflows/reusable-private-security.yml", import.meta.url), "utf8");
  assert.match(workflow, /--format json/);
  assert.match(workflow, /--exit-code 0/);
  assert.match(workflow, /node \.gundo-workflows\/scripts\/gate-trivy-report\.mjs/);
  assert.match(workflow, /--skip-dirs \.gundo-workflows/);
  assert.match(workflow, /--exclude \.gundo-workflows/);
  assert.doesNotMatch(workflow, /Scan current files for secrets/);
});

test("the CLI accepts an actual empty Trivy JSON report without a network request", () => {
  const reportPath = new URL("./fixtures/trivy-empty.json", import.meta.url);
  const run = spawnSync(process.execPath, ["scripts/gate-trivy-report.mjs", "--report", fileURLToPath(reportPath), "--severity", "HIGH,CRITICAL"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /0 blocking/);
});

// --- Annotations and --json-out -------------------------------------------
// The fixtures use a non-npm lockfile type (pnpm), so no advisory lookup runs
// and the CLI tests below never touch the network.
const GATE = fileURLToPath(new URL("./gate-trivy-report.mjs", import.meta.url));
const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const FLOOR = { severity: "HIGH,CRITICAL" };
const CVE_TITLE = "::error title=CVE bloqueante::";
function runGate(args, options = {}) {
  return spawnSync(process.execPath, [GATE, ...args], { encoding: "utf8", ...options });
}
function pnpmFindings(count, offset = 0) {
  return report([{
    Target: "pnpm-lock.yaml", Class: "lang-pkgs", Type: "pnpm",
    Vulnerabilities: Array.from({ length: count }, (_, index) => ({
      VulnerabilityID: `CVE-2026-${100000 + offset + index}`, PkgName: `pkg-${offset + index}`,
      InstalledVersion: "1.0.0", FixedVersion: "1.0.1", Severity: "HIGH",
    })),
  }]);
}
async function withTempDir(body) {
  const dir = await mkdtemp(join(tmpdir(), "gate-trivy-"));
  try { return await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("annotation names the CVE, package, installed version, fix and lockfile", async () => {
  const result = await evaluateTrivyReport(await readFixture("trivy-cross-spawn-blocking.json"), FLOOR);
  assert.deepEqual(formatAnnotations(result), [
    `${CVE_TITLE}CVE-2026-137197 en cross-spawn 7.1.0 → corrige 7.1.1 (pnpm-lock.yaml)`,
    `${CVE_TITLE}CVE-2026-90001 en sin-parche 1.0.0 → sin versión corregida (pnpm-lock.yaml)`,
  ]);
});

test("annotating never changes what blocks: counts and retained IDs stay as before", async () => {
  const result = await evaluateTrivyReport(await readFixture("trivy-cross-spawn-blocking.json"), FLOOR);
  assert.equal(result.blocking, 3);
  assert.deepEqual(result.retained, ["CVE-2026-137197", "CVE-2026-90001", "CVE-2026-137197"]);
  const mixed = await evaluateTrivyReport(await readFixture("trivy-secret-misconfiguration.json"), FLOOR);
  assert.equal(mixed.blocking, 2);
  assert.deepEqual(mixed.retained, []);
  assert.deepEqual(mixed.retainedDetails, []);
});

test("empty or missing FixedVersion says there is no fixed version; missing InstalledVersion is explicit", async () => {
  const input = report([{
    Target: "pnpm-lock.yaml", Class: "lang-pkgs", Type: "pnpm",
    Vulnerabilities: [
      { VulnerabilityID: "CVE-2026-90020", PkgName: "vacia", InstalledVersion: "1.0.0", FixedVersion: "", Severity: "HIGH" },
      { VulnerabilityID: "CVE-2026-90021", PkgName: "ausente", InstalledVersion: "1.0.0", Severity: "HIGH" },
      { VulnerabilityID: "CVE-2026-90022", PkgName: "sin-instalada", FixedVersion: "3.0.0", Severity: "HIGH" },
      { VulnerabilityID: "CVE-2026-90023", PkgName: "varias", InstalledVersion: "1.0.0", FixedVersion: "1.0.1, 2.0.0-rc.1", Severity: "HIGH" },
    ],
  }]);
  const result = await evaluateTrivyReport(input, FLOOR);
  assert.deepEqual(formatAnnotations(result), [
    `${CVE_TITLE}CVE-2026-90020 en vacia 1.0.0 → sin versión corregida (pnpm-lock.yaml)`,
    `${CVE_TITLE}CVE-2026-90021 en ausente 1.0.0 → sin versión corregida (pnpm-lock.yaml)`,
    `${CVE_TITLE}CVE-2026-90022 en sin-instalada versión desconocida → corrige 3.0.0 (pnpm-lock.yaml)`,
    `${CVE_TITLE}CVE-2026-90023 en varias 1.0.0 → corrige 1.0.1, 2.0.0-rc.1 (pnpm-lock.yaml)`,
  ]);
});

test("annotations deduplicate by id, package and installed version; the JSON keeps every lockfile", async () => {
  const result = await evaluateTrivyReport(await readFixture("trivy-cross-spawn-blocking.json"), FLOOR);
  const crossSpawn = formatAnnotations(result).filter((line) => line.includes("cross-spawn"));
  assert.equal(crossSpawn.length, 1);
  assert.deepEqual(autofixEntries(result).map((entry) => [entry.pkg, entry.target]), [
    ["cross-spawn", "pnpm-lock.yaml"],
    ["sin-parche", "pnpm-lock.yaml"],
    ["cross-spawn", "apps/web/pnpm-lock.yaml"],
  ]);
});

test("at most 10 error annotations, then one summary notice with the remainder", async () => {
  const exactly = formatAnnotations(await evaluateTrivyReport(pnpmFindings(10), FLOOR));
  assert.equal(exactly.length, 10);
  assert.ok(exactly.every((line) => line.startsWith(CVE_TITLE)));

  const over = formatAnnotations(await evaluateTrivyReport(pnpmFindings(12), FLOOR));
  assert.equal(over.length, 11);
  assert.ok(over.slice(0, 10).every((line) => line.startsWith(CVE_TITLE)));
  assert.equal(over[10], "::notice title=CVE bloqueante::y 2 CVE bloqueante(s) más sin anotar (límite de 10 anotaciones por paso)");
});

test("the count-only secrets annotation shares the 10-annotation budget", async () => {
  const secrets = await readFixture("trivy-secret-misconfiguration.json");
  const lines = formatAnnotations(await evaluateTrivyReport(report([...secrets.Results, ...pnpmFindings(12).Results]), FLOOR));
  assert.equal(lines.filter((line) => line.startsWith("::error ")).length, 10);
  assert.match(lines[0], /^::error title=Secretos y misconfiguraciones bloqueantes::1 secreto\(s\) y 1 misconfiguración\(es\)/);
  assert.equal(lines.at(-1), "::notice title=CVE bloqueante::y 3 CVE bloqueante(s) más sin anotar (límite de 10 anotaciones por paso)");
});

test("secrets and misconfigurations produce one annotation with counts and no matched content", async () => {
  const input = report([
    { Target: "deploy.sh", Class: "secret", Secrets: [{ RuleID: "regla-secreta-xyz", Severity: "CRITICAL", Title: "titulo-xyz", Match: "AKIAFAKEFAKEFAKEFAKE", Code: { Lines: [{ Content: "clave=AKIAFAKEFAKEFAKEFAKE" }] } }] },
    { Target: "Dockerfile", Class: "config", Type: "dockerfile", Misconfigurations: [
      { ID: "DS-9999", Severity: "HIGH", Status: "FAIL", Message: "mensaje-xyz" },
      { ID: "DS-9998", Severity: "CRITICAL", Status: "FAIL", Message: "mensaje-xyz" },
    ] },
  ]);
  const result = await evaluateTrivyReport(input, FLOOR);
  const lines = formatAnnotations(result);
  assert.deepEqual(lines, ["::error title=Secretos y misconfiguraciones bloqueantes::1 secreto(s) y 2 misconfiguración(es) con severidad bloqueante; el contenido no se muestra"]);
  for (const leaked of ["AKIA", "regla-secreta", "titulo-xyz", "DS-999", "mensaje-xyz", "deploy.sh", "Dockerfile"]) {
    assert.ok(!lines.join("\n").includes(leaked), leaked);
  }
  assert.equal(result.blocking, 3);
});

test("a clean report produces no annotations", async () => {
  const result = await evaluateTrivyReport(await readFixture("trivy-empty.json"), FLOOR);
  assert.deepEqual(formatAnnotations(result), []);
  assert.deepEqual(autofixEntries(result), []);
});

test("malicious package, version and target values cannot inject workflow commands", async () => {
  const result = await evaluateTrivyReport(await readFixture("trivy-malicious-package-name.json"), FLOOR);
  const lines = formatAnnotations(result);
  assert.equal(lines.length, 3);
  assert.equal(
    lines[0],
    `${CVE_TITLE}CVE-2026-90010 en evil?0Aset-output?name?pwned1 1.0.0?0Aadd-maskx → corrige 2.0.0?0Astop-commandsx (evil/pnpm-lock.yaml?debugobjetivo)`,
  );
  for (const line of lines) {
    assert.match(line, /^::error title=CVE bloqueante::CVE-2026-\d+ en [^\r\n]+$/);
    const message = line.slice(CVE_TITLE.length);
    assert.ok(!message.includes("::"), message);
    assert.ok(!message.includes("%"), message);
  }
  const long = lines[2].match(/ en (\S+) 1\.0\.0 /);
  assert.equal(long[1].length, 120);
  assert.ok(long[1].endsWith("…"));
  assert.equal(result.blocking, 3);
});

test("workflow-command escaping encodes percent, CR and LF", () => {
  assert.equal(escapeWorkflowData("100%\r\nfin"), "100%25%0D%0Afin");
  assert.equal(escapeWorkflowData("a%0Ab"), "a%250Ab");
});

test("the CLI prints the unchanged gate line first, then annotations; exit code is 1 when blocking", () => {
  const run = runGate(["--report", fixturePath("trivy-cross-spawn-blocking.json"), "--severity", "HIGH,CRITICAL"]);
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.stdout.trimEnd().split("\n"), [
    "Trivy gate: 3 blocking; 0 withdrawn advisory finding(s) suppressed; retained IDs: CVE-2026-137197,CVE-2026-90001.",
    `${CVE_TITLE}CVE-2026-137197 en cross-spawn 7.1.0 → corrige 7.1.1 (pnpm-lock.yaml)`,
    `${CVE_TITLE}CVE-2026-90001 en sin-parche 1.0.0 → sin versión corregida (pnpm-lock.yaml)`,
  ]);
});

test("the CLI only ever emits its own gate line and error/notice annotations for hostile input", () => {
  const run = runGate(["--report", fixturePath("trivy-malicious-package-name.json"), "--severity", "HIGH,CRITICAL"]);
  assert.equal(run.status, 1, run.stderr);
  const lines = run.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Trivy gate: 3 blocking;/);
  for (const line of lines.slice(1)) assert.ok(line.startsWith(CVE_TITLE), line);
});

test("--json-out writes the retained vulnerability findings and changes neither stdout nor exit code", async () => {
  await withTempDir(async (dir) => {
    const reportArgs = ["--report", fixturePath("trivy-cross-spawn-blocking.json"), "--severity", "HIGH,CRITICAL"];
    const plain = runGate(reportArgs, { cwd: dir });
    assert.deepEqual(await readdir(dir), []);

    const jsonPath = join(dir, "findings.json");
    const withJson = runGate([...reportArgs, "--json-out", jsonPath], { cwd: dir });
    assert.equal(withJson.status, plain.status);
    assert.equal(withJson.status, 1);
    assert.equal(withJson.stdout, plain.stdout);
    assert.deepEqual(JSON.parse(await readFile(jsonPath, "utf8")), [
      { id: "CVE-2026-137197", pkg: "cross-spawn", installed: "7.1.0", fixed: "7.1.1", target: "pnpm-lock.yaml" },
      { id: "CVE-2026-90001", pkg: "sin-parche", installed: "1.0.0", fixed: "", target: "pnpm-lock.yaml" },
      { id: "CVE-2026-137197", pkg: "cross-spawn", installed: "7.1.0", fixed: "7.1.1", target: "apps/web/pnpm-lock.yaml" },
    ]);
  });
});

test("--json-out writes an empty list for a clean report and keeps exit code 0; secrets are never listed", async () => {
  await withTempDir(async (dir) => {
    const cleanPath = join(dir, "clean.json");
    const clean = runGate(["--json-out", cleanPath, "--report", fixturePath("trivy-empty.json"), "--severity", "HIGH,CRITICAL"]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(await readFile(cleanPath, "utf8")), []);

    const secretsPath = join(dir, "secrets.json");
    const secrets = runGate(["--report", fixturePath("trivy-secret-misconfiguration.json"), "--severity", "HIGH,CRITICAL", "--json-out", secretsPath]);
    assert.equal(secrets.status, 1, secrets.stderr);
    assert.deepEqual(JSON.parse(await readFile(secretsPath, "utf8")), []);
    assert.match(secrets.stdout, /^Trivy gate: 2 blocking;/);
  });
});

test("--json-out values are restricted to a safe charset", async () => {
  await withTempDir(async (dir) => {
    const jsonPath = join(dir, "findings.json");
    const run = runGate(["--report", fixturePath("trivy-malicious-package-name.json"), "--severity", "HIGH,CRITICAL", "--json-out", jsonPath]);
    assert.equal(run.status, 1, run.stderr);
    const entries = JSON.parse(await readFile(jsonPath, "utf8"));
    assert.equal(entries.length, 3);
    for (const entry of entries) {
      assert.deepEqual(Object.keys(entry), ["id", "pkg", "installed", "fixed", "target"]);
      for (const value of Object.values(entry)) {
        assert.match(value, /^[A-Za-z0-9._+~@/:, ?…-]*$/);
        assert.ok(!value.includes("::"), value);
      }
    }
  });
});

test("the CLI rejects unknown, repeated or valueless flags and missing required ones", () => {
  const reportPath = fixturePath("trivy-empty.json");
  for (const args of [
    ["--report", reportPath, "--severity", "HIGH,CRITICAL", "--json-out"],
    ["--report", reportPath, "--severity", "HIGH,CRITICAL", "--json-out", ""],
    ["--report", reportPath, "--severity", "HIGH,CRITICAL", "--extra", "x"],
    ["--report", reportPath, "--report", reportPath, "--severity", "HIGH,CRITICAL"],
    ["--report", reportPath],
    ["--severity", "HIGH,CRITICAL"],
    ["--report", reportPath, "--severity", "LOW"],
  ]) {
    const run = runGate(args);
    assert.equal(run.status, 1, args.join(" "));
    assert.match(run.stderr, /::error::Trivy report gate failed closed/);
    assert.equal(run.stdout, "");
  }
});

test("--json-out que no se puede escribir no cambia el veredicto: limpio sigue en 0", () => {
  const unwritable = join(tmpdir(), "no-existe-gate-trivy", "sub", "findings.json");
  const run = runGate(["--report", fixturePath("trivy-empty.json"), "--severity", "HIGH,CRITICAL", "--json-out", unwritable]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /::warning title=Trivy gate \(best-effort\)::Escribir --json-out falló/);
});

test("--json-out que no se puede escribir no cambia el veredicto: bloqueante sigue en 1", () => {
  const unwritable = join(tmpdir(), "no-existe-gate-trivy", "sub", "findings.json");
  const run = runGate(["--report", fixturePath("trivy-cross-spawn-blocking.json"), "--severity", "HIGH,CRITICAL", "--json-out", unwritable]);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /Trivy gate: \d+ blocking/);
  assert.match(run.stdout, /::warning title=Trivy gate \(best-effort\)::Escribir --json-out falló/);
});

test("publishExtras nunca lanza: anotación y escritura que fallan quedan en avisos", async () => {
  const result = await evaluateTrivyReport(await readFixture("trivy-cross-spawn-blocking.json"), FLOOR);
  const logged = [];
  await assert.doesNotReject(publishExtras(result, {
    jsonOut: "x.json",
    log: (line) => logged.push(line),
    format: () => { throw new Error("dato inesperado\n::set-output name=x::y"); },
    write: async () => { throw new Error("EACCES"); },
  }));
  assert.equal(logged.length, 2);
  assert.ok(logged.every((line) => line.startsWith("::warning title=Trivy gate (best-effort)::")));
  assert.ok(logged.every((line) => !line.slice("::warning title=Trivy gate (best-effort)::".length).includes("::")));
  assert.ok(logged.every((line) => !line.includes("\n")));
});
