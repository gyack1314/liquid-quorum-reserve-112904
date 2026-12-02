import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScenario, normalizeScenario } from './src/ingest.mjs';
import { replayScenario, createSession } from './src/runner.mjs';
import { EdgeEngine } from './src/engine.mjs';
import { ACTION_STATUS } from './src/domain.mjs';

const scenarioPath = fileURLToPath(new URL('./inputs/tank.json', import.meta.url));

test('内置 tank.json 全量回放：12 项保守供液核对全部通过', async () => {
  const scenario = await loadScenario(scenarioPath);
  const { report } = replayScenario(scenario, { path: scenarioPath });
  assert.equal(report.checksPassed, true, report.checks.filter((c) => !c.ok).map((c) => c.detail).join('\n'));
  assert.ok(report.checks.some((c) => c.id === 'chain-copy-collapsed' && c.ok));

  const one = report.snapshot.benches.one;
  const two = report.snapshot.benches.two;
  assert.deepEqual(
    { demand: one.demand, guaranteed: one.guaranteedFromBackup, flowed: one.actuallyFlowed.total, remaining: one.remainingNeed },
    { demand: 5, guaranteed: 4, flowed: 4, remaining: 1 },
  );
  assert.deepEqual(
    { demand: two.demand, guaranteed: two.guaranteedFromBackup, flowed: two.actuallyFlowed.total, remaining: two.remainingNeed },
    { demand: 3, guaranteed: 0, flowed: 0, remaining: 3 },
  );

  const r1 = report.snapshot.actions.find((a) => a.id === 'r1');
  assert.equal(r1.channel, 'backup');
  assert.equal(r1.authorized, 4);
  assert.equal(r1.flowConfirmed, 4);
  assert.equal(r1.valveOpens, 1);
  assert.equal(r1.status, 'released');
  assert.deepEqual(r1.receipts.map((r) => r.receiptId), ['flow-1', 'flow-2']); // 重复 flow-1 被去重

  const topup = report.snapshot.actions.find((a) => a.id === 'main-one-1');
  assert.ok(topup, '恢复主箱后应产生台架 one 的差额主箱动作');
  assert.equal(topup.channel, 'main');
  assert.equal(topup.authorized, 1); // 只补 5-4，不重发已用的 4
  assert.equal(topup.status, ACTION_STATUS.COMMANDED); // 脚本到此为止：命令已发，尚无阀/流反馈

  assert.equal(report.snapshot.backupPlan.earliestRevokeAt, 5);
  assert.equal(report.snapshot.backupPlan.revoked, true);
});

test('测点记录顺序反转后回放结论不变（冲突不按接收次序挑条）', async () => {
  const raw = JSON.parse(await readFile(scenarioPath, 'utf8'));
  raw.measurements = [...raw.measurements].reverse();
  const scenario = normalizeScenario(raw, '<reversed-measurements>');
  const { report } = replayScenario(scenario);
  assert.equal(report.checksPassed, true, report.checks.filter((c) => !c.ok).map((c) => c.id).join(','));
  const d1 = report.decisions.find((d) => d.bench === 'one');
  assert.equal(d1.evidence.reason, 'independent-conflict');
  assert.deepEqual(d1.evidence.conflict.above, ['E']);
  assert.deepEqual(d1.evidence.conflict.below, ['F0']);
  assert.equal(report.snapshot.benches.two.guaranteedFromBackup, 0);
});

