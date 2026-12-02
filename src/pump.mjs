// 本地模拟泵 / 阀组设备。
//
// 这是一个进程内的“本地设备”，边缘引擎对每笔放液动作调用 command()，
// 设备侧严格区分三个事实：
//   1. 命令已接收（request sent）—— command() 返回命令回执；
//   2. 现场阀已动作（actuated）—— confirmActuation()/反馈回调给出 act 回执；
//   3. 确实流过的量（flow）—— reportFlow() 给出带回执身份的增量。
// 同一 actionId 重复 command 不会第二次开阀（valveOpens 始终为 1）。
// 流量回执身份由调用方/脚本提供；泵不做去重（去重在边缘台账，便于审计重复投递）。

import { ACTION_STATUS, CHANNEL } from './domain.mjs';

export class LocalSimPump {
  constructor({ name = 'local-sim-pump', clock = () => 0 } = {}) {
    this.name = name;
    this.clock = clock;
    this.actions = new Map(); // actionId -> pump-side device state
    this.commandLog = [];
    this.feedbackListeners = new Set();
    // 脚本化的待发反馈队列：actionId -> 消息数组（如 controls.nextIncrement）
    this.scriptedQueue = new Map();
    this.faults = new Set(); // 测试用故障开关，如 'act-lost'
  }

  onFeedback(fn) {
    this.feedbackListeners.add(fn);
    return () => this.feedbackListeners.delete(fn);
  }

  emitFeedback(message) {
    for (const fn of this.feedbackListeners) {
      try {
        fn(message);
      } catch {
        // 监听者异常不应影响设备模拟
      }
    }
  }

  // 登记一笔放液命令。重复命令幂等：返回原命令，绝不重复开阀。
  command({ actionId, bench, channel = CHANNEL.BACKUP, amount, at }) {
    const id = String(actionId);
    const existing = this.actions.get(id);
    if (existing) {
      this.commandLog.push({
        at: at ?? this.clock(),
        actionId: id,
        kind: 'command-duplicate-suppressed',
        valveOpens: existing.valveOpens,
      });
      return { ok: true, actionId: id, duplicate: true, valveOpens: existing.valveOpens, commandId: existing.commandId };
    }
    const commandId = `cmd-${id}-${this.commandLog.length + 1}`;
    const deviceAction = {
      actionId: id,
      bench: String(bench ?? ''),
      channel,
      requestedAmount: amount,
      commandId,
      status: ACTION_STATUS.COMMANDED,
      commandedAt: at ?? this.clock(),
      valveOpens: 0, // 命令本身不等于阀已动作
      actReceipt: null,
      flowReceipts: [],
    };
    this.actions.set(id, deviceAction);
    this.commandLog.push({
      at: deviceAction.commandedAt,
      actionId: id,
      kind: 'command-sent',
      commandId,
      channel,
      amount,
    });
    return { ok: true, actionId: id, duplicate: false, commandId, valveOpens: 0 };
  }

  // 模拟现场阀动作回执。真实设备中这是异步上报；测试/回放可直接调用。
  confirmActuation(actionId, { at } = {}) {
    const a = this.actions.get(String(actionId));
    if (!a) throw new Error(`模拟泵：未知动作 ${actionId}`);
    if (a.valveOpens === 0) {
      a.valveOpens = 1; // 实体阀对该动作只动作一次
      a.status = ACTION_STATUS.ACTUATED;
      a.actReceipt = { at: at ?? this.clock(), receipt: `act-${a.actionId}` };
      this.emitFeedback({ type: 'act', actionId: a.actionId, at: a.actReceipt.at, receiptId: a.actReceipt.receipt });
    }
    return { ok: true, actionId: a.actionId, valveOpens: a.valveOpens, actReceipt: a.actReceipt };
  }

  // 模拟一条流量增量回执（带身份）。相同 receiptId 的重复投递由边缘层去重。
  reportFlow(actionId, amount, receiptId, { at } = {}) {
    const a = this.actions.get(String(actionId));
    if (!a) throw new Error(`模拟泵：未知动作 ${actionId}`);
    const msg = {
      type: 'flow',
      actionId: a.actionId,
      amount: Number(amount),
      receiptId: String(receiptId),
      at: at ?? this.clock(),
    };
    a.flowReceipts.push(msg);
    if (a.status === ACTION_STATUS.COMMANDED) a.status = ACTION_STATUS.ACTUATED;
    a.status = ACTION_STATUS.FLOWING;
    this.emitFeedback(msg);
    return msg;
  }

  // 装入脚本化反馈（例如场景 controls.nextIncrement）。
  queueFeedback(actionId, message) {
    const id = String(actionId);
    if (!this.scriptedQueue.has(id)) this.scriptedQueue.set(id, []);
    this.scriptedQueue.get(id).push(message);
  }

  // 取出并返回某动作当前排队的脚本反馈（通常在核对时“向泵索取下一增量”）。
  drainPending(actionId) {
    const q = this.scriptedQueue.get(String(actionId));
    if (!q || q.length === 0) return [];
    return q.splice(0, q.length);
  }

  getAction(actionId) {
    return this.actions.get(String(actionId)) ?? null;
  }

  snapshot() {
    return {
      name: this.name,
      commandCount: this.commandLog.filter((l) => l.kind === 'command-sent').length,
      duplicateCommandsSuppressed: this.commandLog.filter((l) => l.kind === 'command-duplicate-suppressed').length,
      actions: [...this.actions.values()].map((a) => ({
        actionId: a.actionId,
        bench: a.bench,
        channel: a.channel,
        commandId: a.commandId,
        status: a.status,
        valveOpens: a.valveOpens,
        requestedAmount: a.requestedAmount,
        flowReceiptCount: a.flowReceipts.length,
        flowTotal: a.flowReceipts.reduce((s, r) => s + r.amount, 0),
      })),
    };
  }
}
