// 边缘供液决策引擎：设备接入 -> 证据核定 -> 额度决策 -> 本地模拟泵命令 -> 反馈核对 -> 恢复 reconciliation。
//
// 本模块不依赖任何外部服务；所有时间由调用方以整数 tick 传入，便于确定性回放与测试。

import {
  ACTION_STATUS,
  CHANNEL,
  VERDICT,
  reconcileKey,
} from './domain.mjs';
import { ObservationStore } from './ingest.mjs';
import { assessEvidence, evidenceHeadline } from './evidence.mjs';
import { ReserveLedger, allocateBackupForDemand } from './ledger.mjs';
import { LocalSimPump } from './pump.mjs';

const TERMINAL_STATUSES = new Set([
  ACTION_STATUS.SETTLED,
  ACTION_STATUS.RELEASED,
  ACTION_STATUS.CANCELLED,
  ACTION_STATUS.FAILED,
]);

export class EdgeEngine {
  constructor(options = {}) {
    this.threshold = options.threshold ?? 0;
    this.quorum = options.quorum ?? 2; // 主箱独立测点核定数
    this.demands = new Map(
      options.demands instanceof Map
        ? options.demands
        : Object.entries(options.demands ?? {}).map(([k, v]) => [String(k), Number(v)]),
    );
    this.store = options.store ?? new ObservationStore(options.points ?? []);
    this.ledger = new ReserveLedger(options.reserveCapacity ?? options.reserve ?? 0);
    this.pump = options.pump ?? new LocalSimPump({ clock: () => this.now });
    this.now = options.now ?? 0;

    this.actions = new Map(); // actionId -> action（含完整生命周期）
    this.receiptIds = new Set(); // 流量回执身份去重（同一身份重复投递只计一次）
    this.decisions = []; // 每次申请到达的决策记录
    this.log = []; // 审计时间线
    this.seq = 0;
    this.mainSeq = 0;
    this.reconciledKeys = new Set();
    this.backupPlan = { revocable: false, since: null, reasons: [], blockers: [] };

    this.pumpFeedbackOff = null;
    if (options.connectPumpFeedback !== false) {
      // 泵的反馈回调默认也汇入引擎（实际回放中脚本反馈由 runner 显式送入，
      // 这里保留自动桥接，供交互式 sim/serve 使用）。
      this.pumpFeedbackOff = this.pump.onFeedback((msg) => {
        if (msg.type === 'act') this.handleAct(msg.actionId, { at: msg.at, _fromPump: true });
        else if (msg.type === 'flow') this.handleFlow(msg.actionId, msg.amount, msg.receiptId, { at: msg.at, _fromPump: true });
      });
    }
  }

  audit(kind, data = {}) {
    const entry = { seq: ++this.seq, at: this.now, kind, ...data };
    this.log.push(entry);
    return entry;
  }

  setClock(at) {
    this.now = at;
  }

  demandOf(bench) {
    return this.demands.get(String(bench)) ?? 0;
  }

  // ---------- 设备接入 ----------

  ingestPointReports(points) {
    for (const p of points) this.store.register(p);
    this.audit('points-loaded', { count: points.length, pointIds: points.map((p) => p.pointId) });
  }

  handleRead(pointId, value, at = this.now, meta = {}) {
    this.setClock(at);
    const obs = this.store.addRead({ pointId, value, at, gateway: meta.gateway ?? null });
    this.audit('sensor-read', { pointId: String(pointId), value, at, obsId: obs.obsId });
    this.refreshRevokeState(at);
    return obs;
  }

  // ---------- 申请到达：识别测点来源/有效时段/状态并给出决策 ----------

