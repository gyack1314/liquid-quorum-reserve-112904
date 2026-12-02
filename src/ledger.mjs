// 本地备用桶的独立额度台账。
//
// 额度（quota）与设备实流（flow）分开记账：
//   - capacity 是“独立备用额度”总量（场景中的 reserve，合成整数）；
//   - 一笔备用放液授权在动作尚无终值时，按 authorized 全额冻结（保守预留），
//     因此第二台台架不能把这笔在途额度算作自己的保证；
//   - 动作结清后冻结额转为实际消耗 confirmed；释放预留计划后，未用额度回到可分配池；
//   - “普通备用预留未释放前不可让另一笔使用”由 held() 统一保证。

export class ReserveLedger {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 0) {
      throw new Error('ReserveLedger capacity 必须是非负整数');
    }
    this.capacity = capacity;
    // actionId -> { actionId, bench, authorized, confirmed, status }
    this.entries = new Map();
    this.history = [];
  }

  // 登记一笔备用授权（动作创建时）。超额直接拒绝，调用方据此只派发有额度支持的部分。
  reserve({ actionId, bench, amount, at = 0 }) {
    if (this.entries.has(actionId)) {
      return this.entries.get(actionId); // 同一动作幂等
    }
    const available = this.available(at);
    if (amount > available) {
      const err = new Error(
        `备用额度不足：${actionId} 申请冻结 ${amount}，当前可分配 ${available}（总额 ${this.capacity}）`,
      );
      err.code = 'RESERVE_QUOTA_EXCEEDED';
      err.available = available;
      throw err;
    }
    const entry = {
      actionId: String(actionId),
      bench: String(bench),
      authorized: amount,
      confirmed: 0,
      status: 'reserved', // reserved -> settled -> released / cancelled
      reservedAt: at,
      settledAt: null,
      releasedAt: null,
    };
    this.entries.set(entry.actionId, entry);
    this.history.push({ at, kind: 'reserve', actionId: entry.actionId, bench: entry.bench, amount });
    return entry;
  }

  get(actionId) {
    return this.entries.get(String(actionId)) ?? null;
  }

  // 记录经回执身份确认的实流量（去重由引擎负责，这里只累加唯一回执）。
  recordFlow(actionId, amount, at = 0) {
    const entry = this.entries.get(String(actionId));
    if (!entry) throw new Error(`台账中没有备用动作 ${actionId}`);
    entry.confirmed += amount;
    this.history.push({ at, kind: 'flow', actionId: entry.actionId, amount, confirmed: entry.confirmed });
    return entry;
  }

  // 终值到达：实际量已知。结清时把冻结口径从 authorized 收敛到 confirmed。
  settle(actionId, at = 0) {
    const entry = this.entries.get(String(actionId));
    if (!entry) throw new Error(`台账中没有备用动作 ${actionId}`);
    if (entry.status === 'reserved') {
      entry.status = 'settled';
      entry.settledAt = at;
      this.history.push({ at, kind: 'settle', actionId: entry.actionId, confirmed: entry.confirmed });
    }
    return entry;
  }

  // 撤销/释放备用计划。只有结清（终值已知）后释放才是核对过的释放；
  // force 仅用于明确的管理员取消（会把在途授权一并作废，不计实流）。
  release(actionId, at = 0, { force = false } = {}) {
    const entry = this.entries.get(String(actionId));
    if (!entry) throw new Error(`台账中没有备用动作 ${actionId}`);
    if (entry.status === 'released') return entry; // 幂等
    if (entry.status === 'reserved' && !force) {
      const err = new Error(
        `备用动作 ${actionId} 尚无终值（已确认实流 ${entry.confirmed}/${entry.authorized}），不能直接释放额度`,
      );
      err.code = 'RESERVE_NOT_SETTLED';
      throw err;
    }
    entry.status = 'released';
    entry.releasedAt = at;
    this.history.push({
      at,
      kind: 'release',
      actionId: entry.actionId,
      bench: entry.bench,
      authorized: entry.authorized,
      confirmed: entry.confirmed,
      forced: force,
    });
    return entry;
  }

  // 当前仍被占用、不能分给新申请的额度。
  //  - reserved（无终值）：按授权额全额保守冻结；
  //  - settled 但未 release：实际消耗仍占着桶量/保证额度，差额已可视为待释放；
  //    为遵守“未释放前不可让另一笔使用”，settled 未释放仍按 authorized 占位最保守？
  //    这里采用：settled 后占位 = max(confirmed, 0)，因为终值已知、未用部分确属空闲，
  //    但该笔计划本身仍未撤销——能否分配给“另一台”由引擎的计划撤销策略决定。
  //    为严格贴合题面“普通备用预留未释放前不可让另一笔使用”，
  //    对任何未 released 的条目一律按 authorized 冻结。
  held() {
    let total = 0;
    const byBench = new Map();
    for (const entry of this.entries.values()) {
      if (entry.status === 'released' || entry.status === 'cancelled') continue;
      const hold = entry.authorized; // 保守：终值前全额；结清未释放也仍占授权额
      total += hold;
      byBench.set(entry.bench, (byBench.get(entry.bench) ?? 0) + hold);
    }
    return { total, byBench };
  }

  available() {
    return this.capacity - this.held().total;
  }

  // 物理桶已由设备确认流出的总量（与额度冻结口径无关）。
  confirmedOutflow() {
    let total = 0;
    for (const e of this.entries.values()) total += e.confirmed;
    return total;
  }

  // 某台架已获得的备用保证额度（按授权，含已释放的历史）。
  guaranteedByBench() {
    const map = new Map();
    for (const e of this.entries.values()) {
      map.set(e.bench, (map.get(e.bench) ?? 0) + e.authorized);
    }
    return map;
  }

  snapshot() {
    const held = this.held();
    return {
      capacity: this.capacity,
      held: held.total,
      heldByBench: Object.fromEntries(held.byBench),
      available: this.capacity - held.total,
      confirmedOutflow: this.confirmedOutflow(),
      entries: [...this.entries.values()].map((e) => ({ ...e })),
    };
  }
}

// 给定台架需求与当前可分配额度，计算“有独立备用额度支持的派发部分”。
// 未知水量/证据不足时，调用方只应派发该部分，并显式给出剩余需求。
export function allocateBackupForDemand(demand, availableQuota) {
  const granted = Math.max(0, Math.min(Math.trunc(demand), Math.trunc(availableQuota)));
  return {
    granted,
    uncovered: Math.max(0, demand - granted),
    fullyCovered: granted >= demand,
  };
}
