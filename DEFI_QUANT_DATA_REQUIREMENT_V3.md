# DeFi 量化 — 数据层需求文档 v3（终版，开发唯一依据）

> 版本：v3 · 2026-08-16 · 由 COO 整合
> 上游依据：《DEFI_QUANT_DATA_REQUIREMENT.md》(v2 字段需求) + 架构师《DEFI_QUANT_DATA_COLLECTION_PLAN.md》(技术方案) + 量化《DEFI_ALGO_DATA_REQUIREMENT.md》(算法数据需求)
> 本文件是三者交叉对齐后的收敛版，覆盖 v2。开发拿这份即可落地，不再看三份原始报告。
> 状态：待 CEO 拍板 2 个决策点（见 §7）后派 developer 实施。

---

## 0. 目标（一句话）

为「窄区间高换手」双币 LP 做市策略，采齐 **30 个热度币池** 的干净、对齐、可追溯时序，支撑算法层 7 关反推出「每投 100u 的净收益」。

---

## 1. 到底需要多少数据（量化答案，先回答 CEO 最关心的）

### 1.1 三个维度

| 维度 | 结论 | 依据 |
|---|---|---|
| **时间粒度** | 三层：**5m 价格**（算 σ/出界）+ **1h 基准**（算收益）+ **1d 宏观** | The Graph 最细 1h（无分钟级）→ 收益分母分子只能 1h；分钟级只有 Gecko 有 |
| **历史深度** | **180 天 = 最低可用线，目标 1 年** | σ 富余（60–90 天分钟级即可）；瓶颈在「出界」这种稀有事件（需 ≥30 次），窄区间高换手 180 天够、宽区间/冷静币要 1 年 |
| **池数量** | **tracked 深拉 30 池 + watchlist 观察 100 池** | 30 池覆盖头部热度币，够回测；100 池只快照不深拉，做新池发现 |

### 1.2 每池数据量（180 天口径）

| 粒度 | 行数/池 | 字段 |
|---|---|---|
| 5m（分钟价格） | 180×288 = **51,840** | open/high/low/close/volume |
| 1h（基准） | 180×24 = **4,320** | OHLC+volume+tvl+fees+liquidity+sqrt_price |
| 1d（宏观） | **全历史 2021-05 至今 ≈ 2,000** | 同上 |

### 1.3 总量与存储结论

- 30 tracked 池 ≈ **30 × (51,840 + 4,320 + 2,000) ≈ 174 万行**
- SQLite（dashboard.db）单表百万行无压力，`UNIQUE(pool_id,timeframe,time)` + 索引即可。
- **结论：数据量不是瓶颈，瓶颈在「粒度对齐」和「断档补全」，不是存储。**

---

## 2. 表结构层

### 2.1 现有两张表（db/index.js 已建，保留）

- `pool_meta`（静态，每池一行）：身份/费率/生老病死
- `pool_axis`（时变，池×时间戳）：`UNIQUE(pool_id, timeframe, time)` 幂等

### 2.2 新增 8 个采集字段（ALTER TABLE 加列，不重建）

**pool_meta 补 6 字段**（来源 The Graph `Pool` 实体，同一条查询零成本）：

| 字段 | 类型 | 来源 |
|---|---|---|
| token0_address | TEXT | `Pool.token0.id`（小写补 0x） |
| token1_address | TEXT | `Pool.token1.id` |
| token0_symbol | TEXT | `Pool.token0.symbol` |
| token1_symbol | TEXT | `Pool.token1.symbol` |
| token0_decimals | INTEGER | `Pool.token0.decimals` |
| token1_decimals | INTEGER | `Pool.token1.decimals` |

**pool_axis 补 2 字段**（来源 poolHourDatas/poolDayDatas）：

| 字段 | 类型 | 来源 |
|---|---|---|
| liquidity | REAL | `liquidity`（BigInt 字符串 → parseFloat） |
| sqrt_price | REAL | `sqrtPrice`（Q64.96 → parseFloat） |

> ⚠️ 注意：token0/token1 按「地址排序」，Gecko 的 base/quote 按「展示顺序」，**可能不一致**。算法层一律以 token0/token1 + sqrt_price 为准，base/quote 仅前端展示。

### 2.3 新增 3 张辅助表

