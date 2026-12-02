import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRange, classifyValue } from './src/domain.mjs';
import { ObservationStore, normalizePointReport } from './src/ingest.mjs';
import { assessEvidence, assessPoint } from './src/evidence.mjs';

const T = 6;

function report(rec, i = 0) {
  return normalizePointReport(rec, i, '<test>');
}

test('区间/点值对阈值的判定：相等算达到，跨阈值只能复核', () => {
  assert.equal(classifyRange([7, 8], T), 'above');
  assert.equal(classifyRange([6, 8], T), 'above'); // 低端恰好等于阈值：整段 >= 阈值
  assert.equal(classifyRange([4, 5], T), 'below');
  assert.equal(classifyRange([5, 6], T), 'review'); // 区间含低于阈值的可能
  assert.equal(classifyRange([0, 5], 6), 'below');
  assert.equal(classifyValue(6, T), 'above');
  assert.equal(classifyValue(5, T), 'below');
  assert.equal(classifyValue(6.0, 6), 'above');
});

test('半开有效时段 [from,to)：边界时刻归属正确', () => {
  const e = report({ id: 'F0', source: 'float', range: [4, 5], valid: [1, 3] });
  const store = new ObservationStore([e]);
  assert.equal(store.activeAt(1).length, 1);
  assert.equal(store.activeAt(2).length, 1);
  assert.equal(store.activeAt(3).length, 0); // t=3 已过期
  assert.equal(store.activeAt(0).length, 0); // t=0 尚未生效
});

test('两台网关转抄同一电子探头（chain 相同）折叠为一份独立读数', () => {
  const E = report({ id: 'E', source: 'electronic', range: [7, 8], valid: [0, 5] });
  const copy = report({ id: 'copy', chain: 'E', gateway: 'gw-a', range: [7, 8], valid: [1, 5] });
  const store = new ObservationStore([E, copy]);
  const ev2 = assessEvidence(store, 2, T, { quorum: 2 });
  assert.equal(ev2.independentPointCount, 1); // 物理测点只有 E
  assert.deepEqual(ev2.abovePoints, ['E']);
  const card = ev2.points[0];
  assert.equal(card.pointId, 'E');
  assert.equal(card.relayCount, 2);
  assert.equal(card.duplicateCopies.length, 1);
  assert.equal(card.duplicateCopies[0].reportId, 'copy');
  // 类型从根测点继承
  assert.equal(card.kind, 'electronic');
});

test('两个真正独立的读数冲突时判 conflict/review，且与报文顺序无关', () => {
  const E = report({ id: 'E', source: 'electronic', range: [7, 8], valid: [0, 5] });
  const F0 = report({ id: 'F0', source: 'float', range: [4, 5], valid: [1, 3] });

  for (const ordered of [[E, F0], [F0, E]]) {
    const store = new ObservationStore(ordered);
    const ev = assessEvidence(store, 2, T, { quorum: 2 });
    assert.equal(ev.verdict, 'review');
    assert.equal(ev.reason, 'independent-conflict');
    assert.deepEqual(ev.conflict.above.sort(), ['E']);
    assert.deepEqual(ev.conflict.below.sort(), ['F0']);
    assert.equal(ev.mainCapability, 'review');
    assert.equal(ev.quorumReady, false);
  }
});

test('冲突裁决不依赖接收顺序：逐条乱序插入结果一致', () => {
  const records = [
    { id: 'F0', source: 'float', range: [4, 5], valid: [1, 3] },
    { id: 'copy', chain: 'E', range: [7, 8], valid: [1, 5] },
    { id: 'E', source: 'electronic', range: [7, 8], valid: [0, 5] },
  ];
  const permutations = [
    [0, 1, 2], [2, 1, 0], [1, 0, 2], [2, 0, 1],
  ];
  const verdicts = new Set();
  for (const perm of permutations) {
    const store = new ObservationStore(perm.map((i) => report(records[i], i)));
    const ev = assessEvidence(store, 2, T);
    verdicts.add(JSON.stringify({ v: ev.verdict, r: ev.reason, pts: ev.points.map((p) => p.pointId) }));
  }
  assert.equal(verdicts.size, 1);
});

test('t=3 时浮子 F0 过期，只剩 E 链单点达标：证据达标但 quorum 未核定', () => {
  const store = new ObservationStore([
    report({ id: 'E', source: 'electronic', range: [7, 8], valid: [0, 5] }),
    report({ id: 'copy', chain: 'E', range: [7, 8], valid: [1, 5] }),
    report({ id: 'F0', source: 'float', range: [4, 5], valid: [1, 3] }),
  ]);
  const ev = assessEvidence(store, 3, T, { quorum: 2 });
  assert.equal(ev.verdict, 'above');
  assert.equal(ev.mainCapability, 'unverified');
  assert.equal(ev.quorumReady, false);
  assert.deepEqual(ev.abovePoints, ['E']);
});

test('t=5 两个同时有效独立测点的新鲜点值都恰好等于阈值 -> quorum 达标', () => {
  const store = new ObservationStore([
    report({ id: 'F1', source: 'float', range: [7, 8], valid: [5, 10] }),
    report({ id: 'E1', source: 'electronic', range: [7, 9], valid: [5, 10] }),
  ]);
  store.addRead({ pointId: 'F1', value: 6, at: 5 });
  store.addRead({ pointId: 'E1', value: 6, at: 5 });
  const ev = assessEvidence(store, 5, T, { quorum: 2 });
  assert.equal(ev.verdict, 'above');
  assert.equal(ev.quorumReady, true);
  assert.equal(ev.mainCapability, 'ready');
  assert.deepEqual(ev.abovePoints.sort(), ['E1', 'F1']);
  // 新鲜点值覆盖较早区间报告，但后者保留为 priorReports，不阻断 quorum
  const f1 = ev.points.find((p) => p.pointId === 'F1');
  assert.equal(f1.basis.kind, 'point');
  assert.equal(f1.basis.value, 6);
  assert.equal(f1.priorReports.length, 1);
  assert.equal(f1.conflictingWithinPoint.length, 0);
});

test('区间横跨阈值的浮子单独在场时裁决为 review', () => {
  const store = new ObservationStore([
    report({ id: 'Fz', source: 'float', range: [5, 8], valid: [0, 10] }),
  ]);
  const ev = assessEvidence(store, 4, T);
  assert.equal(ev.verdict, 'review');
  assert.equal(ev.reason, 'interval-straddles-threshold');
});

test('无有效读数（链路断开/全部过期）时为 unknown', () => {
  const store = new ObservationStore([
    report({ id: 'E', source: 'electronic', range: [7, 8], valid: [0, 2] }),
  ]);
  const ev = assessEvidence(store, 9, T);
  assert.equal(ev.verdict, 'unknown');
  assert.equal(ev.mainCapability, 'unverified');
  assert.equal(assessPoint('E', [], 9, T).verdict, 'unknown');
});
