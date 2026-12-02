# 合成水箱边缘供液与备用额度核定（Node.js，零外部依赖）

异地台架用电子探头与机械浮子判断一只合成水箱能否向下一台设备供液。两台网关可能转抄
同一电子探头（一致的两个值仍是**一份读数**）；机械浮子有时只报告区间。即使远端读数
断开，也要用本地备用桶为台架保证一小段试验，但过量预留会让另一台台架无水。

本项目用 Node.js 22（仅内置模块）交付：

- **设备接入**：载入合成测点与需求（`inputs/tank.json` 及任意同构场景），归一化报文，
  识别读数真正来自哪个物理测点（`chain` 折叠网关转抄）、半开有效时段与当前状态；
- **边缘供液决策**：区间/点值对照运行阈值，给出“达到 / 低于 / 需复核”；两个真正独立
  的读数冲突时判冲突复核，**不按接收次序挑条**；主箱短时能力要求同时有效的独立测点
  quorum 达标；未知水量只派发有独立备用额度支持的部分并报出剩余需求；
- **本地模拟泵与反馈**：`LocalSimPump` 区分“命令已发 / 现场阀已动作 / 确实流过的量”，
  流量回执按身份幂等去重，同一动作阀只开一次；
- **额度台账与恢复核对**：未终值动作按授权额全额冻结，第二台不得挪用；主箱恢复时按
  新鲜独立证据与实际消耗只补差额，不重发已用量；
- **模拟运行工具与值班台**：CLI 回放场景并输出中文值班报告/JSON；`serve` 提供零依赖
  HTTP 仪表盘与 API，值班员可查看实际供液、两个台架各自可保证的额度、备用计划何时
  可撤销。

## 快速运行

```sh
npm ci --ignore-scripts --no-audit --no-fund   # 锁定环境（无外部依赖）
npm test                                        # node --test，38 个测试
node inspect-inputs.mjs                         # 资料目录检查（保留的自带入口）

npm run                                         # = npm run run：回放 inputs/tank.json，打印中文报告
npm run sim                                     # 同上（显式场景）
node src/cli.mjs run inputs/tank.json --json    # 结构化 JSON 报告
npm run demo                                    # 另一个“远端断档 + 两台竞争”示例
npm run serve                                   # http://127.0.0.1:8123/ 值班控制台
node src/cli.mjs inspect [资料目录]              # 检查任意资料目录
```

CLI 退出码：`0` 场景回放且全部核对通过；`2` 回放完成但存在不变量核对失败；`1` 资料/运行错误。

## 目录结构

```
inputs/tank.json                 # 题面内置合成测点、需求与脚本（保持原样，字节未改）
inspect-inputs.mjs(.test.mjs)    # 仓库原有的资料检查入口与其测试
src/domain.mjs                   # 阈值判定、状态/通道常量、纯函数
src/ingest.mjs                   # 场景加载、报文归一、chain 身份、观测仓库
src/evidence.mjs                 # 测点证据卡、独立测点核定、冲突与 quorum
src/ledger.mjs                   # 备用独立额度台账（冻结/结清/释放、保证分配）
src/pump.mjs                     # 本地模拟泵/阀（命令、act、flow 回执、脚本增量）
src/engine.mjs                   # 边缘决策引擎：申请→证据→额度→泵→反馈→核对→撤销
src/runner.mjs                   # 场景回放器、时钟约定、12 项 tank 验收 + 通用不变量
src/report.mjs                   # 中文文本报告
src/dashboard.mjs                # 值班台 HTML/CSS/JS
src/server.mjs                   # node:http 仪表盘与 JSON API
src/cli.mjs                      # run / inspect / serve / help
scenarios/backup-contention.json # 额外示例：远端读数断档与两台架额度竞争
*.test.mjs                       # node:test 测试（证据/台账/泵/场景/CLI/HTTP）
```

## 关键规则与题面映射

### 1. 测点身份与有效时段

- 每条测点报告有报文 id（`id`）与物理测点身份（`chain ?? id`）。
  `copy.chain = "E"` 表示它是原始电子探头 E 的网关转抄；证据按 `pointId` 分组，
  等价载荷的多路径报文折叠为一个证据（保留 `relays` 审计列表）。
- `valid: [from, to)` 是**半开时段**：`t >= from && t < to` 才有效。
  因此 `F0` 为 `[1,3)` 时，t=3 的申请看不到它（测试锁定该边界）。
- 每条报文在评估时刻的状态为 `future / valid / expired`，随报告输出。

### 2. 证据三态与独立冲突

