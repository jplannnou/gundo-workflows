import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const GITHUB_API_ORIGIN = "https://api.github.com";
// GitHub shows at most 10 error annotations per step; stay inside that limit.
const MAX_ANNOTATIONS = 10;
const MAX_ANNOTATION_FIELD = 120;
const MAX_JSON_FIELD = 512;
// Anything outside these sets is replaced by "?" before it reaches a workflow
// command or the autofix JSON. Package names, versions and lockfile paths come
// from the scanned (attacker-controllable) tree, so they are data, never syntax.
const NAME_CHARSET = /[^A-Za-z0-9._+~@/:-]/g;
const TARGET_CHARSET = /[^A-Za-z0-9._+~@/: -]/g;
const VERSION_CHARSET = /[^A-Za-z0-9._+~:, -]/g;
const GHSA = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;
const CVE = /^CVE-\d{4}-\d{4,}$/;
const ADVISORY_REFERENCE = new RegExp(
  "^https://github\\.com/advisories/(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$",
);
const BLOCKING_SEVERITIES = new Set(["HIGH", "CRITICAL"]);
const RECOGNIZED_SEVERITIES = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const RESULT_CLASSES = new Set(["os-pkgs", "lang-pkgs", "config", "secret"]);
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeId(value) {
  return typeof value === "string" && (GHSA.test(value) || CVE.test(value));
}

function severityFloor(value) {
  if (typeof value !== "string") throw new Error("invalid-severity-floor");
  const values = value.split(",").map((item) => item.trim().toUpperCase());
  if (!values.length || values.some((item) => !BLOCKING_SEVERITIES.has(item))) {
    throw new Error("invalid-severity-floor");
  }
  return new Set(values);
}

function candidateFromFinding(finding) {
  if (!isRecord(finding)) return null;
  if (typeof finding.VulnerabilityID === "string" && CVE.test(finding.VulnerabilityID)) {
    return { kind: "cve", value: finding.VulnerabilityID };
  }
  if (typeof finding.VulnerabilityID === "string" && GHSA.test(finding.VulnerabilityID)) {
    return { kind: "ghsa", value: finding.VulnerabilityID };
  }
  if (!Array.isArray(finding.References)) return null;
  for (const reference of finding.References) {
    if (typeof reference !== "string") continue;
    const match = ADVISORY_REFERENCE.exec(reference);
    if (match) return { kind: "ghsa", value: match[1] };
  }
  return null;
}

function advisoryMatches({ advisory, candidate, packageName }) {
  if (!isRecord(advisory) || typeof packageName !== "string" || !packageName) return false;
  if (!validWithdrawalTimestamp(advisory.withdrawn_at)) return false;
  if (!GHSA.test(advisory.ghsa_id ?? "") || !CVE.test(advisory.cve_id ?? "")) return false;
  if (candidate.kind === "cve" && advisory.cve_id !== candidate.value) return false;
  if (candidate.kind === "ghsa" && advisory.ghsa_id !== candidate.value) return false;
  if (!Array.isArray(advisory.vulnerabilities)) return false;
  return advisory.vulnerabilities.some(
    (item) => isRecord(item) && item.package?.ecosystem === "npm" && item.package?.name === packageName,
  );
}

function validWithdrawalTimestamp(value) {
  if (typeof value !== "string" || !RFC3339_UTC.test(value)) return false;
  const epoch = Date.parse(value);
  if (Number.isNaN(epoch) || epoch > Date.now()) return false;
  const canonical = value.includes(".") ? value : value.replace("Z", ".000Z");
  return new Date(epoch).toISOString() === canonical;
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "gundo-trivy-gate" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response?.ok) throw new Error("github-advisory-unavailable");
  return response.json();
}

