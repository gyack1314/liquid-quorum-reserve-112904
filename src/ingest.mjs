// 设备接入：载入合成测点/需求场景，把原始报文归一为“带物理测点身份与有效时段”的观测。
//
// 关键身份规则（见 inputs/tank.json 的说明）：
//   chain 指向同一原始测点。两台网关转抄同一电子探头时，即使报文 id 不同，
//   pointId 仍然是 chain（或自身 id），一致的两个值在证据核算中只算一份读数。

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isActiveAt, observationWindowStatus } from './domain.mjs';

export class ScenarioError extends Error {}

// 把 inputs/tank.json 风格的场景对象归一化并做基本校验。
export function normalizeScenario(raw, source = '<scenario>') {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ScenarioError(`${source}：场景 JSON 应为对象`);
  }
  const { threshold, requests, reserve, measurements, events, controls } = raw;

  if (!Number.isInteger(threshold)) {
    throw new ScenarioError(`${source}：threshold 必须是合成整数`);
  }
  if (requests === null || typeof requests !== 'object' || Array.isArray(requests)) {
    throw new ScenarioError(`${source}：requests 必须是 {台架: 需求量} 对象`);
  }
  const demands = new Map();
  for (const [bench, amount] of Object.entries(requests)) {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new ScenarioError(`${source}：requests.${bench} 必须是非负整数`);
    }
    demands.set(bench, amount);
  }
  if (!Number.isInteger(reserve) || reserve < 0) {
    throw new ScenarioError(`${source}：reserve 必须是非负整数（独立备用额度）`);
  }
  if (!Array.isArray(measurements)) {
    throw new ScenarioError(`${source}：measurements 必须是数组`);
  }
  if (!Array.isArray(events)) {
    throw new ScenarioError(`${source}：events 必须是数组`);
  }

  const points = measurements.map((rec, i) => normalizePointReport(rec, i, source));
  // chain 转抄报文自身可能不带 source：继承同一原始测点（chain 指向的根记录）的类型。
  const kindByReportId = new Map(points.map((p) => [p.reportId, p.kind]));
  for (const p of points) {
    if (p.kind === 'unknown' && p.chain) {
      const rootKind = kindByReportId.get(p.chain);
      if (rootKind && rootKind !== 'unknown') p.kind = rootKind;
    }
  }
  const eventScript = events.map((tuple, i) => normalizeEvent(tuple, i, source));
  const control = normalizeControls(controls ?? {}, source);

  return {
    source,
    threshold,
    demands,
    reserveCapacity: reserve,
    points,
    eventScript,
    controls: control,
    raw,
  };
}

export async function loadScenario(path) {
  const abs = resolve(path);
  let text;
  try {
    text = await readFile(abs, 'utf8');
  } catch (error) {
    throw new ScenarioError(`${path}：无法读取场景文件（${error.message}）`, { cause: error });
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ScenarioError(`${path}：JSON 解析失败（${error.message}）`, { cause: error });
  }
  return normalizeScenario(raw, path);
}

// 一条测点区间报告 -> Observation。
// 原始记录 id 是“报文/报告 id”；pointId 才是物理测点身份。
export function normalizePointReport(rec, index, source) {
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) {
    throw new ScenarioError(`${source}：measurements[${index}] 必须是对象`);
  }
  const reportId = String(rec.id ?? `m${index}`);
  const pointId = String(rec.chain ?? rec.id ?? `point-${index}`);
  const kind = rec.source === 'float' ? 'float' : rec.source === 'electronic' ? 'electronic' : 'unknown';
  if (!Array.isArray(rec.range) || rec.range.length !== 2 || rec.range.some((v) => !Number.isFinite(Number(v)))) {
    throw new ScenarioError(`${source}：measurements[${index}](${reportId}) 需要 [lo, hi] 区间`);
  }
  const range = [Number(rec.range[0]), Number(rec.range[1])];
  if (!Array.isArray(rec.valid) || rec.valid.length !== 2 || rec.valid.some((v) => !Number.isFinite(Number(v)))) {
    throw new ScenarioError(`${source}：measurements[${index}](${reportId}) 需要 [from, to) 有效时段`);
  }
  const [validFrom, validTo] = rec.valid.map(Number);
  if (validTo <= validFrom) {
    throw new ScenarioError(`${source}：measurements[${index}](${reportId}) 有效时段应为半开区间且 to>from`);
  }
  return {
    obsId: `report:${reportId}`,
    reportId,
    pointId, // 同一 chain 的转抄报文共享此身份
    chain: rec.chain ? String(rec.chain) : null,
    gateway: rec.gateway ? String(rec.gateway) : null,
    kind,
    range,
    value: null,
    at: Number.isInteger(rec.at) ? rec.at : validFrom,
    validFrom,
    validTo,
    origin: 'point-report',
    rawStatus: typeof rec.status === 'string' ? rec.status : null,
  };
}

