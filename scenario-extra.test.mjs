import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScenario } from './src/ingest.mjs';
import { replayScenario, matchesTankProfile } from './src/runner.mjs';

const extraPath = fileURLToPath(new URL('./scenarios/backup-contention.json', import.meta.url));
const tankPath = fileURLToPath(new URL('./inputs/tank.json', import.meta.url));

test('备用竞争示例：远端读数断档时只派备用额度，第二台保证为 0，恢复后只补差额', async () => {
  const scenario = await loadScenario(extraPath);
  assert.equal(matchesTankProfile(scenario), false);
  const { report } = replayScenario(scenario, { path: extraPath });
  assert.equal(report.checksPassed, true, report.checks.filter((c) => !c.ok).map((c) => `${c.id}:${c.detail}`).join('\n'));

  const a = report.snapshot.benches.a;
  const b = report.snapshot.benches.b;
  assert.equal(a.demand, 6);
  assert.equal(a.guaranteedFromBackup, 5);
  assert.equal(a.actuallyFlowed.backup, 5); // fa-1 去重后 3 + fa-2 2
  assert.equal(a.remainingNeed, 1); // 主箱补差命令已发但未确认，按实耗仍差 1

  assert.equal(b.demand, 4);
  assert.equal(b.guaranteedFromBackup, 0);
  assert.equal(b.actuallyFlowed.total, 0);
  assert.equal(b.remainingNeed, 4);

  const ra = report.snapshot.actions.find((x) => x.id === 'ra');
  assert.equal(ra.status, 'released');
  assert.equal(ra.flowConfirmed, 5);
  assert.equal(ra.valveOpens, 1);
  assert.deepEqual(ra.receipts.map((r) => r.receiptId), ['fa-1', 'fa-2']);

  const topup = report.snapshot.actions.find((x) => x.id === 'main-a-1');
  assert.ok(topup);
  assert.equal(topup.authorized, 1);

  assert.equal(report.snapshot.backupPlan.earliestRevokeAt, 6);
  assert.equal(report.snapshot.backupPlan.revoked, true);

  // 断档时刻 t=4 的决策是 unknown（没有任何有效读数）
  const askA = report.decisions.find((d) => d.bench === 'a' && d.at === 4);
  assert.equal(askA.evidence.verdict, 'unknown');
  assert.equal(askA.recommendedBackup, 5);
  const askB = report.decisions.find((d) => d.bench === 'b' && d.at === 5);
  assert.equal(askB.evidence.verdict, 'unknown'); // 新测点 E2/F2 要到 t=6 才生效
  assert.equal(askB.recommendedBackup, 0);
});

test('tank 档案识别稳定，且其专属 12 项验收全部在报告中通过', async () => {
  const tank = await loadScenario(tankPath);
  assert.equal(matchesTankProfile(tank), true);
  const { report } = replayScenario(tank);
  const ids = new Map(report.checks.map((c) => [c.id, c]));
  const canonical = [
    'reserve-match-r1',
    'ask-one-independent-conflict',
    'chain-copy-collapsed',
    'ask-one-backup-only',
    'ask-two-float-expired',
    'ask-two-reserve-starved',
    'flow-receipt-id-dedup',
    'valve-opened-once',
    'r1-settled-before-release',
    'recheck-topup-remainder-only',
    'revoke-at-phase-tick',
    'release-succeeded',
  ];
  assert.equal(canonical.length, 12);
  for (const id of canonical) {
    assert.ok(ids.has(id), `缺少核对项 ${id}`);
    assert.equal(ids.get(id).ok, true, `${id}: ${ids.get(id).detail}`);
  }
  // 通用不变量核对也在
  assert.ok([...ids.keys()].some((id) => id.startsWith('valve-once:')));
  assert.ok([...ids.keys()].some((id) => id.startsWith('receipt-accounting:')));
});
