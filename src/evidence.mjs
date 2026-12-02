// 证据层：把当前有效的观测整理成“每个物理测点的状态”，再做独立测点核定。
//
// 核心约束：
//  1. chain 相同的网关转抄只算一个物理测点；
//  2. 区间报告可能只给出 [lo, hi]，跨阈值时状态只能是 review；
//  3. 两个真正独立的测点结论相抵触时，整体判为 conflict/review，
//     绝不按报文到达/数组顺序挑选其中一条；
//  4. 主箱短时能力默认要求 >= quorum 个“同时有效且一致达标”的独立测点。

import {
  VERDICT,
  classifyRange,
  classifyValue,
  observationWindowStatus,
} from './domain.mjs';
import { sameReading } from './ingest.mjs';

// 为单个物理测点在时刻 t 生成证据卡。
// 同一测点多条有效报文时：最新 at 的优先；同刻点值优先于区间（点测更具体）。
// 较早/较粗的报告被更新的具体读数取代，属于正常的新鲜度覆盖，不算测点间冲突；
// 只有“同一时刻、同等具体程度、载荷却不同”的报文才构成同测点矛盾（设备异常，需复核）。
function specificityRank(obs) {
  return obs.value != null ? 2 : obs.range ? 1 : 0;
}

export function assessPoint(pointId, observations, t, threshold, kindFallback = 'unknown') {
  const active = observations; // 已由 store.activeAt 过滤
  if (active.length === 0) {
    return { pointId, kind: kindFallback, verdict: VERDICT.UNKNOWN, basis: null, relays: [], observations: [] };
  }

  const sorted = [...active].sort((a, b) => {
    // 1) 具体度：实时点值 > 区间报告
    if (specificityRank(a) !== specificityRank(b)) return specificityRank(a) - specificityRank(b);
    // 2) 同具体度：原始测点本体（reportId 即 pointId，如 E）优先于 chain 转抄报文（如 copy）
    const rootA = a.reportId === a.pointId ? 1 : 0;
    const rootB = b.reportId === b.pointId ? 1 : 0;
    if (rootA !== rootB) return rootA - rootB;
    // 3) 时刻较新者优先
    if (a.at !== b.at) return a.at - b.at;
    return 0;
  });
  const primary = sorted[sorted.length - 1];

  let verdict;
  let basis;
  if (primary.value != null) {
    verdict = classifyValue(primary.value, threshold);
    basis = { kind: 'point', value: primary.value, threshold, at: primary.at, obsId: primary.obsId };
  } else if (primary.range) {
    verdict = classifyRange(primary.range, threshold);
    basis = { kind: 'range', range: [...primary.range], threshold, at: primary.at, obsId: primary.obsId };
  } else {
    verdict = VERDICT.REVIEW;
    basis = { kind: 'unknown', obsId: primary.obsId };
  }

  const pointKind = primary.kind !== 'unknown'
    ? primary.kind
    : (active.find((o) => o.kind && o.kind !== 'unknown')?.kind ?? kindFallback);

  // 折叠网关转抄：与主报文载荷等价的其他有效报文属于同一份读数的多路径转抄。
  const relays = [];
  const duplicateCopies = [];
  const priorReports = [];
  const simultaneousContradictions = [];
  for (const obs of active) {
    const windowStatus = observationWindowStatus(obs, t);
    const relay = {
      obsId: obs.obsId,
      reportId: obs.reportId,
      gateway: obs.gateway,
      chain: obs.chain,
      at: obs.at,
      valid: obs.validFrom === -Infinity ? null : [obs.validFrom, obs.validTo === Infinity ? null : obs.validTo],
      status: windowStatus,
      payload: obs.value != null ? { value: obs.value } : obs.range ? { range: [...obs.range] } : null,
    };
    relays.push(relay);
    if (obs === primary) continue;
    if (sameReading(obs, primary)) {
      duplicateCopies.push(relay);
    } else if (obs.at === primary.at && specificityRank(obs) === specificityRank(primary)) {
      simultaneousContradictions.push(relay);
    } else {
      priorReports.push(relay);
    }
  }

  return {
    pointId,
    kind: pointKind,
    verdict,
    basis,
    primaryObsId: primary.obsId,
    // 同一物理测点内的转抄副本数量（一致读数仍只计一份证据）
    relayCount: active.length,
    duplicateCopies,
    priorReports, // 被更新/更具体读数覆盖的较早报告（透明保留，不阻断 quorum）
    conflictingWithinPoint: simultaneousContradictions, // 同时同精度却矛盾
    relays,
    observations: active.map((o) => o.obsId),
  };
}