async function lookupAdvisory(candidate, fetchImpl) {
  if (candidate.kind === "ghsa") {
    return fetchJson(`${GITHUB_API_ORIGIN}/advisories/${candidate.value}`, fetchImpl);
  }
  const records = await fetchJson(
    `${GITHUB_API_ORIGIN}/advisories?cve_id=${encodeURIComponent(candidate.value)}`,
    fetchImpl,
  );
  if (!Array.isArray(records)) throw new Error("github-advisory-malformed");
  const matched = records.filter((record) => isRecord(record) && record.cve_id === candidate.value);
  if (matched.length !== 1) throw new Error("github-advisory-ambiguous");
  return matched[0];
}

function recognizedSeverity(entry) {
  if (!isRecord(entry) || typeof entry.Severity !== "string") throw new Error("unrecognized-trivy-finding");
  const severity = entry.Severity.toUpperCase();
  // UNKNOWN cannot establish that a result is safe at a HIGH/CRITICAL floor.
  if (!RECOGNIZED_SEVERITIES.has(severity)) throw new Error("unrecognized-trivy-severity");
  return severity;
}

function validateVulnerability(finding) {
  const severity = recognizedSeverity(finding);
  if (typeof finding.VulnerabilityID !== "string" || !safeId(finding.VulnerabilityID) ||
      typeof finding.PkgName !== "string" || !finding.PkgName) {
    throw new Error("unrecognized-trivy-vulnerability");
  }
  if (finding.References !== undefined && !Array.isArray(finding.References)) {
    throw new Error("unrecognized-trivy-vulnerability");
  }
  return severity;
}

function validateMisconfiguration(finding) {
  const severity = recognizedSeverity(finding);
  // Trivy's filesystem JSON only emits failing misconfigurations. A PASS or
  // unknown status here is not a clean result; it is an unexpected schema.
  if (finding.Status !== "FAIL") {
    throw new Error("unrecognized-trivy-misconfiguration");
  }
  if (typeof finding.ID !== "string" || !finding.ID) {
    throw new Error("unrecognized-trivy-misconfiguration");
  }
  return severity;
}

function validateSecret(finding) {
  const severity = recognizedSeverity(finding);
  if (typeof finding.RuleID !== "string" || !finding.RuleID) {
    throw new Error("unrecognized-trivy-secret");
  }
  return severity;
}

function validateMisconfigurationSummary(summary, findings) {
  if (!isRecord(summary) || !Number.isInteger(summary.Successes) || summary.Successes < 0 ||
      !Number.isInteger(summary.Failures) || summary.Failures < 0 ||
      summary.Failures !== findings.length) {
    throw new Error("unrecognized-trivy-misconfiguration-summary");
  }
}

/**
 * Evaluate a Trivy filesystem JSON report. The injected fetch is test-only;
 * the CLI below always supplies the platform fetch and the fixed API origin.
 */
