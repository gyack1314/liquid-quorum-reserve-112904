import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReserveLedger, allocateBackupForDemand } from './src/ledger.mjs';

test('备用额度总量 4：r1 全额冻结后第二台可分配为 0，超额预留被拒绝', () => {
  const ledger = new ReserveLedger(4);
  ledger.reserve({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  assert.equal(ledger.available(), 0);
  assert.equal(ledger.held().total, 4);
  assert.throws(
    () => ledger.reserve({ actionId: 'r2', bench: 'two', amount: 3, at: 3 }),
    /RESERVE_QUOTA_EXCEEDED|额度不足/,
  );
  // 同一 actionId 重复登记幂等，不重复冻结
  const again = ledger.reserve({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  assert.equal(again.authorized, 4);
  assert.equal(ledger.available(), 0);
});

test('无终值动作即使已有部分实流，仍按授权额全额冻结（额度不能全归第二台）', () => {
  const ledger = new ReserveLedger(4);
  ledger.reserve({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  ledger.recordFlow('r1', 2, 3); // 只有 flow-1，尚无终值
  assert.equal(ledger.get('r1').confirmed, 2);
  assert.equal(ledger.available(), 0, '在途未结清期间 4 单位全部仍被 r1 占用');
});

test('结清后释放：实流转为消耗，未用授权回到可分配池', () => {
  const ledger = new ReserveLedger(4);
  ledger.reserve({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  ledger.recordFlow('r1', 2, 3);
  ledger.recordFlow('r1', 2, 5);
  ledger.settle('r1', 5);
  assert.equal(ledger.get('r1').status, 'settled');
  // 未 release 前仍按授权占位（普通预留未释放不可让另一笔使用）
  assert.equal(ledger.available(), 0);
  ledger.release('r1', 5);
  assert.equal(ledger.get('r1').status, 'released');
  assert.equal(ledger.available(), 4);
  assert.equal(ledger.confirmedOutflow(), 4);
  const snap = ledger.snapshot();
  assert.equal(snap.held, 0);
});

test('尚无终值的动作默认不能释放（须先核对），force 可取消', () => {
  const ledger = new ReserveLedger(4);
  ledger.reserve({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  ledger.recordFlow('r1', 2, 3);
  assert.throws(() => ledger.release('r1', 4), /RESERVE_NOT_SETTLED|尚无终值/);
  ledger.release('r1', 4, { force: true });
  assert.equal(ledger.available(), 4);
  assert.equal(ledger.get('r1').confirmed, 2); // 已实流仍如实记账
});

test('allocateBackupForDemand 只派发有独立额度支持的部分并给出剩余需求', () => {
  assert.deepEqual(allocateBackupForDemand(5, 4), { granted: 4, uncovered: 1, fullyCovered: false });
  assert.deepEqual(allocateBackupForDemand(3, 0), { granted: 0, uncovered: 3, fullyCovered: false });
  assert.deepEqual(allocateBackupForDemand(3, 4), { granted: 3, uncovered: 0, fullyCovered: true });
  assert.deepEqual(allocateBackupForDemand(0, 4), { granted: 0, uncovered: 0, fullyCovered: true });
});

test('两台台架竞争：先到的冲突台架占满额度时，第二台保证为 0', () => {
  const ledger = new ReserveLedger(4);
  const a = allocateBackupForDemand(5, ledger.available());
  ledger.reserve({ actionId: 'r1', bench: 'one', amount: a.granted, at: 2 });
  const b = allocateBackupForDemand(3, ledger.available());
  assert.equal(a.granted, 4);
  assert.equal(b.granted, 0);
  assert.equal(b.uncovered, 3);
  assert.deepEqual([...ledger.guaranteedByBench().entries()], [['one', 4]]);
});