  arriveRequest(bench, at = this.now) {
    this.setClock(at);
    const benchId = String(bench);
    const demand = this.demandOf(benchId);
    const evidence = assessEvidence(this.store, at, this.threshold, { quorum: this.quorum });
    const reserveAvailable = this.ledger.available();
    const allocation = allocateBackupForDemand(demand, reserveAvailable);

    // 主箱能力政策：quorum 达标即可依据“同时有效的独立观测”确定短时能力。
    const mainRoute = evidence.quorumReady;
    const decision = {
      at,
      bench: benchId,
      demand,
      threshold: this.threshold,
      evidence: this.evidenceSummary(evidence),
      headline: evidenceHeadline(evidence),
      mainCapability: evidence.mainCapability,
      mainReady: evidence.quorumReady,
      reserveCapacity: this.ledger.capacity,
      reserveAvailable,
      recommendedBackup: allocation.granted,
      uncovered: allocation.uncovered,
      // 到达时刻的保守路由建议（实际授权由 authorizeBackup / decideAndDispatch 执行）
      suggestedRoute: mainRoute ? 'main-short-term' : allocation.granted > 0 ? 'backup-partial' : 'no-guarantee',
      orderIndependent: true,
    };
    this.decisions.push(decision);
    this.audit('request-arrived', {
      bench: benchId,
      demand,
      at,
      verdict: evidence.verdict,
      mainCapability: evidence.mainCapability,
      recommendedBackup: allocation.granted,
      uncovered: allocation.uncovered,
    });
    return decision;
  }

  // 自治决策并派发（交互模式使用）：主箱核定达标走主箱；否则只派发有备用额度支持的部分。
  decideAndDispatch(bench, at = this.now) {
    const decision = this.arriveRequest(bench, at);
    const benchId = decision.bench;
    if (decision.mainReady) {
      const id = `main-${benchId}-${++this.mainSeq}`;
      const action = this.createDispense({
        actionId: id,
        bench: benchId,
        channel: CHANNEL.MAIN,
        amount: decision.demand,
        at,
        reason: 'main-quorum-ready',
      });
      decision.dispatched = { actionId: id, channel: CHANNEL.MAIN, amount: decision.demand };
      return decision;
    }
    if (decision.recommendedBackup > 0) {
      const id = `bak-${benchId}-${this.actions.size + 1}`;
      const action = this.authorizeBackup({
        actionId: id,
        bench: benchId,
        amount: decision.recommendedBackup,
        at,
      });
      decision.dispatched = {
        actionId: action.id,
        channel: CHANNEL.BACKUP,
        amount: action.authorized,
        uncovered: decision.uncovered,
      };
      return decision;
    }
    decision.dispatched = null;
    this.audit('request-uncovered', { bench: benchId, demand: decision.demand, at });
    return decision;
  }

  // ---------- 放液动作与设备反馈 ----------

  // 创建动作并向本地模拟泵发送命令（请求已发）。同一 actionId 幂等，绝不重复开阀。
  createDispense({ actionId, bench, channel, amount, at = this.now, reason = null }) {
    const id = String(actionId);
    const existing = this.actions.get(id);
    if (existing) return existing;

    const action = {
      id,
      bench: String(bench),
      channel,
      authorized: Math.trunc(Number(amount)),
      flowConfirmed: 0,
      receiptCount: 0,
      status: ACTION_STATUS.CREATED,
      reason,
      createdAt: at,
      commandedAt: null,
      actuatedAt: null,
      settledAt: null,
      releasedAt: null,
      commandId: null,
      valveOpens: 0,
      receipts: [],
      reconcileKey: null,
    };
    this.actions.set(id, action);

    // 调用本地模拟泵：命令发出。泵侧保证同动作只开一次阀。
    const pumpReceipt = this.pump.command({
      actionId: id,
      bench: action.bench,
      channel,
      amount: action.authorized,
      at,
    });
    action.commandId = pumpReceipt.commandId ?? `cmd-${id}`;
    action.valveOpens = pumpReceipt.valveOpens ?? 0;
    action.status = ACTION_STATUS.COMMANDED;
    action.commandedAt = at;
    this.audit('dispense-commanded', {
      actionId: id,
      bench: action.bench,
      channel,
      amount: action.authorized,
      commandId: action.commandId,
      duplicate: !!pumpReceipt.duplicate,
      at,
    });
    return action;
  }

  // 备用授权：先占独立额度台账，再创建放液动作并命令泵。
  authorizeBackup({ actionId, bench, amount, at = this.now, reason = 'edge-reserve-decision' }) {
    this.setClock(at);
    const id = String(actionId);
    const existing = this.actions.get(id);
    if (existing) {
      this.audit('backup-authorize-duplicate', { actionId: id, at });
      return existing;
    }
    // 台账冻结（超额会抛 RESERVE_QUOTA_EXCEEDED，由调用方决定降级）。
    this.ledger.reserve({ actionId: id, bench, amount, at });
    const action = this.createDispense({
      actionId: id,
      bench,
      channel: CHANNEL.BACKUP,
      amount,
      at,
      reason,
    });
    return action;
  }