// 实时 read 事件 -> 单点观测（比区间报告更具体，裁决时优先）。
export function makePointRead({ pointId, value, at, gateway = null, ttl = null }) {
  if (!Number.isFinite(Number(value))) throw new ScenarioError('read 观测需要数值 value');
  const t = Number.isInteger(at) ? at : 0;
  return {
    obsId: `read:${pointId}:${t}:${value}`,
    reportId: `read-${pointId}-${t}`,
    pointId: String(pointId),
    chain: null,
    gateway: gateway ?? null,
    kind: 'unknown', // 由测点注册表补齐 kind；未知时裁决按数据处理
    range: null,
    value: Number(value),
    at: t,
    validFrom: t,
    validTo: ttl == null ? Infinity : t + Number(ttl),
    origin: 'live-read',
    rawStatus: null,
  };
}

const EVENT_TYPES = new Set(['ask', 'reserve', 'act', 'flow', 'read', 'recheck', 'release']);

export function normalizeEvent(tuple, index, source) {
  if (!Array.isArray(tuple) || tuple.length === 0) {
    throw new ScenarioError(`${source}：events[${index}] 必须是非空数组`);
  }
  const type = String(tuple[0]);
  if (!EVENT_TYPES.has(type)) {
    throw new ScenarioError(`${source}：events[${index}] 的事件类型 ${type} 不受支持`);
  }
  const base = { index, type, raw: tuple };
  switch (type) {
    case 'ask': {
      // ["ask", bench, at] —— 第三个数字是申请到达时刻（需求量取自 requests）。
      const bench = String(tuple[1]);
      const at = Number(tuple[2]);
      if (!Number.isInteger(at)) throw new ScenarioError(`${source}：events[${index}] ask 需要到达时刻 at`);
      return { ...base, bench, at };
    }
    case 'reserve': {
      // ["reserve", actionId, bench, amount] —— 边缘决策创建的备用放液授权。
      const [, actionId, bench, amount] = tuple;
      if (actionId == null || bench == null || !Number.isInteger(Number(amount)) || Number(amount) < 0) {
        throw new ScenarioError(`${source}：events[${index}] reserve 需要 (actionId, bench, amount)`);
      }
      return { ...base, actionId: String(actionId), bench: String(bench), amount: Number(amount) };
    }
    case 'act':
      return { ...base, actionId: String(tuple[1]) };
    case 'flow': {
      // ["flow", actionId, amount, receiptId] —— 最后一项是增量回执身份。
      const [, actionId, amount, receiptId] = tuple;
      if (actionId == null || !Number.isInteger(Number(amount)) || Number(amount) < 0 || receiptId == null) {
        throw new ScenarioError(`${source}：events[${index}] flow 需要 (actionId, amount, receiptId)`);
      }
      return { ...base, actionId: String(actionId), amount: Number(amount), receiptId: String(receiptId) };
    }
    case 'read':
      return { ...base, pointId: String(tuple[1]), value: Number(tuple[2]) };
    case 'recheck':
      return { ...base, bench: String(tuple[1]) };
    case 'release':
      return { ...base, actionId: String(tuple[1]) };
    default:
      return base;
  }
}

export function normalizeControls(controls, source) {
  const out = { nextIncrement: null, expiredAt: null };
  if (controls.nextIncrement != null) {
    out.nextIncrement = normalizeEvent(controls.nextIncrement, -1, `${source}#controls.nextIncrement`);
  }
  if (controls.expiredAt != null) {
    if (!Number.isInteger(controls.expiredAt)) {
      throw new ScenarioError(`${source}：controls.expiredAt 必须是整数 tick`);
    }
    out.expiredAt = controls.expiredAt;
  }
  return out;
}

// 观测仓库：保留全部原始报文，提供按时刻/测点的查询与转抄折叠。
export class ObservationStore {
  constructor(points = []) {
    this.observations = [];
    this.pointKind = new Map(); // pointId -> kind（来自测点报告/注册表）
    for (const p of points) this.register(p);
  }

  register(obs) {
    this.observations.push(obs);
    if (obs.kind && obs.kind !== 'unknown') {
      const existing = this.pointKind.get(obs.pointId);
      if (existing && existing !== obs.kind) {
        // 同一物理测点出现两种 source 属于资料矛盾，保留但不覆盖，裁决层会暴露。
        this.pointKind.set(obs.pointId, `${existing}+${obs.kind}`);
      } else {
        this.pointKind.set(obs.pointId, obs.kind);
      }
    }
    return obs;
  }

  addRead({ pointId, value, at, gateway }) {
    const obs = makePointRead({ pointId, value, at, gateway });
    const kind = this.pointKind.get(pointId);
    if (kind) obs.kind = kind;
    return this.register(obs);
  }

  all() {
    return this.observations;
  }

  // 某时刻仍然有效的观测（半开时段）。
  activeAt(t) {
    return this.observations.filter((o) => isActiveAt(o, t));
  }

  statusAt(obs, t) {
    return observationWindowStatus(obs, t);
  }

  // 按物理测点分组；返回 Map<pointId, Observation[]>。
  groupByPoint(t) {
    const groups = new Map();
    for (const obs of this.activeAt(t)) {
      if (!groups.has(obs.pointId)) groups.set(obs.pointId, []);
      groups.get(obs.pointId).push(obs);
    }
    return groups;
  }
}

// 判断两条同测点报文是否为“同一读数”（转抄重复）：载荷等价即视为一份证据。
export function sameReading(a, b) {
  if (a.value != null && b.value != null) return a.value === b.value;
  if (a.range && b.range) return a.range[0] === b.range[0] && a.range[1] === b.range[1];
  return false;
}
