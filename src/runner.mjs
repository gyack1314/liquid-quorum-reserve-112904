// 场景模拟运行器：载入合成测点与需求，按 events 脚本驱动边缘引擎与本地模拟泵，
// 产出值班员报告（时间线、证据决策、动作台账、两台架保证额度、备用计划撤销时机）。
//
// 时钟约定（与 inputs/tank.json 的设计对齐）：
//   - ask 事件第三个数是申请到达 tick（["ask","one",2] => t=2）；
//   - reserve/act/紧随其后的 flow 沿用当前 tick（同一决策周期内的设备反馈）；
//   - 进入 read/recheck/release 尾段时，时钟取 controls.expiredAt（场景中为 5），
//     恰好对应 F1/E1 有效时段 [5,10) 的起点与“恢复主箱”核对时刻；
//   - controls.nextIncrement 是本地模拟泵在核对时可交付的下一增量回执（flow-2）。

import { resolve } from 'node:path';
import { loadScenario, ScenarioError } from './ingest.mjs';
import { EdgeEngine } from './engine.mjs';
import { LocalSimPump } from './pump.mjs';

export const DEFAULT_SCENARIO = new URL('../inputs/tank.json', import.meta.url);

export function createSession(scenario) {
  const pump = new LocalSimPump({ name: 'local-sim-pump' });
  const engine = new EdgeEngine({
    threshold: scenario.threshold,
    demands: scenario.demands,
    reserveCapacity: scenario.reserveCapacity,
    points: scenario.points,
    pump,
  });
  const ni = scenario.controls.nextIncrement;
  if (ni) {
    pump.queueFeedback(ni.actionId, {
      type: 'flow',
      actionId: ni.actionId,
      amount: ni.amount,
      receiptId: ni.receiptId,
    });
  }
  return { engine, pump };
}

// 识别仓库内置 inputs/tank.json 档案（其事件脚本与有效时段是题面验收脚本）。
export function matchesTankProfile(s) {
  return (
    s.threshold === 6 &&
    s.reserveCapacity === 4 &&
    s.demands.get('one') === 5 &&
    s.demands.get('two') === 3 &&
    s.points.some((p) => p.reportId === 'E' && p.pointId === 'E') &&
    s.eventScript.some((e) => e.type === 'reserve' && e.actionId === 'r1')
  );
}

// 内置 tank.json 的 12 项叙事验收，逐条对应任务书的硬约束。
function addTankProfileChecks({ scenario, engine, pump, addCheck, phaseTick, rechecks, releases }) {
  const d1 = engine.decisions.find((d) => d.bench === 'one' && d.at === 2) ?? engine.decisions[0];
  const d2 = engine.decisions.find((d) => d.bench === 'two') ?? null;
  if (d1) {
    addCheck('ask-one-independent-conflict', d1.evidence.reason === 'independent-conflict',
      `t=2 申请 one：${d1.headline}`);
    addCheck('chain-copy-collapsed', d1.evidence.independentPointCount === 2,
      `E 与 copy 同 chain 折叠为一个测点，加上 F0 共 ${d1.evidence.independentPointCount} 个真正独立测点（期望 2）`);
    addCheck('ask-one-backup-only', d1.mainReady === false && d1.recommendedBackup === scenario.reserveCapacity && d1.uncovered === scenario.demands.get('one') - scenario.reserveCapacity,
      `冲突下主箱不放行，只派发独立备用额度 ${d1.recommendedBackup}，台架 one 剩余需求 ${d1.uncovered}`);
  }
  if (d2) {
    addCheck('ask-two-float-expired', d2.evidence.points.every((p) => p.pointId !== 'F0'),
      `t=3 时 F0 有效时段 [1,3) 半开已过期；当前有效独立测点：${d2.evidence.abovePoints.concat(d2.evidence.belowPoints).join('、') || '无'}`);
    addCheck('ask-two-reserve-starved', d2.reserveAvailable === 0 && d2.recommendedBackup === 0 && d2.uncovered === scenario.demands.get('two'),
      `r1 在途且无终值，4 单位额度全额冻结，台架 two 可保证备用额度 0，剩余需求 ${d2.uncovered}`);
  }
  const r1 = engine.actions.get('r1');
  if (r1) {
    const flow1Receipts = r1.receipts.filter((r) => r.receiptId === 'flow-1');
    addCheck('flow-receipt-id-dedup', flow1Receipts.length === 1 && r1.flowConfirmed === 4,
      `flow-1 重复投递只计一次（2），flow-2 为不同身份的第二份增量（2），r1 唯一确认实流 ${r1.flowConfirmed}（期望 4）`);
    addCheck('valve-opened-once', r1.valveOpens === 1 && pump.getAction('r1')?.valveOpens === 1,
      `r1 阀动作次数 ${r1.valveOpens}，重复命令不会第二次开阀`);
    addCheck('r1-settled-before-release', r1.settledAt === phaseTick && r1.flowConfirmed === r1.authorized && r1.status === 'released',
      `r1 于 t=${r1.settledAt} 取得终值（实流 ${r1.flowConfirmed}/${r1.authorized} 结清），随后 release 到 ${r1.status}`);
  }
  const recheckOne = rechecks.find((r) => r.bench === 'one');
  if (recheckOne?.topup?.actionId) {
    addCheck('recheck-topup-remainder-only',
      recheckOne.topup.amount === 1 && recheckOne.topup.alreadyDelivered === 4,
      `新鲜双独立证据达标后核对：已用 ${recheckOne.topup.alreadyDelivered}，主箱只补剩余 ${recheckOne.topup.amount}（需求 5）`);
  }
  const plan = engine.backupPlan;
  addCheck('revoke-at-phase-tick', plan.earliestRevokeAt === phaseTick,
    `备用计划最早可撤销时刻 t=${plan.earliestRevokeAt}（期望 ${phaseTick}）；脚本 release 结果=${releases.some((r) => r.ok) ? '成功' : '失败'}`);
  addCheck('release-succeeded', releases.some((r) => r.ok && r.action?.id === 'r1'), 'release r1 在终值核对后成功解除预留');
}