- 点值：`value >= threshold` 即**达到**（相等算达到，内置场景新鲜读数 6 对阈值 6）。
- 区间 `[lo,hi]`：`lo >= threshold` 为达到；`hi < threshold` 为低于；
  否则区间横跨阈值，只能 **review**（机械浮子偶尔只报区间）。
- 跨物理测点（chain 折叠后）的结论集合中同时出现 above 与 below：
  裁决 `review / independent-conflict`，冲突双方全部列名；裁决只依赖观测集合，
  与数组顺序、报文到达顺序无关（测试用多种排列与反转测量顺序验证）。
- 同一测点较新的具体点值覆盖较早的粗区间报告（保留为 `priorReports`）；
  只有同一时刻、同等精度却矛盾的报文才计为同测点矛盾。

### 3. 主箱短时能力（quorum）

保守政策（可通过 `new EdgeEngine({ quorum: n })` 调整）：主箱 `quorumReady` 要求
裁决为 above 且至少 `quorum`（默认 2）个**同时有效**的独立测点一致达标、无同测点矛盾。

内置脚本的三个时刻：

| 时刻 | 有效独立证据 | 裁决 | 决策 |
| --- | --- | --- | --- |
| t=2 台架 one 申请 5 | E 链（E+copy 一份）区间 [7,8] 达标；F0 区间 [4,5] 低于 | **独立冲突 → 复核** | 主箱不放行；备用额度 4 全给 r1，one 剩余 1 |
| t=3 台架 two 申请 3 | F0 半开过期；仅剩 E 链单点达标 | above 但 quorum 未核定 | r1 在途冻结全部 4；two 备用保证 0，剩余 3 |
| t=5 复核 one | F1 浮子与 E1 电子新鲜读数均为 6（=阈值），时段 [5,10) | **双独立一致达标** | 核对 r1 实流 4；one 只补差额 1 → 主箱动作 `main-one-1`（命令已发，尚无 flow） |

### 4. 备用额度台账与动作生命周期

- `reserve`（内置为 4）是**独立备用额度总量**，与设备实流分开记账。
- 动作状态机：`created → commanded（请求已发）→ actuated（现场阀已动作）
  → flowing（有确认流量）→ settled（终值）→ released`，异常可有 `cancelled/failed`。
- 一笔备用授权在动作**尚无终值**时按 `authorized` 全额冻结；即使已有部分 flow，
  未结清前可分配额度仍为 0 —— 第二台不能把这笔在途额度算作自己的保证。
- 同一 `actionId` 重复 `command` 幂等返回，泵侧 `valveOpens` 恒为 1；
  重复 `act` 同样幂等。
- 流量回执以元组最后一项 `receiptId` 为身份：`flow-1` 重复投递只计一次；
  同数量但不同 ID 的 `flow-2` 是第二份真实增量（README 原文规则）。
- 终值结清后，`release` 才解除预留；未结清的 `release` 默认被拒绝
  （`BACKUP_NOT_TERMINAL`），`{ force: true }` 仅用于明确取消。

### 5. 恢复主箱时的核对

`engine.recheck(bench, at)`：

1. 用时刻 `at` 的全部有效观测重新核定新鲜独立证据；
2. 只把**设备回执确认的流量**计入 `deliveredConfirmed`（命令量、阀动作量不算）；
3. `remaining = demand - deliveredConfirmed`；
4. 主箱 quorum 达标且仍有缺口时，创建主箱补差动作，授权额恰为剩余差额，
   并记录 `alreadyDelivered` —— 不第二次发送已用量；
5. 双重幂等防护：同一证据 epoch 的 `reconcileKey` 只发一次；该台架已有在途
   主箱动作时也不重复开阀。

### 6. 何时可撤销备用计划

`evaluateRevocability(at)` 要求：主箱有新鲜 quorum 达标证据；所有未释放的备用动作
均已有终值；持有备用计划的台架缺口已核对（为 0 或已有主箱补差动作）。
引擎维护 `backupPlan.earliestRevokeAt`（条件首次满足的 tick）。内置场景中为 **t=5**，
随后脚本 `release r1` 成功；台架 two 从未获得备用额度，其 3 单位缺口在值班总览中
单独可见，不阻塞 r1 计划的撤销。

## 场景文件格式

