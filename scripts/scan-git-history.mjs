#!/usr/bin/env node
// Escanea el historial con Gitleaks y exige que lo haya mirado ENTERO.
//
// Gitleaks 8.30.1 termina con codigo 0 aunque `git log` muera a medias: avisa por
// stderr, cuenta los commits que alcanzo a leer y da verde. Pasa con un clon
// parcial cuyo remoto no responde (medido el 28-dic-2026: escaneos semanales en
// verde con 0-4 commits). Un verde asi no dice nada sobre el historial.
//
// Este paso falla si:
//   1. Gitleaks encuentra algo;
//   2. git no puede leer algun contenido del rango;
//   3. Gitleaks informa de un error de git o no dice cuantos commits miro;
//   4. miro menos commits de los que git cuenta en el mismo rango.
//
// Uso: node scan-git-history.mjs --log-opts="<rango o --all>"
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const ANSI = /\x1b\[[0-9;]*m/g;
const GIT_ERROR = /could not fetch|promisor remote|stderr is not empty|\bfatal: |unable to read (tree|sha1|blob)|bad (object|revision)/i;

function run(command, args, { cwd, onLine }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('error', reject);
    const streams = ['stdout', 'stderr'].map((name) => {
      const lines = createInterface({ input: child[name].setEncoding('latin1'), crlfDelay: Infinity });
      lines.on('line', (line) => onLine(line, name));
      return new Promise((done) => lines.on('close', done));
    });
    child.on('close', async (code) => {
      await Promise.all(streams);
      resolve(code);
    });
  });
}

/**
 * Commits que Gitleaks deberia contar: los que tienen al menos un trozo de texto
 * anadido o cambiado. No cuenta los de solo borrados, solo binarios o renombrados
 * sin cambios. Recorre los contenidos, asi que tambien detecta los que falten.
 */
export async function countScannableCommits(logOpts, cwd) {
  let current = null;
  let counted = null;
  let commits = 0;
  let gitError = null;
  const code = await run(
    'git',
    ['log', '-p', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=tuxdb', '--format=commit %H', ...logOpts],
    {
      cwd,
      onLine(line, stream) {
        if (stream === 'stderr') {
          if (!gitError && GIT_ERROR.test(line)) gitError = line.trim();
          return;
        }
        // Las lineas de contenido llevan delante +, - o \, asi que no se confunden.
        if (/^commit [0-9a-f]{40,64}$/.test(line)) current = line;
        else if (line.startsWith('@@ ') && current !== counted) {
          commits += 1;
          counted = current;
        }
      },
    },
  );
  if (code !== 0 && !gitError) gitError = `git log termino con codigo ${code}`;
  return { commits, gitError };
}

export async function scanHistory({ logOpts, cwd = process.cwd(), gitleaks = ['gitleaks'], print = console.log }) {
  const problems = [];
  const expected = await countScannableCommits(logOpts, cwd);
  if (expected.gitError) problems.push(`git no puede leer todo el historial: ${expected.gitError}`);

  let scanned = null;
  let scannerError = null;
  const [command, ...prefix] = gitleaks;
  const code = await run(
    command,
    [...prefix, 'git', '--redact', '--no-banner', '--exit-code', '1', `--log-opts=${logOpts.join(' ')}`, '.'],
    {
      cwd,
      onLine(line) {
        print(line);
        const plain = line.replace(ANSI, '');
        const count = plain.match(/\b(\d+) commits scanned/);
        if (count) scanned = Number(count[1]);
        if (!scannerError && GIT_ERROR.test(plain)) scannerError = plain.trim();
      },
    },
  );

  if (code !== 0) problems.push(`Gitleaks encontro secretos o no pudo terminar (codigo ${code})`);
  if (scannerError) problems.push(`Gitleaks informo de un error de git: ${scannerError}`);
  if (scanned === null) problems.push('Gitleaks no dijo cuantos commits miro');
  else if (scanned < expected.commits)
    problems.push(`Gitleaks miro ${scanned} commits y el rango tiene ${expected.commits}`);

  return { ok: problems.length === 0, problems, scanned, expected: expected.commits };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = process.argv.slice(2).find((arg) => arg.startsWith('--log-opts='));
  const logOpts = option?.slice('--log-opts='.length).split(/\s+/).filter(Boolean) ?? [];
  if (logOpts.length === 0) {
    console.error('::error::Falta --log-opts="<rango o --all>"');
    process.exit(2);
  }
  const result = await scanHistory({ logOpts });
  for (const problem of result.problems) console.log(`::error::${problem}`);
  if (result.ok) console.log(`Historial completo: ${result.scanned} commits mirados de ${result.expected}.`);
  process.exitCode = result.ok ? 0 : 1;
}
