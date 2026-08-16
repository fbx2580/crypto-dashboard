# DeFi 量化 — 数据层完整需求规格说明书

> 版本：v5（COO 亲自构思定稿，取代 v4）
> 日期：2026-08-16
> 用途：开发唯一依据。整合需求 v2 + 量化报告 + 技术结论后的完整规格，开发拿这一份即可落地。
> v5 相对 v4 的关键变更：①筛池不再拍「top 30」，改为「全量 1d 留底 + 算法粗筛后精选深挖」两阶段；②数据源单源方案确认。

---

## 一、项目目标

**一句话**：为「窄区间高换手」双币 LP 做市策略，采齐热度币池的干净、对齐、可追溯时序，支撑算法层 7 关反推「每投 100u 的净收益」。

**收益公式（数据需求唯一锚点）**：

```
净收益(100u) = 手续费率 × 换手率 × 份额 − 无常损失 IL − gas
换手率 = volume / TVL
份额   = 100u / TVL（粗）→ liquidity 精确归因（精）
```

**抓热度币**：窄区间震荡、交易火爆、有真实散户。**排除稳定币对**（价格不动的死池）。

---

## 二、数据需求全景（算法反推）

算法 7 关 → 数据需求：

| 关 | 算法 | 需要数据 | 粒度 | 历史 |
|---|---|---|---|---|
| 1 | 价格选型 σ | close+high/low→log return | **5m**（1h 平滑跳跃低估尾部 σ） | 180 天 |
| 2 | 头寸价值 V(P) | **liquidity + sqrtPrice + tick区间 + token0/1 decimals + 双币 USD 价** | 快照 + 1h | 回测期 |
| 3 | 无常损失 IL | price 路径 | 5m | ≥100 持有窗口 |
| 4 | 手续费 E[fee] | **feesUSD**（非 volume×fee_tier）+ volume + TVL | **1h** | 180 天 |
| 5 | 出界频率 | close+high/low+区间 | 5m | ≥30 次出界 |
| 6 | 成本 | gas 常量 | 常量 | 当前 |
| 7 | 净收益+最优 Δ | 全量汇总 | 1h 基准 | 180 天 |

**三个关键判定（量化已论证）：**
1. `100u/TVL` 份额算法是错的 —— CLMM 流动性非均匀，必须 `liquidity + sqrtPrice + tick区间`。
2. `feesUSD` 必须用，不用 `volume×fee_tier`（后者高估：没扣 protocolFee、假设全额费率）。
3. `tickLower/tickUpper` 是算法层自设的策略参数（最优 Δ + sqrtPrice + tickSpacing 换算），**不是采集字段**。

---

## 三、数据源选型（单源，已确认）

| 源 | 角色 | 拉什么 | 粒度 | 历史 |
|---|---|---|---|---|
| **The Graph**（Uniswap V3 subgraph） | 1h/1d 轴**单源** | OHLC+volume+tvl+fees+liquidity+sqrtPrice+token0/1 | 1h+1d | 2021-05 至今 |
| **GeckoTerminal** | 分钟价 + 快照 + 身份 | 5m OHLCV、全量池快照、静态身份 | 5m/5min | 180 天 |
| PancakeSwap V3 subgraph | BSC 链（暂缓） | 同上 | 1h+1d | — |

**单源理由**：The Graph 一条 `poolHourDatas` 查询同时返回全部 8 个时变字段，零跨源时间对齐风险。Gecko 只留「分钟价格（σ/出界）+ 全量快照（筛池/生老病死）+ 静态身份」。

**硬约束**：The Graph 无分钟级 → TVL/fees 最细 1h；分钟级只有 Gecko 有。

---

## 四、数据模型（表结构）

### 4.1 两张主表（已存在，保留 + 加列）

**pool_meta（静态，每池一行）**：pool_id(PK)、pool_address、dex、network、base、quote、fee_tier、created_at、first_seen_at、last_seen_at、**token0_address、token1_address、token0_symbol、token1_symbol、token0_decimals、token1_decimals**（后 6 个新增，来源 Pool 实体）

**pool_axis（时变，UNIQUE(pool_id,timeframe,time)）**：open、high、low、close、volume_usd、tvl_usd、fees_usd、turnover、**liquidity**（新增）、**sqrt_price**（新增）

### 4.2 分钟级价格单独落库（新增决策）

