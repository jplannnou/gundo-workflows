import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// `gcloud run deploy` keeps the service's current session affinity when no flag
// is passed. Without an explicit way to emit `--no-session-affinity`, affinity
// enabled once survives every later deploy (gundo-estadio-ui, 30-nov → 5-dic-2026:
// turned off by hand, re-enabled by the next deploy, assets served `private`).

const workflow = readFileSync(
  new URL('../.github/workflows/reusable-deploy-cloudrun.yml', import.meta.url),
  'utf8',
);

function step(name) {
  const marker = `      - name: ${name}`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `missing step: ${name}`);
  const end = workflow.indexOf('\n      - name:', start + marker.length);
  return workflow.slice(start, end === -1 ? undefined : end);
}

test('no-session-affinity is an opt-in boolean that defaults to false', () => {
  assert.match(
    workflow,
    /\n      no-session-affinity:\n        description: \|[\s\S]*?\n        type: boolean\n        default: false\n/,
  );
});

test('the flags file emits --no-session-affinity only when asked, and never with --session-affinity', () => {
  const flags = step('Build deploy flags');
  assert.match(
    flags,
    /if \[ "\$\{\{ inputs\.session-affinity \}\}" = "true" \]; then\n\s+echo "--session-affinity"\n\s+elif \[ "\$\{\{ inputs\.no-session-affinity \}\}" = "true" \]; then\n\s+echo "--no-session-affinity"\n\s+fi/,
  );
});

test('asking for both fails before any cloud authentication', () => {
  const validation = step('Validate session affinity');
  assert.match(validation, /if: inputs\.session-affinity == true && inputs\.no-session-affinity == true/);
  assert.match(validation, /exit 1/);
  assert.ok(workflow.indexOf('Validate session affinity') < workflow.indexOf('Authenticate to Google Cloud'));
});