  // 现场阀已动作回执（act）。与“命令已发”严格区分；重复 act 幂等。
  handleAct(actionId, { at = this.now, _fromPump = false } = {}) {
    this.setClock(at);
    const action = this.actions.get(String(actionId));
    if (!action) throw new Error(`收到未知动作的 act 回执：${actionId}`);
    if (action.status === ACTION_STATUS.CREATED) {
      // 没有命令记录却收到 act（例如直连设备）：补登命令事实，但仍只计一次阀动作。
      action.status = ACTION_STATUS.COMMANDED;
      action.commandedAt = at;
    }
    if (action.actuatedAt != null) {
      this.audit('act-duplicate-ignored', { actionId: action.id, at, fromPump: _fromPump });
      return { action, duplicate: true };
    }
    action.actuatedAt = at;
    action.valveOpens = Math.max(1, action.valveOpens);
    if (action.status !== ACTION_STATUS.SETTLED && action.status !== ACTION_STATUS.RELEASED) {
      action.status = ACTION_STATUS.ACTUATED;
    }
    // 同步泵侧状态（脚本回放时 act 来自事件流，泵设备也应有对应动作记录）。
    const pumpAction = this.pump.getAction(action.id);
    if (pumpAction && pumpAction.valveOpens === 0) this.pump.confirmActuation(action.id, { at });
    this.audit('valve-actuated', { actionId: action.id, bench: action.bench, channel: action.channel, at, fromPump: _fromPump });
    this.refreshRevokeState(at);
    return { action, duplicate: false };
  }

  // 实际流量增量回执。receiptId 是回执身份：同身份重复投递只计一次。
  handleFlow(actionId, amount, receiptId, { at = this.now, _fromPump = false } = {}) {
    this.setClock(at);
    const id = String(actionId);
    const action = this.actions.get(id);
    if (!action) throw new Error(`收到未知动作的 flow 回执：${actionId}`);
    const rid = String(receiptId);

    if (this.receiptIds.has(rid)) {
      this.audit('flow-receipt-duplicate', { actionId: id, receiptId: rid, amount, at, counted: false });
      return { action, counted: false, duplicate: true };
    }
    this.receiptIds.add(rid);

    const inc = Math.trunc(Number(amount));
    if (!Number.isFinite(inc) || inc < 0) throw new Error(`非法流量增量：${amount}`);
    action.receipts.push({ receiptId: rid, amount: inc, at });
    action.receiptCount += 1;
    action.flowConfirmed += inc;
    if (action.actuatedAt == null) {
      // 流量到达隐含阀已动作（真实链路中 act 可能丢失），补齐阶段事实。
      action.actuatedAt = at;
      action.valveOpens = Math.max(1, action.valveOpens);
    }
    if (action.status !== ACTION_STATUS.SETTLED && action.status !== ACTION_STATUS.RELEASED) {
      action.status = ACTION_STATUS.FLOWING;
    }

    if (action.channel === CHANNEL.BACKUP) {
      this.ledger.recordFlow(id, inc, at);
    }

    let settledNow = false;
    if (action.flowConfirmed >= action.authorized && action.status !== ACTION_STATUS.SETTLED && action.status !== ACTION_STATUS.RELEASED) {
      action.status = ACTION_STATUS.SETTLED;
      action.settledAt = at;
      settledNow = true;
      if (action.channel === CHANNEL.BACKUP) this.ledger.settle(id, at);
      this.audit('dispense-settled', {
        actionId: id,
        bench: action.bench,
        channel: action.channel,
        authorized: action.authorized,
        flowConfirmed: action.flowConfirmed,
        at,
      });
    }

    this.audit('flow-confirmed', {
      actionId: id,
      bench: action.bench,
      channel: action.channel,
      amount: inc,
      receiptId: rid,
      flowConfirmed: action.flowConfirmed,
      settled: settledNow,
      at,
      fromPump: _fromPump,
    });
    this.refreshRevokeState(at);
    return { action, counted: true, duplicate: false, settled: settledNow };
  }