export function replayScenario(scenario, options = {}) {
  const { engine, pump } = createSession(scenario);
  const steps = [];
  const checks = [];
  const rechecks = [];
  const releases = [];
  const reserveConformance = [];
  const lastDecisionByBench = new Map();

  let now = 0;
  const phaseTick = scenario.controls.expiredAt ?? null;

  const addCheck = (id, ok, detail) => checks.push({ id, ok: !!ok, detail });

  for (const ev of scenario.eventScript) {
    const step = { index: ev.index, type: ev.type, at: now, title: '', detail: '', data: null };

    switch (ev.type) {
      case 'ask': {
        now = ev.at; // 申请到达时刻以事件自带 at 为准
        const decision = engine.arriveRequest(ev.bench, now);
        lastDecisionByBench.set(ev.bench, decision);
        step.at = now;
        step.title = `台架 ${ev.bench} 申请供液 ${decision.demand}（到达 t=${now}）`;
        step.detail = `${decision.headline}；建议备用派发 ${decision.recommendedBackup}，未覆盖 ${decision.uncovered}`;
        step.data = { decision };
        break;
      }
      case 'reserve': {
        const decision = lastDecisionByBench.get(ev.bench);
        const action = engine.authorizeBackup({
          actionId: ev.actionId,
          bench: ev.bench,
          amount: ev.amount,
          at: now,
          reason: 'scripted-edge-reserve',
        });
        const computed = decision?.recommendedBackup ?? null;
        const match = computed === ev.amount;
        reserveConformance.push({
          actionId: ev.actionId,
          bench: ev.bench,
          scriptedAmount: ev.amount,
          computedAmount: computed,
          match,
        });
        addCheck(
          `reserve-match-${ev.actionId}`,
          match,
          `脚本预留 ${ev.amount} 与引擎按证据/台账独立计算的额度 ${computed} ${match ? '一致' : '不一致'}`,
        );
        step.title = `边缘决策：为台架 ${ev.bench} 建立备用放液 ${ev.actionId}，授权 ${ev.amount}`;
        step.detail = `已调用本地模拟泵发送命令（commandId=${action.commandId}）；台账冻结后可分配额度 ${engine.ledger.available()}`;
        step.data = { action: engine.serializeAction(action), pumpCommand: pump.getAction(ev.actionId) ? { commandId: pump.getAction(ev.actionId).commandId, valveOpens: pump.getAction(ev.actionId).valveOpens } : null };
        break;
      }
      case 'act': {
        // 现场阀动作回执经由模拟泵设备产生，泵的反馈桥接进入引擎。
        const receipt = pump.confirmActuation(ev.actionId, { at: now });
        const handled = engine.actions.get(ev.actionId);
        step.title = `设备回执：${ev.actionId} 现场阀已动作（act）`;
        step.detail = `泵侧 valveOpens=${receipt.valveOpens}；引擎动作状态=${handled?.status}（命令已发≠阀已动作≠已流过）`;
        step.data = { receipt, status: handled?.status };
        break;
      }
      case 'flow': {
        // 流量增量回执经由模拟泵上报；相同 receiptId 的重复投递由引擎幂等去重。
        pump.reportFlow(ev.actionId, ev.amount, ev.receiptId, { at: now });
        const action = engine.actions.get(ev.actionId);
        const duplicate = engine.log
          .filter((l) => l.kind === 'flow-receipt-duplicate' && l.receiptId === ev.receiptId)
          .slice(-1)[0];
        step.title = `流量回执：${ev.actionId} 增量 ${ev.amount}，身份 ${ev.receiptId}`;
        step.detail = duplicate
          ? `重复回执身份 ${ev.receiptId} 已幂等忽略；累计唯一确认 ${action.flowConfirmed}`
          : `已计入；累计唯一确认 ${action.flowConfirmed}，状态=${action.status}`;
        step.data = {
          receiptId: ev.receiptId,
          amount: ev.amount,
          counted: !duplicate,
          flowConfirmed: action.flowConfirmed,
          status: action.status,
        };
        break;
      }
      case 'read': {
        if (phaseTick != null && now < phaseTick) now = phaseTick; // 进入恢复核对阶段
        engine.handleRead(ev.pointId, ev.value, now);
        step.at = now;
        step.title = `新鲜测点读数：${ev.pointId}=${ev.value}（t=${now}）`;
        step.detail = `阈值 ${scenario.threshold}：${ev.value >= scenario.threshold ? '达到/超过' : '低于'}运行阈值`;
        break;
      }
      case 'recheck': {
        if (phaseTick != null && now < phaseTick) now = phaseTick;
        // 核对前先向本地模拟泵索取该台架备用动作排队的下一增量回执（controls.nextIncrement）。
        const benchBackupIds = [...engine.actions.values()]
          .filter((a) => a.bench === ev.bench && a.channel === 'backup')
          .map((a) => a.id);
        const pulled = [];
        for (const id of benchBackupIds) pulled.push(...engine.pullPumpPending(id, now));
        const result = engine.recheck(ev.bench, now);
        rechecks.push(result);
        step.at = now;
        step.title = `恢复主箱核对：台架 ${ev.bench}（t=${now}）`;
        step.detail =
          `新鲜证据：${result.headline}；已确认实流 ${result.deliveredConfirmed}` +
          (result.topup?.actionId
            ? `；只补差额 ${result.topup.amount} -> 主箱动作 ${result.topup.actionId}（不重发已用 ${result.topup.alreadyDelivered}）`
            : result.topup?.skipped
              ? `；补差已存在/已核对（${result.topup.skipped}）`
              : `；主箱未核定，暂不补主箱`);
        step.data = { result, pulled: pulled.length };
        break;
      }
      case 'release': {
        if (phaseTick != null && now < phaseTick) now = phaseTick;
        try {
          const out = engine.releaseBackup(ev.actionId, now);
          releases.push({ ok: true, ...out });
          step.at = now;
          step.title = `撤销备用计划：释放 ${ev.actionId}（t=${now}）`;
          step.detail = `动作终值实流 ${out.action.flowConfirmed}/${out.action.authorized}；备用额度预留已解除`;
          step.data = out;
        } catch (error) {
          releases.push({ ok: false, error: error.message, code: error.code });
          step.at = now;
          step.title = `撤销备用计划被拒绝：${ev.actionId}`;
          step.detail = error.message;
          step.data = { error: error.message, code: error.code };
        }
        break;
      }
    }
    steps.push(step);
  }

  // ---- 不变量核对（供 CLI 报告与测试共用）----
  // 通用不变量：任何场景都必须成立。
  for (const a of engine.actions.values()) {
    const pumpValveOpens = pump.getAction(a.id)?.valveOpens;
    addCheck(
      `valve-once:${a.id}`,
      a.valveOpens <= 1 && (pumpValveOpens == null || pumpValveOpens <= 1),
      `动作 ${a.id}（${a.channel}/${a.bench}）阀开启 ${a.valveOpens} 次，泵侧 ${pumpValveOpens ?? '—'} 次（每动作至多一次）`,
    );
    const receiptIds = a.receipts.map((r) => r.receiptId);
    const receiptSum = receiptIds.reduce((s, id) => s + (a.receipts.find((r) => r.receiptId === id)?.amount ?? 0), 0);
    addCheck(
      `receipt-accounting:${a.id}`,
      new Set(receiptIds).size === receiptIds.length &&
        a.receiptCount === receiptIds.length &&
        a.flowConfirmed === receiptSum,
      `动作 ${a.id} 唯一回执 ${receiptIds.length} 条，确认实流合计 ${a.flowConfirmed}`,
    );
  }
  addCheck(
    'reserve-capacity-consistent',
    engine.ledger.capacity === scenario.reserveCapacity,
    `备用额度总量 ${engine.ledger.capacity} 与场景 reserve=${scenario.reserveCapacity} 一致`,
  );

  // 内置 tank.json 档案的叙事验收（12 项，对应题面全部硬约束）。
  if (matchesTankProfile(scenario)) {
    addTankProfileChecks({ scenario, engine, pump, addCheck, phaseTick, rechecks, releases });
  }

  const snapshot = engine.snapshot(now);
  const report = {
    scenario: {
      path: options.path ?? scenario.source ?? '<scenario>',
      threshold: scenario.threshold,
      demands: Object.fromEntries(scenario.demands),
      reserveCapacity: scenario.reserveCapacity,
      phaseTick,
      eventCount: scenario.eventScript.length,
    },
    clock: { end: now },
    steps,
    decisions: engine.decisions,
    rechecks,
    releases,
    reserveConformance,
    checks,
    checksPassed: checks.every((c) => c.ok),
    snapshot,
  };
  return { engine, pump, report };
}

export async function runScenarioFile(path, options = {}) {
  const scenario = await loadScenario(resolve(path));
  return replayScenario(scenario, options);
}

export { ScenarioError };
