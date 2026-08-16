# DeFi 量化 — 数据层完整需求规格说明书

> 版本：v4（COO 亲自构思定稿，取代 v3）
> 日期：2026-08-16
> 用途：开发唯一依据。本文是整合需求 v2（字段）+ 量化报告（算法数据需求）+ 技术侧结论后的完整规格，开发拿这一份即可落地，无需回看任何原始报告。

---

## 一、项目目标

**一句话**：为「窄区间高换手」双币 LP 做市策略，采齐 **30 个热度币池** 的干净、对齐、可追溯时序数据，支撑算法层 7 关反推出「每投 100u 的净收益」。

**收益公式（数据需求的唯一锚点）**：

```
净收益(100u) = 手续费率 × 换手率 × 份额 − 无常损失 IL − gas
换手率 = volume / TVL
份额   = 100u / TVL（粗）→ liquidity 精确归因（精）
```

**抓的是热度币**：价格在窄区间内震荡、交易火爆、有真实散户参与。**排除稳定币对**（USDC/USDT 这种价格不动的死池）。

---

## 二、数据需求全景（从算法反推，不靠拍脑袋）

算法层主攻线 7 关，每一关需要什么数据，反推如下：

| 关 | 算法 | 需要的数据 | 粒度 | 历史深度 |
|---|---|---|---|---|
| 1 | 价格过程选型 σ | close + high/low → log return | **5m**（1h 会平滑跳跃、低估尾部 σ） | 180 天（60-90 天即可出点估计） |
| 2 | 头寸价值 V(P) | **liquidity + sqrtPrice + tick区间 + token0/1 decimals + 双币 USD 价** | 时点快照 + 1h 历史 | 与回测期一致 |
| 3 | 无常损失 IL | price 路径（close + high/low） | 5m 路径 | ≥100 个持有窗口 |
| 4 | 手续费收入 E[fee] | **feesUSD**（非 volume×fee_tier）+ volume + TVL | **1h** | 180 天 |
| 5 | 出界频率 | price close + high/low + 区间 | 5m 判触界 | ≥30 次出界事件 |
| 6 | 成本 | gas 常量 + 链（滑点可选） | 常量 | 当前值 |
| 7 | 净收益 + 最优 Δ | 上面全部汇总 | 1h 对齐基准 | 180 天 |

**三个关键判定（量化已论证）：**
1. **`100u/TVL` 份额算法是错的** —— CLMM 流动性非均匀分布，必须用 `liquidity + sqrtPrice + tick区间`。
2. **`feesUSD` 必须用，不用 `volume×fee_tier`** —— 后者高估（没扣 protocolFee、假设全额费率、非区间内实际成交）。
3. **`tickLower/tickUpper` 是算法层自设的策略参数**（由最优 Δ + sqrtPrice + tickSpacing 换算），**不是采集字段**，数据层不落。

---

## 三、数据源选型

| 数据源 | 角色 | 拉什么 | 粒度 | 历史 |
|---|---|---|---|---|
| **The Graph**（Uniswap V3 subgraph） | 1h/1d 轴**单源** | OHLC + volume + tvl + fees + liquidity + sqrtPrice + token0/1 元数据 | 1h + 1d | 2021-05 至今全历史 |
| **GeckoTerminal** | 分钟价 + 快照 + 身份 | 5m OHLCV、全量池快照、静态身份 | 5m / 5min 快照 | 180 天（分钟级） |
| PancakeSwap V3 subgraph | BSC 链（暂缓） | 同上 | 1h + 1d | — |

**为什么 The Graph 单源喂 1h/1d 轴**：一条 `poolHourDatas` 查询同时返回全部 8 个时变字段，单源 = 零跨源时间对齐风险。Gecko 只留「分钟价格（算 σ/出界）+ 全量快照（筛池/生老病死）+ 静态身份」。

**关键约束**：The Graph 只有 1h/1d，**无分钟级** → TVL/fees 最细到 1h；分钟级只有 Gecko 有 → 分两源各司其职。