  // 向本地模拟泵索取某动作排队的下一增量反馈（对应 controls.nextIncrement）。
  // 反馈仍经由泵设备方法上报，由泵的反馈桥接进入引擎，保证设备侧/边缘侧台账一致。
  pullPumpPending(actionId, at = this.now) {
    const msgs = this.pump.drainPending(String(actionId));
    const out = [];
    for (const msg of msgs) {
      const msgAt = msg.at ?? at;
      if (msg.type === 'flow') {
        out.push(this.pump.reportFlow(msg.actionId, msg.amount, msg.receiptId, { at: msgAt }));
      } else if (msg.type === 'act') {
        out.push(this.pump.confirmActuation(msg.actionId, { at: msgAt }));
      }
    }
    return out;
  }

  // ---------- 恢复主箱后的核对与补差 ----------

  // 按新鲜独立证据 + 实际消耗核对某台架的未完成请求；只补差额，绝不重发已用量。
  recheck(bench, at = this.now) {
    this.setClock(at);
    const benchId = String(bench);
    const evidence = assessEvidence(this.store, at, this.threshold, { quorum: this.quorum });
    const demand = this.demandOf(benchId);
    const benchActions = [...this.actions.values()].filter((a) => a.bench === benchId);

    // 实际消耗以设备确认流量为准（命令量/阀动作都不能算作已流过）。
    const deliveredConfirmed = benchActions.reduce((s, a) => s + a.flowConfirmed, 0);
    const deliveredByChannel = { main: 0, backup: 0 };
    for (const a of benchActions) {
      deliveredByChannel[a.channel] = (deliveredByChannel[a.channel] ?? 0) + a.flowConfirmed;
    }
    const remaining = Math.max(0, demand - deliveredConfirmed);

    const result = {
      at,
      bench: benchId,
      demand,
      evidence: this.evidenceSummary(evidence),
      headline: evidenceHeadline(evidence),
      deliveredConfirmed,
      deliveredByChannel,
      remaining,
      actions: benchActions.map((a) => this.serializeAction(a)),
      topup: null,
    };

    if (evidence.quorumReady && remaining > 0) {
      // 防护 1：同一台架已有在途（未终值）主箱补差动作时不重复发阀。
      const pendingMain = benchActions.find(
        (a) => a.channel === CHANNEL.MAIN && !TERMINAL_STATUSES.has(a.status),
      );
      // 防护 2：同一证据 epoch 的核对只发一次。
      const epoch = this.evidenceEpoch(evidence);
      const key = reconcileKey(benchId, epoch);
      if (pendingMain) {
        result.topup = {
          skipped: 'pending-main-action-exists',
          actionId: pendingMain.id,
          amount: pendingMain.authorized,
          reconcileKey: key,
        };
        this.audit('recheck-topup-skipped-pending', { bench: benchId, existing: pendingMain.id, at });
      } else if (this.reconciledKeys.has(key)) {
        result.topup = { skipped: 'already-reconciled', reconcileKey: key };
        this.audit('recheck-topup-skipped-reconciled', { bench: benchId, key, at });
      } else {
        const mainId = `main-${benchId}-${++this.mainSeq}`;
        const action = this.createDispense({
          actionId: mainId,
          bench: benchId,
          channel: CHANNEL.MAIN,
          amount: remaining,
          at,
          reason: 'restore-main-reconcile-topup',
        });
        action.reconcileKey = key;
        this.reconciledKeys.add(key);
        result.topup = {
          actionId: mainId,
          channel: CHANNEL.MAIN,
          amount: remaining,
          alreadyDelivered: deliveredConfirmed, // 已用的量不会第二次发送
          reconcileKey: key,
          status: action.status,
        };
        this.audit('recheck-main-topup', {
          bench: benchId,
          actionId: mainId,
          amount: remaining,
          alreadyDelivered: deliveredConfirmed,
          reconcileKey: key,
          at,
        });
      }
    } else if (!evidence.quorumReady) {
      result.topup = null;
      result.blockedReason = evidence.reason;
      this.audit('recheck-main-not-ready', { bench: benchId, reason: evidence.reason, at });
    }

    this.refreshRevokeState(at);
    return result;
  }

