import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./src/cli.mjs', import.meta.url));
const scenario = fileURLToPath(new URL('./inputs/tank.json', import.meta.url));
const node = process.execPath;

test('CLI run --json 回放内置场景并输出完整报告，退出码 0', () => {
  const got = spawnSync(node, [cli, 'run', scenario, '--json'], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.equal(report.checksPassed, true);
  assert.ok(report.checks.some((c) => c.id === 'chain-copy-collapsed' && c.ok));
  assert.ok(report.checks.some((c) => c.id === 'release-succeeded' && c.ok));
  assert.equal(report.snapshot.benches.one.guaranteedFromBackup, 4);
  assert.equal(report.snapshot.benches.two.guaranteedFromBackup, 0);
  assert.equal(report.snapshot.backupPlan.earliestRevokeAt, 5);
});

test('CLI run 文本报告包含值班员关心的实际供液/保证额度/撤销时机', () => {
  const got = spawnSync(node, [cli, 'run', scenario], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  for (const phrase of [
    '值班运行报告',
    '独立读数冲突',
    '两台架',
    '备用保证额度',
    '最早满足撤销条件时刻：t=5',
  ]) {
    assert.match(got.stdout, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `缺少：${phrase}`);
  }
  assert.match(got.stdout, /核对结果：\d+\/\d+ 通过/);
  assert.match(got.stdout, /17\/17 通过/); // 12 项 tank 叙事验收 + 通用不变量
});

test('CLI inspect 复用资料检查器并列出 tank.json', () => {
  const got = spawnSync(node, [cli, 'inspect'], { encoding: 'utf8', cwd: '/tmp' });
  assert.equal(got.status, 0, got.stderr);
  const parsed = JSON.parse(got.stdout);
  assert.deepEqual(parsed.files.map((f) => f.name), ['tank.json']);
});

test('CLI 遇到不存在的场景文件时以退出码 1 报错并指出路径', () => {
  const got = spawnSync(node, [cli, 'run', '/tmp/does-not-exist-scenario.json', '--json'], { encoding: 'utf8' });
  assert.equal(got.status, 1);
  assert.match(got.stderr, /does-not-exist-scenario\.json/);
});

test('CLI help 列出命令', () => {
  const got = spawnSync(node, [cli, 'help'], { encoding: 'utf8' });
  assert.equal(got.status, 0);
  assert.match(got.stdout, /run/);
  assert.match(got.stdout, /serve/);
  assert.match(got.stdout, /inspect/);
});