export async function evaluateTrivyReport(report, { severity, fetchImpl = fetch } = {}) {
  const floor = severityFloor(severity);
  if (!isRecord(report) || report.SchemaVersion !== 2 || !Array.isArray(report.Results)) {
    throw new Error("unrecognized-trivy-report");
  }

  const retained = [];
  const retainedDetails = [];
  const suppressed = [];
  let secrets = 0;
  let misconfigurations = 0;

  for (const result of report.Results) {
    // `retained` keeps only the IDs (public contract); the details feed the
    // annotations and the autofix JSON and never influence what blocks.
    const retain = (finding) => {
      retained.push(finding.VulnerabilityID);
      retainedDetails.push({
        id: finding.VulnerabilityID,
        pkg: finding.PkgName,
        installed: typeof finding.InstalledVersion === "string" ? finding.InstalledVersion : "",
        fixed: typeof finding.FixedVersion === "string" ? finding.FixedVersion : "",
        target: result.Target,
      });
    };
    if (!isRecord(result)) throw new Error("unrecognized-trivy-result");
    if (typeof result.Target !== "string" || !result.Target || !RESULT_CLASSES.has(result.Class)) {
      throw new Error("unrecognized-trivy-result");
    }
    for (const key of ["Vulnerabilities", "Secrets", "Misconfigurations"]) {
      if (result[key] !== undefined && !Array.isArray(result[key])) throw new Error("unrecognized-trivy-result");
    }
    const hasVulnerabilities = result.Vulnerabilities !== undefined;
    const hasSecrets = result.Secrets !== undefined;
    const hasMisconfigurations = result.Misconfigurations !== undefined;
    if (result.Class === "secret") {
      // Severity filtering runs before JSON writing. A clean secret target can
      // therefore retain its Target/Class while omitting Secrets altogether.
      if (hasVulnerabilities || hasMisconfigurations) throw new Error("unrecognized-trivy-secret-result");
    } else if (result.Class === "config") {
      if (hasSecrets || hasVulnerabilities) throw new Error("unrecognized-trivy-config-result");
    } else if (hasSecrets || hasMisconfigurations) {
      throw new Error("unrecognized-trivy-package-result");
    }
    if (result.Class !== "secret" && (typeof result.Type !== "string" || !result.Type)) {
      throw new Error("unrecognized-trivy-result");
    }
    if (result.MisconfSummary !== undefined) {
      if (result.Class !== "config") throw new Error("unrecognized-trivy-misconfiguration-summary");
      validateMisconfigurationSummary(result.MisconfSummary, result.Misconfigurations ?? []);
    }
    for (const secret of result.Secrets ?? []) {
      if (floor.has(validateSecret(secret))) secrets += 1;
    }
    for (const misconfiguration of result.Misconfigurations ?? []) {
      const severity = validateMisconfiguration(misconfiguration);
      if (floor.has(severity)) misconfigurations += 1;
    }

    for (const finding of result.Vulnerabilities ?? []) {
      const severity = validateVulnerability(finding);
      if (!floor.has(severity)) continue;
      if (result.Class !== "lang-pkgs" || result.Type !== "npm") {
        retain(finding);
        continue;
      }
      const candidate = candidateFromFinding(finding);
      if (!candidate) {
        retain(finding);
        continue;
      }
      try {
        const advisory = await lookupAdvisory(candidate, fetchImpl);
        if (advisoryMatches({ advisory, candidate, packageName: finding.PkgName })) {
          suppressed.push(advisory.ghsa_id);
        } else {
          retain(finding);
        }
      } catch {
        retain(finding);
      }
    }
  }
  return { retained, retainedDetails, suppressed, secrets, misconfigurations, blocking: retained.length + secrets + misconfigurations };
}