// 汇总时刻 t 的全部证据。order 无关：输出只取决于观测集合与阈值。
export function assessEvidence(store, t, threshold, options = {}) {
  const quorum = Number.isInteger(options.quorum) ? options.quorum : 2;
  const groups = store.groupByPoint(t);
  const points = [];
  for (const [pointId, obs] of groups) {
    const kindFallback = store.pointKind?.get?.(pointId) ?? 'unknown';
    points.push(assessPoint(pointId, obs, t, threshold, kindFallback));
  }
  // 固定排序，保证报告/测试稳定（与接收顺序无关）。
  points.sort((a, b) => (a.pointId < b.pointId ? -1 : a.pointId > b.pointId ? 1 : 0));

  const decisive = points.filter((p) => p.verdict === VERDICT.ABOVE || p.verdict === VERDICT.BELOW);
  const above = decisive.filter((p) => p.verdict === VERDICT.ABOVE);
  const below = decisive.filter((p) => p.verdict === VERDICT.BELOW);
  const reviewPoints = points.filter((p) => p.verdict === VERDICT.REVIEW);
  const unknownPoints = points.filter((p) => p.verdict === VERDICT.UNKNOWN);

  let verdict;
  let reason;
  let conflict = null;

  if (points.length === 0) {
    verdict = VERDICT.UNKNOWN;
    reason = 'no-valid-observation'; // 远端读数断开 / 全部不在有效时段
  } else if (above.length > 0 && below.length > 0) {
    // 两种真正独立的读数相抵触：不能按接收次序挑一条。
    verdict = VERDICT.REVIEW;
    reason = 'independent-conflict';
    conflict = {
      above: above.map((p) => p.pointId),
      below: below.map((p) => p.pointId),
    };
  } else if (reviewPoints.length > 0 && (above.length > 0 || below.length > 0)) {
    verdict = VERDICT.REVIEW;
    reason = 'interval-or-review-point-present';
  } else if (reviewPoints.length > 0) {
    verdict = VERDICT.REVIEW;
    reason = 'interval-straddles-threshold';
  } else if (above.length > 0) {
    verdict = VERDICT.ABOVE;
    reason = 'all-independent-readings-above-threshold';
  } else if (below.length > 0) {
    verdict = VERDICT.BELOW;
    reason = 'all-independent-readings-below-threshold';
  } else {
    verdict = VERDICT.UNKNOWN;
    reason = 'no-decisive-reading';
  }

  // 主箱短时能力：在证据结论之上叠加独立测点 quorum 政策。
  // 冲突/复核/低于阈值一律不具备主箱放行条件；达标但独立点数不足也只能记为“未核定”。
  const independentAbove = above;
  const quorumReady =
    verdict === VERDICT.ABOVE &&
    independentAbove.length >= quorum &&
    independentAbove.every((p) => p.conflictingWithinPoint.length === 0);

  let mainCapability;
  if (verdict === VERDICT.ABOVE && quorumReady) {
    mainCapability = 'ready'; // 新鲜、同时有效、>=quorum 个独立测点一致达标
  } else if (verdict === VERDICT.BELOW) {
    mainCapability = 'below';
  } else if (verdict === VERDICT.REVIEW) {
    mainCapability = 'review';
  } else {
    mainCapability = 'unverified';
  }

  return {
    at: t,
    threshold,
    quorum,
    verdict,
    reason,
    conflict,
    mainCapability,
    quorumReady,
    independentPointCount: points.length,
    decisiveCount: decisive.length,
    abovePoints: above.map((p) => p.pointId),
    belowPoints: below.map((p) => p.pointId),
    reviewPoints: reviewPoints.map((p) => p.pointId),
    unknownPoints: unknownPoints.map((p) => p.pointId),
    points,
  };
}

// 便于报告使用的中文结论。
export function evidenceHeadline(evidence) {
  switch (evidence.mainCapability) {
    case 'ready':
      return `主箱达标：${evidence.abovePoints.join('、')} 等 ${evidence.abovePoints.length} 个独立测点同时有效且达到阈值 ${evidence.threshold}`;
    case 'below':
      return `主箱低于阈值：${evidence.belowPoints.join('、')} 报告水位 < ${evidence.threshold}`;
    case 'review':
      if (evidence.reason === 'independent-conflict') {
        return `独立读数冲突，需复核：达标侧 ${evidence.conflict.above.join('、')}，低于侧 ${evidence.conflict.below.join('、')}（不按接收次序取舍）`;
      }
      return `证据仍需复核（${evidence.reason}）：${evidence.reviewPoints.join('、') || '区间跨阈值'}`;
    case 'unverified':
      if (evidence.verdict === VERDICT.ABOVE) {
        return `仅有 ${evidence.abovePoints.join('、')} 单个独立测点达标，未达 ${evidence.quorum} 点独立核定，主箱短时能力未确认`;
      }
      return '当前没有可用的有效读数，主箱能力未知';
    default:
      return '证据状态未知';
  }
}