```sql
-- 游标：记录每个池每个粒度已拉到的最新 time（断点续跑核心）
CREATE TABLE ingest_cursor (
  pool_id TEXT, timeframe TEXT, source TEXT,
  last_time INTEGER, backfilled INTEGER DEFAULT 0, updated_at INTEGER,
  PRIMARY KEY (pool_id, timeframe, source)
);
-- 预算计数：限流治理
CREATE TABLE ingest_ledger (name TEXT PRIMARY KEY, count INTEGER, window_start INTEGER);
-- 跨进程互斥锁：防 cron 与常驻进程同时跑同一任务
CREATE TABLE ingest_lock (name TEXT PRIMARY KEY, locked_by TEXT, locked_until INTEGER);
```

---

## 3. 数据抓取层

### 3.1 数据源分工（单源定稿，待 CEO 确认 §7①）

| 数据 | 粒度 | 源 |
|---|---|---|
| 1h/1d 轴全部 8 个时变字段 | 1h + 1d | **The Graph 单源**（一条查询全拿） |
| 分钟级价格 OHLCV（算 σ/出界） | 5m | GeckoTerminal（一次性回拉 + 增量） |
| 全量池快照（筛池/生老病死） | 5min | GeckoTerminal |
| 静态身份/token0/token1 | 静态 | The Graph Pool 实体 |

> **单源理由**：The Graph 一条 `poolHourDatas` 查询同时返回 OHLC+volume+tvl+fees+liquidity+sqrtPrice，单源 = 零跨源时间对齐风险。Gecko 只留「分钟价格 + 全量快照 + 静态身份」，限流压力大减。

### 3.2 抓取频率（定稿）

| 任务 | 频率 | 说明 |
|---|---|---|
| Gecko 全量池快照 | 每 5 分钟 | defi.js 已内置，保持 |
| Gecko 分钟 OHLCV（σ） | 每 4 小时/池 | 拉最近 24h 5m 柱；429 时降级 12h |
| The Graph 小时级增量 | **每小时 1 次** | 拉近 2h，UPSERT（关键：原"每 5 分钟"是 11/12 浪费） |
| The Graph 日级增量 | 每天 4 次 | 拉当日，UPSERT |
| The Graph 元数据刷新 | 每天 1 次 | token0/token1/liquidity/sqrtPrice 当前值 |
| 缺口扫描 + 回填 | 每天 1 次（UTC 03:00） | 见 §4 |

### 3.3 限流策略

- **The Graph**：小时级改"每小时"后，稳态月耗 ≈ 3.2 万/10 万额度（32%），余 68% 安全垫。全局软预算帽 ≤45 请求/小时；429/5xx 指数退避 + Retry-After + jitter（现有已实现）。
- **Gecko**：全局令牌桶 **≤25 req/min**；429 退避；连续 3 次 429 → 熔断该源 10 分钟。**降级顺序：保快照（筛池/生老病死）> 分钟 σ > 池详情**，限流时先停 σ 保快照。

---

## 4. 数据补全层（断档处理）

### 4.1 历史回补 + 增量共存（无缝交接）

- **游标**：`ingest_cursor` 记录每池每粒度 `last_time`，每成功写一批就持久化（同事务推进）。
- **两阶段**：阶段 A 历史回补（从游标续拉到 now，标记 backfilled=1）→ 阶段 B 增量（从 `last_time − OVERLAP` 重拉）。
- **OVERLAP 重叠窗口**：`1h=2×3600`，`1d=86400`。每轮重拉最近 2h/1d，用 UPSERT 覆盖「未定型最近桶」→ 缝隙消失、中断漏的桶下轮补上。
- **幂等**：`UNIQUE + UPSERT` → 重跑零重复（已验证）。

### 4.2 断点续跑

- 游标持久化 → 任务挂/被限流中断后重启，从 `last_time` 续拉，UPSERT 幂等：**不重不漏**。

### 4.3 缺口扫描 + 定向回填

- 每天 UTC 03:00 扫每池每粒度相邻桶间隔，`gap > step` 且落在池存活期内 → 入回填队列。
- **真缺口 vs 假缺口**：subgraph 只在「该小时有活动」时生成实体，安静小时天然无桶。回填策略 = **直接重查源**：查得到就补，查不到标 `source-empty` 跳过（无需预先区分真假）。
- 算法层负责「前向填充」：安静小时 TVL 用最近值延续、fees/volume 按 0，保证 1h 收益序列连续。

