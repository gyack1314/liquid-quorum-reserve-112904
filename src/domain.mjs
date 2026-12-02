// 合成水箱边缘供液 —— 领域常量与纯函数
// 所有水量、阈值、时刻均为合成整数；时刻轴为离散 tick，有效时段一律半开 [from, to)。

export const VERDICT = Object.freeze({
  ABOVE: 'above', // 证据表明水位达到（或超过）运行阈值
  BELOW: 'below', // 证据表明水位低于运行阈值
  REVIEW: 'review', // 区间跨阈值 / 独立证据冲突 / 证据不足，仍需复核
  UNKNOWN: 'unknown', // 没有当前有效读数（链路断开或全部过期）
});

export const POINT_KIND = Object.freeze({
  ELECTRONIC: 'electronic', // 电子探头（可被多台网关转抄）
  FLOAT: 'float', // 机械浮子（偶尔只报告区间）
});

// 放液动作生命周期。三个必须区分的阶段：
//   commanded —— 申请/命令已发往设备（请求已发）
//   actuated  —— 现场实体阀回报已动作
//   flowing   —— 已有经回执身份确认的实际流量
//   settled   —— 已有终值（实际量结清或达到授权额）
//   released  —— 备用预留计划被撤销/释放
export const ACTION_STATUS = Object.freeze({
  CREATED: 'created',
  COMMANDED: 'commanded',
  ACTUATED: 'actuated',
  FLOWING: 'flowing',
  SETTLED: 'settled',
  RELEASED: 'released',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

export const CHANNEL = Object.freeze({
  MAIN: 'main', // 主合成水箱
  BACKUP: 'backup', // 本地备用桶（独立额度）
});

// 单个区间报告对阈值的判定。阈值相等视为“达到”。
// [lo, hi] 为闭区间语义的合成整数范围；只要区间内存在低于阈值的可能，就不能直接判达标。
export function classifyRange(range, threshold) {
  const [lo, hi] = range;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
    return VERDICT.REVIEW;
  }
  if (lo >= threshold) return VERDICT.ABOVE; // 整个区间都在阈值之上（含等于）
  if (hi < threshold) return VERDICT.BELOW; // 整个区间都在阈值之下
  return VERDICT.REVIEW; // 区间横跨阈值（或端点恰好压在阈值上但低端更低）
}

// 单点读数对阈值的判定：恰好等于阈值即“达到运行阈值”。
export function classifyValue(value, threshold) {
  if (!Number.isFinite(value)) return VERDICT.REVIEW;
  return value >= threshold ? VERDICT.ABOVE : VERDICT.BELOW;
}

// 半开有效时段判定：[validFrom, validTo)。validTo 缺省表示一直有效。
export function isActiveAt(obs, t) {
  const from = obs.validFrom ?? -Infinity;
  const to = obs.validTo ?? Infinity;
  return t >= from && t < to;
}

export function observationWindowStatus(obs, t) {
  const from = obs.validFrom ?? -Infinity;
  const to = obs.validTo ?? Infinity;
  if (t < from) return 'future';
  if (t >= to) return 'expired';
  return 'valid';
}

export function sumAmounts(records) {
  return records.reduce((acc, r) => acc + (Number(r.amount) || 0), 0);
}

export function clampInt(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

// 稳定的动作/请求键，保证同一笔核对不会重复派发。
export function reconcileKey(bench, evidenceEpoch) {
  return `reconcile:${bench}:${evidenceEpoch}`;
}

export function fmtTick(t) {
  return `t=${t}`;
}