function restrict(value, charset) {
  let text = typeof value === "string" ? value.replace(charset, "?").trim() : "";
  while (text.includes("::")) text = text.replaceAll("::", "");
  return text;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Escape a workflow-command message exactly as the Actions runner decodes it. */
export function escapeWorkflowData(text) {
  return String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function sanitizedDetail(detail, limit) {
  const field = (value, charset) => clip(restrict(value, charset), limit);
  return {
    id: safeId(detail.id) ? detail.id : "",
    pkg: field(detail.pkg, NAME_CHARSET),
    installed: field(detail.installed, VERSION_CHARSET),
    fixed: field(detail.fixed, VERSION_CHARSET),
    target: field(detail.target, TARGET_CHARSET),
  };
}

function uniqueBy(details, keyOf) {
  const seen = new Set();
  return details.filter((detail) => {
    const key = keyOf(detail).join("\u0000");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Retained vulnerability findings in the shape a future autofix step consumes. */
export function autofixEntries(result) {
  const entries = result.retainedDetails.map((detail) => sanitizedDetail(detail, MAX_JSON_FIELD));
  return uniqueBy(entries, (entry) => [entry.id, entry.pkg, entry.installed, entry.target]);
}

function vulnerabilityAnnotation({ id, pkg, installed, fixed, target }) {
  const fix = fixed ? `corrige ${fixed}` : "sin versión corregida";
  const where = target ? ` (${target})` : "";
  return `::error title=CVE bloqueante::${escapeWorkflowData(`${id} en ${pkg} ${installed || "versión desconocida"} → ${fix}${where}`)}`;
}

/**
 * GitHub annotations for the blocking findings. Pure presentation: it reads
 * the evaluation result and never changes what blocks or the exit code.
 * Secrets and misconfigurations get one count-only line, never their content.
 * `max` bounds the error annotations (GitHub shows 10 per step); the overflow
 * is reported once as a notice.
 */
export function formatAnnotations(result, { max = MAX_ANNOTATIONS } = {}) {
  const lines = [];
  let budget = max;
  if (result.secrets + result.misconfigurations > 0) {
    lines.push(
      `::error title=Secretos y misconfiguraciones bloqueantes::${Number(result.secrets)} secreto(s) y ` +
      `${Number(result.misconfigurations)} misconfiguración(es) con severidad bloqueante; el contenido no se muestra`,
    );
    budget -= 1;
  }
  budget = Math.max(0, budget);
  const unique = uniqueBy(
    result.retainedDetails
      .map((detail) => sanitizedDetail(detail, MAX_ANNOTATION_FIELD))
      .filter((detail) => detail.id),
    (detail) => [detail.id, detail.pkg, detail.installed],
  );
  for (const detail of unique.slice(0, budget)) lines.push(vulnerabilityAnnotation(detail));
  if (unique.length > budget) {
    lines.push(`::notice title=CVE bloqueante::y ${unique.length - budget} CVE bloqueante(s) más sin anotar (límite de ${max} anotaciones por paso)`);
  }
  return lines;
}

function usage() {
  return "Usage: node gate-trivy-report.mjs --report <trivy.json> --severity <HIGH,CRITICAL> [--json-out <findings.json>]";
}

function parseArgs(args) {
  const flags = new Map();
  if (args.length % 2 !== 0) throw new Error(usage());
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!["--report", "--severity", "--json-out"].includes(flag) || flags.has(flag) || !value) {
      throw new Error(usage());
    }
    flags.set(flag, value);
  }
  if (!flags.has("--report") || !flags.has("--severity")) throw new Error(usage());
  return { report: flags.get("--report"), severity: flags.get("--severity"), jsonOut: flags.get("--json-out") };
}

function bestEffortWarning(what, error) {
  const reason = clip(restrict(error?.message ?? String(error), TARGET_CHARSET), MAX_ANNOTATION_FIELD);
  return `::warning title=Trivy gate (best-effort)::${escapeWorkflowData(`${what} falló y se omite; el veredicto de la puerta no cambia: ${reason}`)}`;
}

/**
 * Annotations and the autofix JSON are presentation only. Every gate consumer
 * runs this script on `@v1`, so a failure here (an unwritable --json-out path,
 * unexpected data in a finding) must never change the verdict: it is caught,
 * reported as one warning and swallowed. This function never throws.
 */
export async function publishExtras(result, { jsonOut, write = writeFile, log = console.log, format = formatAnnotations } = {}) {
  try {
    for (const line of format(result)) log(line);
  } catch (error) {
    log(bestEffortWarning("Anotar las CVE bloqueantes", error));
  }
  if (!jsonOut) return;
  try {
    await write(jsonOut, `${JSON.stringify(autofixEntries(result), null, 2)}\n`, "utf8");
  } catch (error) {
    log(bestEffortWarning("Escribir --json-out", error));
  }
}

async function main(args) {
  const options = parseArgs(args);
  const report = JSON.parse(await readFile(options.report, "utf8"));
  const result = await evaluateTrivyReport(report, { severity: options.severity });
  // The verdict is fixed here, before any presentation work.
  if (result.blocking > 0) process.exitCode = 1;
  const ids = [...new Set(result.retained)].filter(safeId).join(",") || "none";
  console.log(`Trivy gate: ${result.blocking} blocking; ${result.suppressed.length} withdrawn advisory finding(s) suppressed; retained IDs: ${ids}.`);
  await publishExtras(result, { jsonOut: options.jsonOut });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::Trivy report gate failed closed: ${error.message}`);
    process.exitCode = 1;
  });
}
