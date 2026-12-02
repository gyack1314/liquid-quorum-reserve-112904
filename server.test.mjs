import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from './src/server.mjs';
import { loadScenario } from './src/ingest.mjs';
import { replayScenario } from './src/runner.mjs';

const scenarioPath = fileURLToPath(new URL('./inputs/tank.json', import.meta.url));

test('值班控制台 HTTP API 与页面可访问，POST /api/replay 可重放', async (t) => {
  const scenario = await loadScenario(scenarioPath);
  const { report } = replayScenario(scenario, { path: scenarioPath });
  const app = createDashboardServer({ scenarioPath, initialReport: report });
  t.after(() => app.close());
  const port = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);

  const page = await fetch(`${base}/`).then((r) => r.text());
  assert.match(page, /边缘供液值班台/);
  assert.match(page, /两个台架/);

  const state = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(state.at, 5);
  assert.equal(state.benches.one.guaranteedFromBackup, 4);
  assert.equal(state.benches.two.guaranteedFromBackup, 0);
  assert.equal(state.backupPlan.earliestRevokeAt, 5);

  const full = await fetch(`${base}/api/report`).then((r) => r.json());
  assert.equal(full.checksPassed, true);
  assert.equal(full.steps.length, 10);

  const replay = await fetch(`${base}/api/replay`, { method: 'POST' }).then((r) => r.json());
  assert.equal(replay.ok, true);
  assert.equal(replay.checksPassed, true);

  const notFound = await fetch(`${base}/nope`);
  assert.equal(notFound.status, 404);
});
