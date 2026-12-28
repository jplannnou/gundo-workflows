// El escaneo de secretos no puede dar verde sin haber mirado todo el historial.
//
// Los repos son de verdad y el clon parcial tambien: se clona con
// `--filter=blob:none` y se corta el acceso al remoto, que es como queda la
// carpeta de un runner cuando otro workflow usa `sparse-checkout`. Gitleaks se
// sustituye por un doble que repite lo que hace el real en ese caso (avisa, cuenta
// lo que alcanzo a leer y sale con 0). Si el Gitleaks real esta en el PATH, se
// prueba tambien con el.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countScannableCommits, scanHistory } from './scan-git-history.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(join(root, '.github/workflows/reusable-private-security.yml'), 'utf8').replace(/\r\n/g, '\n');
const work = mkdtempSync(join(tmpdir(), 'scan-history-'));
after(() => rmSync(work, { recursive: true, force: true }));

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: join(work, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};
writeFileSync(
  gitEnv.GIT_CONFIG_GLOBAL,
  '[user]\n\tname = Prueba\n\temail = prueba@gundo.test\n[init]\n\tdefaultBranch = main\n[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n[core]\n\tautocrlf = false\n',
);
Object.assign(process.env, gitEnv);

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

const origin = join(work, 'origin');
mkdirSync(origin);
git(origin, 'init', '--quiet');
for (const n of [1, 2, 3, 4]) {
  writeFileSync(join(origin, 'a.txt'), `version ${n}\ncommit 0000000000000000000000000000000000000000\n@@ no es un trozo\n`);
  git(origin, 'add', '-A');
  git(origin, 'commit', '--quiet', '-m', `cambio ${n}`);
}
// Commits que Gitleaks no cuenta: renombrar sin cambios, solo binario y solo borrar.
git(origin, 'mv', 'a.txt', 'b.txt');
git(origin, 'commit', '--quiet', '-m', 'renombra');
writeFileSync(join(origin, 'c.bin'), Buffer.from([0, 1, 2, 0, 255]));
git(origin, 'add', '-A');
git(origin, 'commit', '--quiet', '-m', 'binario');
git(origin, 'rm', '--quiet', 'c.bin');
git(origin, 'commit', '--quiet', '-m', 'borra');
const TEXT_COMMITS = 4;

let clones = 0;
function clone(...options) {
  const target = join(work, `clone-${++clones}`);
  git(work, 'clone', '--quiet', ...options, pathToFileURL(origin).href, target);
  return target;
}

function partialCloneWithoutRemote() {
  const target = clone('--filter=blob:none', '--no-checkout');
  git(target, 'remote', 'set-url', 'origin', pathToFileURL(join(work, 'no-existe')).href);
  return target;
}

function fakeGitleaks({ scanned, code = 0, extra = '' }) {
  const file = join(work, `gitleaks-${++clones}.mjs`);
  const lines = [extra, scanned === undefined ? '' : `\x1b[90m9:00AM\x1b[0m \x1b[32mINF\x1b[0m \x1b[1m${scanned} commits scanned.\x1b[0m`];
  writeFileSync(file, `console.error(${JSON.stringify(lines.filter(Boolean).join('\n'))});\nprocess.exitCode = ${code};\n`);
  return [process.execPath, file];
}

const scan = (cwd, gitleaks, logOpts = ['--all']) => scanHistory({ cwd, gitleaks, logOpts, print: () => {} });

test('cuenta solo los commits con texto que mirar', async () => {
  assert.deepEqual(await countScannableCommits(['--all'], clone()), { commits: TEXT_COMMITS, gitError: null });
});

test('verde cuando se ha mirado todo', async () => {
  const result = await scan(clone(), fakeGitleaks({ scanned: TEXT_COMMITS }));
  assert.deepEqual(result, { ok: true, problems: [], scanned: TEXT_COMMITS, expected: TEXT_COMMITS });
});

test('un rango sin commits es verde', async () => {
  assert.equal((await scan(clone(), fakeGitleaks({ scanned: 0 }), ['HEAD..HEAD'])).ok, true);
});

