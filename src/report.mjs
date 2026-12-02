// 值班员报告：把回放结果渲染为中文纯文本（CLI）或直接消费 JSON（--json / HTTP）。

const LINE = '─'.repeat(72);

function pad(s, n) {
  const text = String(s ?? '');
  return text.length >= n ? text : text + ' '.repeat(n - text.length);
}

function badge(status) {
  const map = {
    created: '已建单',
    commanded: '命令已发',
    actuated: '阀已动作',
    flowing: '流水中',
    settled: '已结清',
    released: '已撤销',
    cancelled: '已取消',
    failed: '失败',
  };
  return map[status] ?? status;
}

function verdictText(v) {
  return { above: '达标', below: '低于阈值', review: '需复核', unknown: '无有效读数' }[v] ?? v;
}

// 半开有效时段渲染：[from,to)；缺省端用 − / ∞ 表示。
function formatWindow(valid) {
  if (!valid) return '[−,∞)';
  const from = valid[0] == null ? '−' : valid[0];
  const to = valid[1] == null ? '∞' : valid[1];
  return `[${from},${to})`;
}

export function renderTextReport(report) {
  const { scenario, steps, decisions, checks, snapshot, clock } = report;
  const out = [];
  const push = (line = '') => out.push(line);

  push('════════════════════════════════════════════════════════════════');
  push(' 合成水箱 · 边缘供液与本地备用桶 · 值班运行报告');
  push('════════════════════════════════════════════════════════════════');
  push(`场景资料：${scenario.path}`);
  push(`运行阈值：${scenario.threshold}（合成整数）　备用独立额度：${scenario.reserveCapacity}　回放终止时刻：t=${clock?.end ?? snapshot.at}`);
  push(`台架需求：${Object.entries(scenario.demands).map(([b, d]) => `${b}=${d}`).join('，')}`);
  push(LINE);

  // 时间线
  push('【一、脚本时间线】');
  for (const s of steps) {
    push(`[t=${pad(s.at, 3)}] #${pad(s.index, 2)} ${s.title}`);
    if (s.detail) push(`         ${s.detail}`);
  }
  push(LINE);

  // 申请到达时的证据核定
  push('【二、申请到达时的测点识别与证据状态】');
  for (const d of decisions) {
    push(`● 台架 ${d.bench} @t=${d.at}：需求 ${d.demand}`);
    push(`  证据结论：${verdictText(d.evidence.verdict)}（${d.evidence.reason}）；主箱能力：${d.mainCapability}；独立测点 ${d.evidence.independentPointCount} 个`);
    for (const p of d.evidence.points) {
      const basis = p.basis?.kind === 'point'
        ? `读数=${p.basis.value}`
        : p.basis?.kind === 'range'
          ? `区间=[${p.basis.range.join(',')}]`
          : '无载荷';
      const chains = p.duplicateCopies.length
        ? `；网关转抄折叠 ${p.duplicateCopies.length} 份（${p.duplicateCopies.map((c) => c.reportId).join('、')}）`
        : '';
      push(`  - 测点 ${pad(p.pointId, 4)} [${pad(p.kind, 10)}] ${verdictText(p.verdict)} ${basis}${chains}`);
      const windows = p.relays.map((r) => `${r.reportId}@${formatWindow(r.valid)}${r.status === 'valid' ? '✓有效' : r.status === 'expired' ? '已过期' : r.status === 'future' ? '未生效' : r.status}`).join('；');
      push(`    有效时段/状态：${windows}`);
    }
    push(`  决策：${d.headline}`);
    push(`  → 建议备用派发 ${d.recommendedBackup}（池内可分配 ${d.reserveAvailable}），台架剩余需求 ${d.uncovered}；路由 ${d.suggestedRoute}`);
  }
  push(LINE);

  // 动作台账
  push('【三、放液动作台账（命令 / 阀动作 / 实流严格区分）】');
  push(`${pad('动作', 16)}${pad('台架', 8)}${pad('通道', 8)}${pad('授权', 5)}${pad('命令', 10)}${pad('阀动', 10)}${pad('实流', 5)}状态/回执`);
  for (const a of snapshot.actions) {
    const fmtT = (t) => (t == null ? '—' : `t${t}`);
    const receipts = a.receipts.map((r) => `${r.receiptId}:${r.amount}`).join(',');
    push(
      `${pad(a.id, 16)}${pad(a.bench, 8)}${pad(a.channel === 'backup' ? '备用桶' : '主箱', 8)}` +
        `${pad(a.authorized, 5)}${pad(fmtT(a.commandedAt), 10)}${pad(fmtT(a.actuatedAt), 10)}${pad(a.flowConfirmed, 5)}` +
        `${badge(a.status)}${receipts ? `　回执[${receipts}]` : ''}`,
    );
  }
  push(`本地模拟泵：命令发送 ${snapshot.pump.commandCount} 笔，幂等抑制重复命令 ${snapshot.pump.duplicateCommandsSuppressed} 次。`);
  push(LINE);

  // 值班员总览
  push('【四、值班员总览：实际供液与两台架保证额度】');
  for (const [bench, b] of Object.entries(snapshot.benches)) {
    push(`● 台架 ${bench}：需求 ${b.demand}`);
    push(`  备用保证额度（历史授权）：${b.guaranteedFromBackup}`);
    push(`  设备确认实际供液：备用桶 ${b.actuallyFlowed.backup} ＋ 主箱 ${b.actuallyFlowed.main} ＝ ${b.actuallyFlowed.total}`);
    const pending = b.pendingNotConfirmed;
    if (pending.main + pending.backup > 0) {
      push(`  已发命令/阀动作但尚无终值确认：主箱 ${pending.main}、备用 ${pending.backup}（不计入实际供液）`);
    }
    push(`  台架剩余需求（按实耗核对）：${b.remainingNeed}`);
  }
  const r = snapshot.reserve;
  push(`● 备用桶额度池：总额 ${r.capacity}　在途/未释放冻结 ${r.held}（按未终值授权全额保守冻结）　可分配 ${r.available}　设备确认流出 ${r.confirmedOutflow}`);
  push(LINE);

  // 撤销时机
  push('【五、备用计划撤销时机】');
  const bp = snapshot.backupPlan;
  if (bp.revoked) {
    push(`备用计划已于 t=${clock?.end ?? snapshot.at} 由 release 事件撤销；最早满足撤销条件时刻：t=${bp.earliestRevokeAt ?? '—'}。`);
  } else if (bp.revocable) {
    push(`当前（t=${snapshot.at}）已满足撤销条件，最早可撤销时刻：t=${bp.earliestRevokeAt ?? snapshot.at}。`);
  } else {
    push(`当前尚不可撤销（最早满足时刻：${bp.earliestRevokeAt ?? '尚未出现'}）。阻塞：`);
    for (const blocker of bp.blockers) push(`  - ${blocker}`);
  }
  push(LINE);

  // 场景核对
  push('【六、关键不变量核对】');
  for (const c of checks) {
    push(`${c.ok ? '✓ PASS' : '✗ FAIL'}  ${c.id}：${c.detail}`);
  }
  push(LINE);
  push(`核对结果：${checks.filter((c) => c.ok).length}/${checks.length} 通过；${report.checksPassed ? '场景行为符合全部保守供液约束。' : '存在失败项，请检查！'}`);
  push('════════════════════════════════════════════════════════════════');
  return out.join('\n');
}

export function renderCompactSummary(report) {
  const s = report.snapshot;
  const lines = [];
  lines.push(`checks ${report.checks.filter((c) => c.ok).length}/${report.checks.length} passed`);
  for (const [b, v] of Object.entries(s.benches)) {
    lines.push(
      `bench ${b}: demand=${v.demand} backupGuaranteed=${v.guaranteedFromBackup} ` +
        `flowed(backup=${v.actuallyFlowed.backup},main=${v.actuallyFlowed.main}) remaining=${v.remainingNeed}`,
    );
  }
  lines.push(`reserve: capacity=${s.reserve.capacity} held=${s.reserve.held} available=${s.reserve.available} outflow=${s.reserve.confirmedOutflow}`);
  lines.push(`backupPlan: revocable=${s.backupPlan.revocable} earliestRevokeAt=${s.backupPlan.earliestRevokeAt} revoked=${s.backupPlan.revoked}`);
  return lines.join('\n');
}