```jsonc
{
  "threshold": 6,                         // 运行阈值（合成整数）
  "requests": { "one": 5, "two": 3 },     // 台架 -> 需求量
  "reserve": 4,                           // 本地备用桶独立额度
  "measurements": [                       // 测点报告（区间 + 半开有效时段）
    { "id": "E", "source": "electronic", "range": [7, 8], "valid": [0, 5] },
    { "id": "copy", "chain": "E", "range": [7, 8], "valid": [1, 5], "gateway": "gw-1" },
    { "id": "F0", "source": "float", "range": [4, 5], "valid": [1, 3] }
  ],
  "events": [                             // 有序脚本（也作为设备/操作员总线消息）
    ["ask", "one", 2],                    // 申请到达：台架 + 到达 tick
    ["reserve", "r1", "one", 4],          // 边缘备用授权：动作 id/台架/额度
    ["act", "r1"],                        // 现场阀动作回执
    ["ask", "two", 3],
    ["flow", "r1", 2, "flow-1"],          // 流量增量 + 回执身份
    ["flow", "r1", 2, "flow-1"],          // 同身份重传（去重）
    ["read", "F1", 6],                    // 新鲜单点读数
    ["read", "E1", 6],
    ["recheck", "one"],                   // 恢复核对
    ["release", "r1"]                     // 撤销备用计划
  ],
  "controls": {
    "nextIncrement": ["flow", "r1", 2, "flow-2"], // 模拟泵核对时交付的下一增量
    "expiredAt": 5                        // 尾段（read/recheck/release）逻辑时钟 tick
  }
}
```

回放时钟约定：`ask` 以自带第三个数为到达时刻；`reserve/act/flow` 沿用当前 tick；
进入 `read/recheck/release` 尾段时时钟取 `controls.expiredAt`（内置档案为 5，
恰为 F1/E1 有效时段起点）。`controls.nextIncrement` 在 `recheck` 时经本地模拟泵
交付，用于把 r1 的实际量核对到终值。

## 值班控制台

`npm run serve` 后打开 <http://127.0.0.1:8123/>：

- 顶部横幅显示全部核对是否通过；
- 阈值、备用额度池（冻结/可分配/确认流出）、主箱裁决、备用计划撤销状态与最早时刻；
- 两台架卡片表：需求、备用保证额度、设备确认实际供液（备用/主箱）、在途未确认量、
  按实耗核对的剩余需求；
- 测点证据表（判定、载荷、chain 转抄折叠、各报文有效时段与状态）；
- 动作台账（命令/阀动/实流时间、状态徽章、回执身份）、额度台账、不变量核对清单、
  完整时间线；每 3 秒轮询，可“重新回放场景”。

API：`GET /api/state`、`GET /api/report`、`POST /api/replay`、`GET /healthz`。

## 作为库使用

```js
import { loadScenario } from './src/ingest.mjs';
import { replayScenario, createSession } from './src/runner.mjs';
import { EdgeEngine } from './src/engine.mjs';
import { LocalSimPump } from './src/pump.mjs';

// 一键回放（报告含时间线、决策、核对、值班快照）
const scenario = await loadScenario('inputs/tank.json');
const { report } = replayScenario(scenario);
console.log(report.checksPassed, report.snapshot.backupPlan.earliestRevokeAt);

// 或自行驱动：引擎 + 本地模拟泵
const pump = new LocalSimPump();
const engine = new EdgeEngine({ threshold: 6, demands: { one: 5, two: 3 }, reserveCapacity: 4, points: scenario.points, pump });
engine.arriveRequest('one', 2);                 // 证据核定 + 决策（不自动派发）
engine.authorizeBackup({ actionId: 'r1', bench: 'one', amount: 4, at: 2 });
pump.confirmActuation('r1', { at: 2 });         // 阀已动作反馈（经桥接进入引擎）
pump.reportFlow('r1', 2, 'flow-1', { at: 3 }); // 实际流量回执
engine.handleRead('F1', 6, 5);
engine.handleRead('E1', 6, 5);
engine.recheck('one', 5);                        // 新鲜证据 + 实耗核对 -> 差额主箱动作
engine.releaseBackup('r1', 5);                  // 终值核对后撤销
```

## 测试

`npm test`（Node 22 内置 `node:test`，无第三方依赖）覆盖：阈值/区间边界、半开时段、
chain 折叠、冲突顺序无关与排列、quorum、台账冻结/超额/释放、泵幂等开阀与回执、
`tank.json` 全量回放 17 项报告核对（含 12 项档案验收）、额外断档竞争场景、
CLI 子进程行为与 HTTP API。

## 边界说明

- 全部数值为合成整数，时钟为离散 tick；不连接真实设备或网络服务。
- HTTP 服务默认绑定 `127.0.0.1`，仅用于本机值班演示。
- `inputs/` 目录保持只含题面 `tank.json`（自带资料检查测试依赖该清单）；
  额外场景放在 `scenarios/`，CLI 可载入任意路径的同构 JSON。