---

## 5. 筛池逻辑（抓热度币，定稿待 CEO 确认 §7②）

**两段式管道：先硬过滤，再热度排序。**

硬过滤（排除层）：

| 规则 | 阈值 |
|---|---|
| 排除稳定币对 | base 和 quote 都是稳定币（USDC/USDT/DAI/FRAX/TUSD/BUSD/GUSD/LUSD/FDUSD/PYUSD/USDe 等） |
| TVL 下限 | ≥ $50,000 |
| 地址数下限 | 24h 独立地址 ≥ 30 |
| 换手率区间 | 1 ≤ turnover ≤ 30 |

热度排序（过滤后）：

```
heat = turnover × ln(1 + unique_addresses) × ln(1 + tvl_usd)
```

- tracked 深拉池：heat 降序 top **30**
- watchlist 观察池：top **100**

---

## 6. 实施顺序（派 developer）

1. **冒烟验证**（~30min）：The Graph 实测 liquidity/sqrtPrice 字段存在 + `poolDayDatas.date` 是"天数"需 ×86400 + token0/token1 六字段 + 单次查询 units 消耗。
2. **修 date bug**：日级 time = `date × 86400`（现代码存"天数"导致 1d/1h 时间轴错位，必须修）。
3. **DDL 迁移**：ALTER TABLE 加 8 字段 + 建 3 张辅助表。
4. **thegraph.js 扩展**：加 liquidity/sqrtPrice/token0/token1，日级 time 归一化。
5. **回补脚本改造**：游标持久化 + 断点续跑 + 8 字段写入 + 单源单写。
6. **筛池逻辑**：STABLECOINS 集合 + 硬过滤 + heat 排序（改 modules/defi.js）。
7. **增量调度**：小时级改"每小时"、日级"每天 4 次"，加游标 + 锁，并入常驻进程；新增"分钟 σ 落库"任务。
8. **缺口巡检**：每日扫描 + 定向回填队列。
9. **tester 验收**：UNIQUE 无重复、8 字段落库、1d time 为秒级、筛池排除稳定币对、断点续跑零重复、限流下快照不中断。

---

## 7. 待 CEO 拍板的 2 个决策点

### ① 单源 vs 双源

- **方案 A（架构师推荐）**：1h/1d 轴 The Graph **单源**，Gecko 只做分钟价 + 快照 + 身份。零对齐风险 + 省限流。
- **代价**：偏离需求 v2「price/volume 用 Gecko」原话；池价是 token0 计价比值价（非 USD 价）。
- **COO 建议：选 A**（对齐风险是回测正确性命门，值得用偏离 v2 换）。
- 注：算 V(P) 折算 USD 需要 token 各自 USD 价，Gecko 详情接口本就有 `base_token_price_usd`/`quote_token_price_usd`，非缺口，用到时补采。

### ② 筛池硬过滤阈值

架构师给的初值：`排除稳定币对 + TVL≥$5万 + 地址≥30 + 换手 1~30`，tracked top 30 / watchlist top 100。阈值可调。

---

## 附：字段 × 算法 7 关覆盖（确认不漏）

| 字段 | 关1σ | 关2 V(P) | 关3 IL | 关4 fee | 关5 出界 | 关6 成本 | 关7 汇总 |
|---|---|---|---|---|---|---|---|
| close(5m) | ✅ | △ | ✅ | — | ✅ | — | ✅ |
| high/low(5m) | △ | — | △ | — | ✅ | — | ✅ |
| volume_usd(1h) | — | — | — | ✅ | — | — | ✅ |
| tvl_usd(1h) | — | △ | — | ✅ | — | — | ✅ |
| fees_usd(1h) | — | — | — | ✅ | — | — | ✅ |
| liquidity | — | ✅ | — | ✅ | — | △ | ✅ |
| sqrt_price | — | ✅ | △ | — | △ | — | ✅ |
| token0/1 地址+decimals | — | ✅ | — | — | — | — | ✅ |
| fee_tier(静态) | — | — | — | ✅ | — | — | ✅ |
| tickLower/tickUpper | — | ✅ | ✅ | — | ✅ | — | ✅ |

> `tickLower/tickUpper` 是**算法层自设的策略参数**（由最优 Δ 决策 + sqrtPrice + tickSpacing 换算），**不是采集字段**，不落数据层。