```sql
CREATE TABLE price_minute (
  pool_id TEXT, ts INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL,
  PRIMARY KEY (pool_id, ts)
);
```

> 5m 数据量是 1h 的 12 倍（180 天 5.2 万行/池），只服务 σ/出界，与 1h 收益轴语义不同，分开存避免污染对齐轴、便于独立增量。

### 4.3 新增 3 张辅助表

```sql
ingest_cursor(pool_id,timeframe,source,last_time,backfilled,updated_at, PK(pool_id,timeframe,source))  -- 断点续跑游标
ingest_ledger(name PK, count, window_start)   -- 限流预算计数
ingest_lock(name PK, locked_by, locked_until) -- 跨进程互斥锁
```

---

## 五、数据采集方案（两阶段）

### 5.1 阶段一：全量 1d 历史留底（一次性）

- **拉全量**：Uniswap V3 全部 **1769 池**的 1d 历史（2021-05 至今，每池 ≈2000 行，约 2 次查询/池）。
- 成本：**3,538 次查询，占月额度 3.5%**，几小时跑完。
- 落库成「全量池档案」，算法层拿它做**粗筛**（判断哪些池值得深挖）+ 宏观趋势。

### 5.2 阶段二：精选池深挖（算法粗筛后）

算法层用全量 1d 档案粗筛出「真值得做」的池（预计 20~50 个），数据层对这些池做：

| 粒度 | 回补 | 增量频率 |
|---|---|---|
| 1h | 180 天 ≈4320 行/池 | 每小时 1 次 |
| 5m | 180 天 ≈51840 行/池 | 每 4 小时 |
| 元数据 | 1 次 | 每天 1 次 |

> **为什么增量不能全量**：1769 池 × 每小时 = 127 万查询/月，爆 The Graph 10 万额度 12 倍。全量 1d 增量（每天 1 次）也要 53%/月。**持续增量只能精选**，这是硬约束。全量 1d 档案做「低频刷新」（每天或每周 1 次当日快照），不算严格回测轴。

### 5.3 幂等与防重复（四重保障）

1. `UNIQUE + UPSERT` → 重跑零重复（已验证）
2. 游标 `last_time` 持久化 → 续拉不重拉历史
3. `inFlight` + `ingest_lock` → 防并发
4. The Graph 单源单写 pool_axis 时变字段 → 无双写冲突

---

## 六、限流与配额

**The Graph（10 万查询/月）**：

| 任务 | 频率 | 月查询 | 占比 |
|---|---|---|---|
| 全量 1d 历史回补 | 一次性 | 3,538 | 3.5% |
| 精选池 1h 增量（30 池） | 每小时 | 21,600 | 21.6% |
| 精选池 1d 增量（30 池） | 每天 4 次 | 3,600 | 3.6% |
| 元数据刷新（30 池） | 每天 | 900 | 0.9% |
| 缺口回填 | 按需 | ≤5,000 | 5% |
| **合计** | | **≈34,600** | **≈35%** |

→ 余 65% 安全垫。全局软预算帽 ≤45 请求/小时，429/5xx 指数退避 + Retry-After + jitter。

**Gecko（免费、429 激进）**：全局令牌桶 ≤25 req/min；429 退避；连续 3 次 429 → 熔断 10 分钟。**降级顺序：保快照 > 分钟 σ > 池详情**。

---

## 七、数据补全（断档处理）

- **游标** `ingest_cursor` 记录每池每粒度 `last_time`，成功写一批持久化。
- **两阶段交接**：A 回补（游标续拉到 now，backfilled=1）→ B 增量（从 `last_time − OVERLAP` 重拉）。OVERLAP：1h=2h，1d=1d。
- **断点续跑**：游标持久化 → 中断后从 `last_time` 续拉，UPSERT 幂等，不重不漏。
- **缺口扫描**：每天 UTC 03:00 扫相邻桶间隔，`gap > step` 且落在存活期 → 回填队列。
- **真假缺口**：subgraph 只在有活动时生成实体，安静小时天然无桶。**直接重查源**：查到补，查不到标 `source-empty`。
- 算法层前向填充：安静小时 TVL 延续、fees/volume 按 0。

---

## 八、筛池逻辑（两阶段，不再拍 top N）

**核心原则：值不值得做，由算法层算出来，数据层不替它拍。**

