import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalSimPump } from './src/pump.mjs';

test('命令与阀动作分离：command 不代表阀已开，confirmActuation 才计 valveOpens', () => {
  const pump = new LocalSimPump();
  const cmd = pump.command({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
  assert.equal(cmd.duplicate, false);
  const a = pump.getAction('r1');
  assert.equal(a.status, 'commanded');
  assert.equal(a.valveOpens, 0);
  const act = pump.confirmActuation('r1', { at: 2 });
  assert.equal(act.valveOpens, 1);
  assert.equal(pump.getAction('r1').status, 'actuated');
});

test('同一动作重复 command 被幂等抑制，阀不会第二次打开', () => {
  const pump = new LocalSimPump();
  pump.command({ actionId: 'r1', amount: 4 });
  pump.confirmActuation('r1');
  const dup = pump.command({ actionId: 'r1', amount: 4 });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.valveOpens, 1);
  pump.confirmActuation('r1'); // 重复 act 也不增加开阀次数
  assert.equal(pump.getAction('r1').valveOpens, 1);
  const snap = pump.snapshot();
  assert.equal(snap.commandCount, 1);
  assert.equal(snap.duplicateCommandsSuppressed, 1);
});

test('流量回执带身份并可经监听回调上报', () => {
  const pump = new LocalSimPump();
  const got = [];
  pump.onFeedback((m) => got.push(m));
  pump.command({ actionId: 'r1', amount: 4 });
  pump.confirmActuation('r1');
  pump.reportFlow('r1', 2, 'flow-1', { at: 3 });
  pump.reportFlow('r1', 2, 'flow-1', { at: 4 }); // 设备重传同一身份
  pump.reportFlow('r1', 2, 'flow-2', { at: 5 }); // 同量不同身份 = 第二份流量
  const a = pump.getAction('r1');
  assert.equal(a.flowReceipts.length, 3); // 设备侧如实保留投递记录
  assert.equal(a.flowTotal ?? a.flowReceipts.reduce((s, r) => s + r.amount, 0), 6);
  assert.equal(got.filter((m) => m.type === 'flow').length, 3);
});

test('脚本化下一增量可排队并被取出', () => {
  const pump = new LocalSimPump();
  pump.queueFeedback('r1', { type: 'flow', actionId: 'r1', amount: 2, receiptId: 'flow-2' });
  assert.equal(pump.drainPending('r1').length, 1);
  assert.equal(pump.drainPending('r1').length, 0);
});

test('未知动作的回执抛错', () => {
  const pump = new LocalSimPump();
  assert.throws(() => pump.confirmActuation('nope'), /未知动作/);
  assert.throws(() => pump.reportFlow('nope', 1, 'x'), /未知动作/);
});