---

## 四、数据模型（表结构）

### 4.1 两张主表（已存在，保留 + 加列）

**pool_meta（静态，每池一行）**：

| 字段 | 类型 | 来源 | 说明 |
|---|---|---|---|
| pool_id | TEXT PK | 小写 0x 地址 | join key |
| pool_address | TEXT | — | 已有 |
| dex / network | TEXT | — | 已有 |
| base / quote | TEXT | Gecko | 仅前端展示 |
| fee_tier | TEXT | The Graph `feeTier` | 权威 |
| created_at / first_seen_at / last_seen_at | INTEGER | 两源 | 生老病死 |
| **token0_address / token1_address** | TEXT | `Pool.token0.id` / `token1.id` | **新增** |
| **token0_symbol / token1_symbol** | TEXT | `Pool.token0.symbol` | **新增** |
| **token0_decimals / token1_decimals** | INTEGER | `Pool.token0.decimals` | **新增** |

**pool_axis（时变，池 × 时间戳，UNIQUE(pool_id,timeframe,time)）**：

| 字段 | 类型 | 来源 | 说明 |
|---|---|---|---|
| open / high / low / close | REAL | The Graph | 已有 |
| volume_usd | REAL | The Graph | 已有 |
| tvl_usd | REAL | The Graph | 已有 |
| fees_usd | REAL | The Graph | 已有 |
| turnover | REAL | 派生 volume/tvl | 已有 |
| **liquidity** | REAL | The Graph `liquidity` | **新增**（BigInt 字符串→float） |
| **sqrt_price** | REAL | The Graph `sqrtPrice` | **新增**（Q64.96→float） |

### 4.2 新增 3 张辅助表

```sql
ingest_cursor  -- 游标：每池每粒度已拉到的最新 time（断点续跑核心）
  (pool_id, timeframe, source, last_time, backfilled, updated_at, PK(pool_id,timeframe,source))
ingest_ledger  -- 预算计数：限流治理（name PK, count, window_start）
ingest_lock    -- 跨进程互斥锁：防 cron 与常驻进程并发（name PK, locked_by, locked_until）
```

### 4.3 分钟级价格存储（新增决策）

分钟级（5m）价格**单独落库**，不塞进 pool_axis 主表（避免污染 1h/1d 对齐轴）：

```sql
CREATE TABLE price_minute (
  pool_id TEXT, ts INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL,
  PRIMARY KEY (pool_id, ts)
);
```

> 原因：5m 数据量是 1h 的 12 倍（180 天 5.2 万行/池），且只服务 σ/出界，与 1h 收益轴语义不同。分开存避免对齐轴被高频数据稀释，也便于独立增量。

---

## 五、数据采集方案

### 5.1 历史回补（一次性）

| 粒度 | 行数/池 | 查询次数/池 | 来源 |
|---|---|---|---|
| 1d | 全历史 ≈2000 | 2 | The Graph |
| 1h | 180 天 ≈4320 | 5（1000/页） | The Graph |
| 5m | 180 天 ≈51840 | 按页 | Gecko |
| Pool 实体 | 1 | 1 | The Graph |

30 池总计约 210 次 The Graph 查询 + Gecko 分钟级回补，几十分钟内跑完。

### 5.2 增量（持续）

| 任务 | 频率 | 说明 |
|---|---|---|
| Gecko 全量池快照 | 每 5 分钟 | 已有，保持 |
| Gecko 分钟 OHLCV（σ） | 每 4 小时/池 | 429 时降级 12h |
| The Graph 小时级 | **每小时 1 次** | 拉近 2h，UPSERT |
| The Graph 日级 | 每天 4 次 | 拉当日，UPSERT |
| The Graph 元数据刷新 | 每天 1 次 | token0/1 + liquidity + sqrtPrice |
| 缺口扫描 + 回填 | 每天 1 次（UTC 03:00） | 见 §7 |

### 5.3 幂等与防重复（四重保障）