test('un clon parcial sin remoto es rojo aunque Gitleaks salga con 0', async () => {
  const result = await scan(partialCloneWithoutRemote(), fakeGitleaks({ scanned: 0 }));
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /git no puede leer todo el historial/);
});

test('menos commits de los que hay es rojo', async () => {
  const result = await scan(clone(), fakeGitleaks({ scanned: TEXT_COMMITS - 1 }));
  assert.deepEqual(result.problems, [`Gitleaks miro ${TEXT_COMMITS - 1} commits y el rango tiene ${TEXT_COMMITS}`]);
});

test('un error de git dentro de Gitleaks es rojo', async () => {
  const extra = 'ERR failed to scan Git repository error="stderr is not empty"';
  const result = await scan(clone(), fakeGitleaks({ scanned: TEXT_COMMITS, extra }));
  assert.match(result.problems.join('\n'), /error de git/);
});

test('si Gitleaks no dice cuantos commits miro, es rojo', async () => {
  assert.deepEqual((await scan(clone(), fakeGitleaks({}))).problems, ['Gitleaks no dijo cuantos commits miro']);
});

test('un secreto encontrado sigue siendo rojo', async () => {
  assert.equal((await scan(clone(), fakeGitleaks({ scanned: TEXT_COMMITS, code: 1 }))).ok, false);
});

test('un rango que no existe es rojo', async () => {
  const missing = `${'1'.repeat(40)}..HEAD`;
  assert.equal((await scan(clone(), fakeGitleaks({ scanned: 0 }), [missing])).ok, false);
});

const realGitleaks = spawnSync('gitleaks', ['version'], { encoding: 'utf8' }).status === 0;
test('con el Gitleaks real', { skip: realGitleaks ? false : 'gitleaks no esta en el PATH' }, async () => {
  const complete = await scan(clone(), ['gitleaks']);
  assert.deepEqual(complete, { ok: true, problems: [], scanned: TEXT_COMMITS, expected: TEXT_COMMITS });
  assert.equal((await scan(partialCloneWithoutRemote(), ['gitleaks'])).ok, false);
});

// --- El workflow -----------------------------------------------------------

function runBlock(stepName) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `falta el paso "${stepName}"`);
  const stepIndent = lines[start].indexOf('-');
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === 'run: |');
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    if (lines[i].trim() !== '' && lines[i].search(/\S/) <= stepIndent) break;
    body.push(lines[i]);
  }
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return `${body.map((l) => l.slice(indent)).join('\n')}\n`;
}

const DISCARD = 'Discard a partial clone left by another workflow';
function discard(workspace) {
  const result = spawnSync('bash', ['-c', runBlock(DISCARD)], {
    encoding: 'utf8',
    env: { ...gitEnv, GITHUB_WORKSPACE: workspace.replaceAll('\\', '/') },
  });
  assert.equal(result.status, 0, result.stderr);
}

test('el workflow descarta un clon parcial antes de descargar', () => {
  const partial = partialCloneWithoutRemote();
  writeFileSync(join(partial, 'otro.txt'), 'se queda');
  discard(partial);
  assert.equal(existsSync(join(partial, '.git')), false);
  assert.equal(existsSync(join(partial, 'otro.txt')), true, 'solo se borra .git; del resto se ocupa checkout');
  assert.ok(workflow.indexOf(DISCARD) < workflow.indexOf('- name: Check out full history'));
});

test('tambien si solo quedan los paquetes parciales, sin la configuracion', () => {
  const partial = partialCloneWithoutRemote();
  for (const key of ['remote.origin.promisor', 'remote.origin.partialclonefilter']) git(partial, 'config', '--unset', key);
  discard(partial);
  assert.equal(existsSync(join(partial, '.git')), false);
});

test('conserva un clon completo y no falla si no hay ninguno', () => {
  const complete = clone();
  discard(complete);
  assert.equal(existsSync(join(complete, '.git')), true);
  const empty = join(work, 'vacio');
  mkdirSync(empty);
  discard(empty);
});

test('el paso del historial usa la comprobacion', () => {
  const step = runBlock('Scan Git history for secrets');
  assert.match(step, /node \.gundo-workflows\/scripts\/scan-git-history\.mjs --log-opts="\$log_opts"/);
  assert.doesNotMatch(step, /gitleaks git/);
});