  // 撤销备用预留计划（对应脚本 release 事件）。默认要求动作终值已知且主箱已恢复核对。
  releaseBackup(actionId, at = this.now, { force = false } = {}) {
    this.setClock(at);
    const id = String(actionId);
    const action = this.actions.get(id);
    if (!action) throw new Error(`未知备用动作：${actionId}`);
    if (action.channel !== CHANNEL.BACKUP) {
      throw new Error(`动作 ${actionId} 不是备用桶动作，不能释放备用计划`);
    }
    if (action.status === ACTION_STATUS.RELEASED) {
      return { action: this.serializeAction(action), duplicate: true };
    }
    if (!force && action.status !== ACTION_STATUS.SETTLED) {
      const err = new Error(
        `备用动作 ${id} 尚无终值（状态 ${action.status}，实流 ${action.flowConfirmed}/${action.authorized}），` +
          `须先按实际消耗核对再撤销，不能把在途额度直接让给另一台`,
      );
      err.code = 'BACKUP_NOT_TERMINAL';
      throw err;
    }
    this.ledger.release(id, at, { force });
    action.status = ACTION_STATUS.RELEASED;
    action.releasedAt = at;
    this.audit('backup-plan-released', {
      actionId: id,
      bench: action.bench,
      authorized: action.authorized,
      flowConfirmed: action.flowConfirmed,
      forced: force,
      at,
    });
    this.refreshRevokeState(at);
    return { action: this.serializeAction(action), duplicate: false };
  }

  // ---------- 备用计划可撤销性 ----------

  // 计算“现在是否可以撤销备用计划”：
  //  a) 主箱有新鲜的独立证据 quorum 达标；
  //  b) 所有未释放的备用动作都已有终值（settled），不存在未知实流的在途动作；
  //  c) 各台架需求已按实耗核对：缺口为 0 或已发出主箱补差动作。
  evaluateRevocability(at = this.now) {
    const evidence = assessEvidence(this.store, at, this.threshold, { quorum: this.quorum });
    const blockers = [];
    if (!evidence.quorumReady) {
      blockers.push(`主箱尚未取得 ${this.quorum} 个同时有效独立测点的达标证据（${evidence.reason}）`);
    }
    const openBackups = [...this.actions.values()].filter(
      (a) => a.channel === CHANNEL.BACKUP && a.status !== ACTION_STATUS.RELEASED && a.status !== ACTION_STATUS.CANCELLED,
    );
    for (const a of openBackups) {
      if (a.status !== ACTION_STATUS.SETTLED) {
        blockers.push(`备用动作 ${a.id} 尚无终值（${a.status}，实流 ${a.flowConfirmed}/${a.authorized}）`);
      }
    }
    // 台架缺口核对只针对“持有/曾持有备用计划”的台架；
    // 从未获得备用额度的台架（如脚本中的 two）其缺口在值班总览中单独可见，
    // 不构成撤销另一笔备用预留的阻塞。
    const involvedBenches = new Set(
      [...this.actions.values()]
        .filter((a) => a.channel === CHANNEL.BACKUP)
        .map((a) => a.bench),
    );
    for (const benchId of involvedBenches) {
      const benchActions = [...this.actions.values()].filter((a) => a.bench === benchId);
      const delivered = benchActions.reduce((s, a) => s + a.flowConfirmed, 0);
      const remaining = Math.max(0, this.demandOf(benchId) - delivered);
      if (remaining > 0) {
        const hasTopup = benchActions.some(
          (a) => a.channel === CHANNEL.MAIN && !TERMINAL_STATUSES.has(a.status),
        );
        if (!hasTopup) {
          blockers.push(`台架 ${benchId} 仍有 ${remaining} 单位缺口且未发出主箱补差，不能撤销其备用计划`);
        }
      }
    }
    return {
      at,
      revocable: blockers.length === 0,
      blockers,
      evidence: this.evidenceSummary(evidence),
      openBackupActions: openBackups.map((a) => a.id),
    };
  }

  refreshRevokeState(at) {
    const state = this.evaluateRevocability(at);
    if (state.revocable) {
      if (this.backupPlan.since == null) this.backupPlan.since = at;
      this.backupPlan.revocable = true;
      this.backupPlan.at = at;
      this.backupPlan.reasons = [];
      this.backupPlan.blockers = [];
    } else {
      // 一旦条件破坏（如新的在途动作），撤销窗口关闭；记录最早满足时刻供报告。
      this.backupPlan.revocable = false;
      this.backupPlan.blockers = state.blockers;
      this.backupPlan.at = at;
    }
    this.backupPlan.earliestRevokeAt = this.backupPlan.since;
    return this.backupPlan;
  }

  // ---------- 快照与序列化 ----------

  evidenceEpoch(evidence) {
    const ids = evidence.points.map((p) => p.primaryObsId).sort();
    return `${evidence.at}:${evidence.verdict}:${ids.join('|')}`;
  }