1. `UNIQUE + UPSERT` → 重跑零重复（已验证）
2. 游标 `last_time` 持久化 → 每次续拉，不重拉历史
3. `inFlight`（进程内）+ `ingest_lock`（跨进程）→ 防并发
4. The Graph 单源单写 pool_axis 时变字段 → 无双写冲突

---

## 六、限流与配额

**The Graph（10 万查询/月）**：

| 任务 | 频率 | 月查询 | 占比 |
|---|---|---|---|
| 小时级增量 | 每小时/池 | 21,600 | 21.6% |
| 日级增量 | 每天 4 次/池 | 3,600 | 3.6% |
| 元数据刷新 | 每天/池 | 900 | 0.9% |
| 缺口回填 | 按需 | ≤5,000 | 5% |
| 历史回补 | 一次性 | 210 | 0.2% |
| **合计** | | **≈32,000** | **32%** |

→ 余 68% 安全垫。**关键**：小时级必须"每小时"而非"每 5 分钟"（否则爆额度）。全局软预算帽 ≤45 请求/小时，429/5xx 指数退避 + Retry-After + jitter。

**Gecko（免费、429 激进）**：全局令牌桶 **≤25 req/min**；429 退避；连续 3 次 429 → 熔断 10 分钟。**降级顺序：保快照 > 分钟 σ > 池详情**，限流时先停 σ 保快照（筛池/生老病死不中断）。

---

## 七、数据补全（断档处理）

### 7.1 历史回补 + 增量共存

- **游标** `ingest_cursor` 记录每池每粒度 `last_time`，成功写一批就持久化。
- **两阶段**：A 历史回补（游标续拉到 now，标记 backfilled=1）→ B 增量（从 `last_time − OVERLAP` 重拉）。
- **OVERLAP**：1h=2h，1d=1d。每轮重拉最近窗口，UPSERT 覆盖未定型桶 → 缝隙消失。
- **无缝交接**：overlap 重拉 + UPSERT 幂等 = 不需要精确对齐游标边界。

### 7.2 断点续跑

游标持久化 → 任务挂/被限流中断后，从 `last_time` 续拉，UPSERT 幂等：**不重不漏**。

### 7.3 缺口扫描 + 定向回填

- 每天扫每池每粒度相邻桶间隔，`gap > step` 且落在池存活期 → 入回填队列。
- **真缺口 vs 假缺口**：subgraph 只在有活动时生成实体，安静小时天然无桶。**直接重查源**：查到补，查不到标 `source-empty` 跳过。
- 算法层负责前向填充：安静小时 TVL 用最近值延续、fees/volume 按 0。

---

## 八、筛池逻辑（抓热度币）

**两段式：先硬过滤，再热度排序。**

硬过滤：

| 规则 | 阈值 |
|---|---|
| 排除稳定币对 | base 和 quote 都 ∈ 稳定币集 |
| TVL 下限 | ≥ $50,000 |
| 地址数下限 | 24h 独立地址 ≥ 30 |
| 换手率区间 | 1 ≤ turnover ≤ 30 |

稳定币集：USDC/USDT/DAI/FRAX/TUSD/BUSD/GUSD/LUSD/FDUSD/PYUSD/USDe/sUSD/USDD（可维护常量）。

热度排序（过滤后）：

```
heat = turnover × ln(1 + unique_addresses) × ln(1 + tvl_usd)
```

- tracked 深拉池：heat 降序 top **30**
- watchlist 观察池：top **100**

---

## 九、字段完整清单（采集 vs 反推）

**采集字段（数据层要存，共 20 个）**：

静态（pool_meta）：pool_id、address、dex、network、base、quote、fee_tier、created_at、first_seen_at、last_seen_at、token0_address、token1_address、token0_symbol、token1_symbol、token0_decimals、token1_decimals

时变（pool_axis）：open、high、low、close、volume_usd、tvl_usd、fees_usd、turnover、liquidity、sqrt_price

分钟（price_minute）：open、high、low、close、volume