1. **阶段一（全量留底 + 粗筛）**：全量 1769 池 1d 历史落库。算法层用日级数据粗筛——硬过滤（排除稳定币对 + TVL≥$5万 + 地址≥30 + 换手 1~30）+ 热度排序，产出「候选精选池清单」。
2. **阶段二（精选深挖）**：候选池（算法层定，预计 20~50）进入 1h/5m 深拉 + 持续增量，精算收益/IL/最优 Δ。

**硬过滤阈值（粗筛用，初值可调）**：

| 规则 | 阈值 |
|---|---|
| 排除稳定币对 | base 和 quote 都 ∈ 稳定币集 |
| TVL 下限 | ≥ $50,000 |
| 地址数下限 | 24h 独立地址 ≥ 30 |
| 换手率区间 | 1 ≤ turnover ≤ 30 |

稳定币集：USDC/USDT/DAI/FRAX/TUSD/BUSD/GUSD/LUSD/FDUSD/PYUSD/USDe/sUSD/USDD。

热度分：`heat = turnover × ln(1 + unique_addresses) × ln(1 + tvl_usd)`。

---

## 九、字段完整清单

**采集（数据层存，20 个）**：
- 静态 pool_meta：pool_id、address、dex、network、base、quote、fee_tier、created_at、first_seen_at、last_seen_at、token0_address、token1_address、token0_symbol、token1_symbol、token0_decimals、token1_decimals
- 时变 pool_axis：open、high、low、close、volume_usd、tvl_usd、fees_usd、turnover、liquidity、sqrt_price
- 分钟 price_minute：open、high、low、close、volume

**反推（算法层算，不采集）**：σ、V(P)、IL、E[fee]、出界频率、净收益、最优 Δ、tickLower/tickUpper。

---

## 十、数据量评估

| 维度 | 结论 |
|---|---|
| 粒度 | 3 层：5m（σ/出界）+ 1h（收益基准）+ 1d（宏观） |
| 历史深度 | **180 天最低线，目标 1 年**；σ 富余，瓶颈在出界稀有事件（≥30 次） |
| 全量 1d | 1769 池 ≈ 350 万行，一次性 |
| 精选深挖 | 30 池 ≈ 174 万行 |
| 总量 | SQLite 无压力 |

**结论：数据量不是瓶颈，瓶颈在粒度对齐 + 断档补全 + 增量限流。**

---

## 十一、实施路线

1. **冒烟验证**：The Graph 实测 liquidity/sqrtPrice/token0/1 字段 + date 单位 + units 消耗。
2. **修 date bug**：日级 time = `date × 86400`（现代码存"天数"致 1d/1h 时间轴错位）。
3. **DDL 迁移**：加 8 字段 + 建 3 辅助表 + 建 price_minute 表。
4. **thegraph.js 扩展**：加字段 + 时间归一化。
5. **阶段一全量 1d 回补**：1769 池全量拉 1d 历史。
6. **阶段二深挖脚本**：游标 + 断点续跑 + 1h/5m 深拉。
7. **筛池逻辑**：稳定币集 + 硬过滤 + heat 排序（供算法粗筛用）。
8. **增量调度**：精选池 1h"每小时" + 游标 + 锁 + 分钟 σ 落库。
9. **缺口巡检**：每日扫描 + 回填队列。
10. **验收**：tester 全链路验证。

---

## 十二、验收标准

1. pool_axis 无重复、无 NULL
2. 8 字段落库且来源正确
3. 1d 时间字段为秒级（date bug 已修）
4. 阶段一全量 1769 池 1d 历史落库
5. 断点续跑重跑零重复
6. 限流下快照主链路不中断
7. 数据完整性：回补到当前、增量不断档、缺口能回填

---

## 十三、风险与开放问题

| 风险 | 缓解 |
|---|---|
| The Graph 按复杂度计 units 可能 >1 | 实施第 1 步实测校正 |
| 日级 date 单位 bug | 已定修复，存量可能重灌 |
| Gecko 429 突发 | 令牌桶 + 熔断 + 保快照停 σ |
| 稳定币集维护 | 定期维护或用地址白名单 |
| 幸存者偏差 | The Graph 回补死池 + Gecko 记生老病死，已知局限 |
| token0/1 与 base/quote 顺序可能不一致 | 算法层以 token0/1 + sqrt_price 为准 |
| 全量增量爆额度 | 增量只能精选；全量 1d 低频刷新 |