  evidenceSummary(evidence) {
    return {
      at: evidence.at,
      threshold: evidence.threshold,
      quorum: evidence.quorum,
      verdict: evidence.verdict,
      reason: evidence.reason,
      conflict: evidence.conflict,
      mainCapability: evidence.mainCapability,
      quorumReady: evidence.quorumReady,
      independentPointCount: evidence.independentPointCount,
      abovePoints: evidence.abovePoints,
      belowPoints: evidence.belowPoints,
      reviewPoints: evidence.reviewPoints,
      points: evidence.points.map((p) => ({
        pointId: p.pointId,
        kind: p.kind,
        verdict: p.verdict,
        basis: p.basis,
        relayCount: p.relayCount,
        duplicateCopies: p.duplicateCopies.map((d) => ({ obsId: d.obsId, gateway: d.gateway, reportId: d.reportId })),
        conflictingWithinPoint: p.conflictingWithinPoint.map((d) => ({ obsId: d.obsId, payload: d.payload })),
        relays: p.relays,
      })),
    };
  }

  serializeAction(a) {
    return {
      id: a.id,
      bench: a.bench,
      channel: a.channel,
      status: a.status,
      authorized: a.authorized,
      flowConfirmed: a.flowConfirmed,
      receiptCount: a.receiptCount,
      valveOpens: a.valveOpens,
      commandId: a.commandId,
      reason: a.reason,
      createdAt: a.createdAt,
      commandedAt: a.commandedAt,
      actuatedAt: a.actuatedAt,
      settledAt: a.settledAt,
      releasedAt: a.releasedAt,
      reconcileKey: a.reconcileKey,
      receipts: [...a.receipts],
    };
  }

  // 值班员视图：实际供液、两台架各自可保证额度、备用计划何时可撤销。
  snapshot(at = this.now) {
    const evidence = assessEvidence(this.store, at, this.threshold, { quorum: this.quorum });
    const ledgerSnap = this.ledger.snapshot();

    const benches = {};
    for (const benchId of this.demands.keys()) {
      const actions = [...this.actions.values()].filter((a) => a.bench === benchId);
      const confirmed = { main: 0, backup: 0 };
      const commanded = { main: 0, backup: 0 };
      const guaranteedBackup = actions
        .filter((a) => a.channel === CHANNEL.BACKUP)
        .reduce((s, a) => s + a.authorized, 0);
      for (const a of actions) {
        confirmed[a.channel] += a.flowConfirmed;
        // 已命令/已动作但尚未经回执确认的量，单独列示，绝不能算作实际供液。
        if (a.status !== ACTION_STATUS.SETTLED && a.status !== ACTION_STATUS.RELEASED) {
          commanded[a.channel] += Math.max(0, a.authorized - a.flowConfirmed);
        }
      }
      const demand = this.demandOf(benchId);
      const totalConfirmed = confirmed.main + confirmed.backup;
      benches[benchId] = {
        demand,
        guaranteedFromBackup: guaranteedBackup, // 该台架历史获得的备用保证额度
        actuallyFlowed: { ...confirmed, total: totalConfirmed },
        pendingNotConfirmed: { ...commanded }, // 已发命令/阀动作但无终值确认的量
        remainingNeed: Math.max(0, demand - totalConfirmed),
        actions: actions.map((a) => this.serializeAction(a)),
        decisions: this.decisions.filter((d) => d.bench === benchId),
      };
    }

    const revoke = this.evaluateRevocability(at);
    return {
      at,
      threshold: this.threshold,
      quorum: this.quorum,
      evidence: this.evidenceSummary(evidence),
      headline: evidenceHeadline(evidence),
      reserve: ledgerSnap,
      pump: this.pump.snapshot(),
      benches,
      backupPlan: {
        revocable: revoke.revocable,
        earliestRevokeAt: this.backupPlan.earliestRevokeAt,
        revoked: [...this.actions.values()].some(
          (a) => a.channel === CHANNEL.BACKUP && a.status === ACTION_STATUS.RELEASED,
        ),
        blockers: revoke.blockers,
      },
      actions: [...this.actions.values()].map((a) => this.serializeAction(a)),
      audit: [...this.log],
    };
  }
}

export { VERDICT, ACTION_STATUS, CHANNEL };