**反推字段（算法层算，不采集）**：σ、V(P)、IL、E[fee]、出界频率、净收益、最优 Δ、tickLower/tickUpper（策略参数）

**字段 × 7 关覆盖矩阵**：

| 字段 | σ | V(P) | IL | fee | 出界 | 成本 | 汇总 |
|---|---|---|---|---|---|---|---|
| close(5m) | ✅ | △ | ✅ | — | ✅ | — | ✅ |
| high/low(5m) | △ | — | △ | — | ✅ | — | ✅ |
| volume(1h) | — | — | — | ✅ | — | — | ✅ |
| tvl(1h) | — | △ | — | ✅ | — | — | ✅ |
| fees(1h) | — | — | — | ✅ | — | — | ✅ |
| liquidity | — | ✅ | — | ✅ | — | △ | ✅ |
| sqrt_price | — | ✅ | △ | — | △ | — | ✅ |
| token0/1 + decimals | — | ✅ | — | — | — | — | ✅ |
| fee_tier | — | — | — | ✅ | — | — | ✅ |

---

## 十、数据量评估（回测够不够）

| 维度 | 结论 |
|---|---|
| 时间粒度 | 3 层：5m（σ/出界）+ 1h（收益基准）+ 1d（宏观） |
| 历史深度 | **180 天最低线，目标 1 年**。σ 富余；瓶颈在出界稀有事件（≥30 次），窄区间高换手够，宽区间要 1 年 |
| 池数量 | 30 tracked + 100 watchlist |
| 总量 | 30 池 ≈ 174 万行，SQLite 无压力 |

**结论：数据量不是瓶颈，瓶颈在粒度对齐和断档补全。**

---

## 十一、实施路线

1. **冒烟验证**：The Graph 实测 liquidity/sqrtPrice/token0/1 字段 + date 单位 + units 消耗。
2. **修 date bug**：日级 time = `date × 86400`（现代码存"天数"致 1d/1h 时间轴错位）。
3. **DDL 迁移**：加 8 字段 + 建 3 辅助表 + 建 price_minute 表。
4. **thegraph.js 扩展**：加字段 + 时间归一化。
5. **回补脚本改造**：游标 + 断点续跑 + 字段写入。
6. **筛池逻辑**：稳定币集 + 硬过滤 + heat 排序。
7. **增量调度**：小时级"每小时" + 游标 + 锁 + 分钟 σ 落库。
8. **缺口巡检**：每日扫描 + 回填队列。
9. **验收**：tester 全链路验证。

---

## 十二、验收标准

1. pool_axis 无重复、无 NULL（UNIQUE + UPSERT）
2. 8 字段全部落库且来源正确
3. 1d 时间字段为秒级（date bug 已修）
4. 筛池结果排除稳定币对 + 垃圾小币
5. 断点续跑重跑零重复
6. 限流下快照主链路不中断
7. 数据完整性：回补到当前、增量不断档、缺口能回填

---

## 十三、风险与开放问题

| 风险 | 缓解 |
|---|---|
| The Graph 按复杂度计 units 可能 >1 | 实施第 1 步实测校正 |
| 日级 date 单位 bug | 已定修复方案，存量可能需重灌 |
| Gecko 429 突发 | 令牌桶 + 熔断 + 保快照停 σ |
| 稳定币集维护 | 新稳定币漏加会重新混入，定期维护或用地址白名单 |
| 幸存者偏差 | The Graph 回补死池 + Gecko 记生老病死，已知局限 |
| token0/1 与 base/quote 顺序可能不一致 | 算法层以 token0/1 + sqrt_price 为准 |

---

## 附：待 CEO 拍板 2 个决策点

1. **单源 vs 双源**：1h/1d 轴 The Graph 单源（COO 建议，零对齐风险）vs 严格按需求 v2 双源（Gecko 喂 OHLC/volume）。
2. **筛池阈值**：`TVL≥$5万 + 地址≥30 + 换手 1~30`，tracked top 30 / watchlist top 100。