test('t=3 在途 r1 无终值时：第二台拿不到备用额度，且提前释放被拒绝', () => {
  const demands = new Map([['one', 5], ['two', 3]]);
  const points = [
    { obsId: 'report:E', reportId: 'E', pointId: 'E', chain: null, gateway: null, kind: 'electronic', range: [7, 8], value: null, at: 0, validFrom: 0, validTo: 5, origin: 'point-report', rawStatus: null },
    { obsId: 'report:F0', reportId: 'F0', pointId: 'F0', chain: null, gateway: null, kind: 'float', range: [4, 5], value: null, at: 1, validFrom: 1, validTo: 3, origin: 'point-report', rawStatus: null },
  ];
  const engine = new EdgeEngine({ threshold: 6, demands, reserveCapacity: 4, points });
  const d1 = engine.arriveRequest('one', 2);
  assert.equal(d1.recommendedBackup, 4);
  engine.authorizeBackup({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  engine.handleAct('r1', { at: 2 });

  const d2 = engine.arriveRequest('two', 3);
  assert.equal(d2.reserveAvailable, 0);
  assert.equal(d2.recommendedBackup, 0);
  assert.equal(d2.uncovered, 3);

  const rev = engine.evaluateRevocability(3);
  assert.equal(rev.revocable, false);
  assert.ok(rev.blockers.some((b) => b.includes('r1')));
  assert.throws(() => engine.releaseBackup('r1', 3), /BACKUP_NOT_TERMINAL|尚无终值/);

  // 流量只到 2，仍无终值，释放依旧被拒
  engine.handleFlow('r1', 2, 'flow-1', { at: 3 });
  assert.throws(() => engine.releaseBackup('r1', 4), /尚无终值/);
});

test('流量回执身份幂等：同一 receiptId 重复只计一次，不同 ID 同量算两份', () => {
  const engine = new EdgeEngine({ threshold: 6, demands: { one: 5 }, reserveCapacity: 4 });
  engine.authorizeBackup({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  const a = engine.handleFlow('r1', 2, 'flow-1', { at: 3 });
  assert.equal(a.counted, true);
  const b = engine.handleFlow('r1', 2, 'flow-1', { at: 3 });
  assert.equal(b.counted, false);
  assert.equal(b.duplicate, true);
  const c = engine.handleFlow('r1', 2, 'flow-2', { at: 5 });
  assert.equal(c.counted, true);
  assert.equal(c.settled, true);
  assert.equal(engine.actions.get('r1').flowConfirmed, 4);
  assert.equal(engine.ledger.get('r1').confirmed, 4);
});

test('恢复核对幂等：重复 recheck 不产生第二笔主箱补差、不重发已用量', async () => {
  const scenario = await loadScenario(scenarioPath);
  const { engine, pump } = createSession(scenario);
  // createSession 已按 controls.nextIncrement 给泵装入 flow-2 排队反馈。
  engine.arriveRequest('one', 2);
  engine.authorizeBackup({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  pump.confirmActuation('r1', { at: 2 });
  engine.arriveRequest('two', 3);
  pump.reportFlow('r1', 2, 'flow-1', { at: 3 });
  pump.reportFlow('r1', 2, 'flow-1', { at: 3 }); // 同一回执身份重传
  engine.handleRead('F1', 6, 5);
  engine.handleRead('E1', 6, 5);
  engine.pullPumpPending('r1', 5); // 交付 controls.nextIncrement = flow-2

  assert.equal(engine.actions.get('r1').flowConfirmed, 4);
  assert.equal(engine.actions.get('r1').status, ACTION_STATUS.SETTLED);

  const r1a = engine.recheck('one', 5);
  assert.equal(r1a.topup.amount, 1);
  assert.equal(r1a.topup.alreadyDelivered, 4);
  const mainActionsAfterFirst = [...engine.actions.values()].filter((a) => a.channel === 'main');
  assert.equal(mainActionsAfterFirst.length, 1);

  const r1b = engine.recheck('one', 5);
  assert.equal(r1b.topup.skipped, 'pending-main-action-exists');
  const mainActionsAfterSecond = [...engine.actions.values()].filter((a) => a.channel === 'main');
  assert.equal(mainActionsAfterSecond.length, 1); // 没有第二次开阀/派发

  // 核对通过后释放成功，撤销时刻锁定 t=5
  engine.releaseBackup('r1', 5);
  const plan = engine.snapshot(5).backupPlan;
  assert.equal(plan.revoked, true);
  assert.equal(plan.earliestRevokeAt, 5);
});

test('自治决策：冲突证据下只派备用部分；双独立达标时走主箱', () => {
  // 冲突 -> 备用
  const conflictEngine = new EdgeEngine({
    threshold: 6, demands: { one: 5 }, reserveCapacity: 4,
    points: [
      { obsId: 'p1', reportId: 'E', pointId: 'E', chain: null, gateway: null, kind: 'electronic', range: [7, 8], value: null, at: 0, validFrom: 0, validTo: 10, origin: 't' },
      { obsId: 'p2', reportId: 'F0', pointId: 'F0', chain: null, gateway: null, kind: 'float', range: [4, 5], value: null, at: 0, validFrom: 0, validTo: 10, origin: 't' },
    ],
  });
  const d1 = conflictEngine.decideAndDispatch('one', 2);
  assert.equal(d1.mainReady, false);
  assert.equal(d1.dispatched.channel, 'backup');
  assert.equal(d1.dispatched.amount, 4);
  assert.equal(conflictEngine.actions.get('bak-one-1').authorized, 4);

  // 双独立新鲜读数达标 -> 主箱全额短时供给，不动用备用
  const readyEngine = new EdgeEngine({
    threshold: 6, demands: { two: 3 }, reserveCapacity: 4,
    points: [
      { obsId: 'p3', reportId: 'E1', pointId: 'E1', chain: null, gateway: null, kind: 'electronic', range: [7, 9], value: null, at: 0, validFrom: 0, validTo: 10, origin: 't' },
      { obsId: 'p4', reportId: 'F1', pointId: 'F1', chain: null, gateway: null, kind: 'float', range: [7, 8], value: null, at: 0, validFrom: 0, validTo: 10, origin: 't' },
    ],
  });
  readyEngine.handleRead('E1', 6, 5);
  readyEngine.handleRead('F1', 6, 5);
  const d2 = readyEngine.decideAndDispatch('two', 5);
  assert.equal(d2.mainReady, true);
  assert.equal(d2.dispatched.channel, 'main');
  assert.equal(d2.dispatched.amount, 3);
  assert.equal(readyEngine.ledger.available(), 4); // 备用额度未被占用
});

test('未知水量（区间跨阈值）时不向主箱派发，只给备用支持的部分', () => {
  const engine = new EdgeEngine({
    threshold: 6, demands: { one: 10 }, reserveCapacity: 3,
    points: [
      { obsId: 'p5', reportId: 'Fz', pointId: 'Fz', chain: null, gateway: null, kind: 'float', range: [3, 9], value: null, at: 0, validFrom: 0, validTo: 10, origin: 't' },
    ],
  });
  const d = engine.arriveRequest('one', 1);
  assert.equal(d.evidence.verdict, 'review');
  assert.equal(d.mainReady, false);
  assert.equal(d.recommendedBackup, 3);
  assert.equal(d.uncovered, 7);
});
