# DeFi 量化数据采集完整方案

> 版本：v1（架构师产出）
> 日期：2026-08-16
> 状态：待 COO 派单 → developer 实现 / tester 验证
> 边界：本文只出方案，不写业务代码、不改表、不碰部署。
> 依据：`DEFI_QUANT_DATA_REQUIREMENT.md`（需求 v2）、`DEFI_QUANT_FIELD_COMPLETENESS_ASSESSMENT.md`、`DEFI_QUANT_DATA_INGESTION_PLAN.md`（上一版）、`db/index.js`、`modules/thegraph.js`、`modules/defi.js`、`scripts/backfill-graph-pools.js`、`scripts/backfill-gecko-ohlcv.js`、`scripts/incr-graph-pools.js`（全部已读）。

---

## 0. 结论速览（一页纸）

1. **数据源分工定稿**：The Graph（Uniswap V3 subgraph）作为 **1h/1d 对齐轴的单源**，一条查询同时拿到 OHLC+volume+tvl+fees+liquidity+sqrtPrice；GeckoTerminal 只做「全量池快照（筛池/生老病死）+ 分钟级价格算 σ + 静态身份」。1h/1d 轴不再双源混写。
2. **三大难题各有可执行机制**：限流用「预算分配 + 全局令牌桶 + 熔断降级」；回补与增量用「每池每粒度游标 + 重叠重拉 + UPSERT 幂等」无缝交接；断档用「游标断点续跑 + 每日缺口扫描 + 定向重查回填」。
3. **字段补全 8 个**：pool_meta 补 token0/token1 的 address/symbol/decimals 共 6 字段，pool_axis 补 liquidity + sqrt_price 共 2 字段，全部来自 The Graph 同一条查询，零额外成本。
4. **筛池修正**：硬过滤「排除稳定币对 + TVL≥5万 + 24h 地址数≥30 + 1≤换手率≤30」后再按热度分排序取 top30，杜绝 DOLO/CHIP/KINGPINS 垃圾币和 USDC/USDT 稳定币对。
5. **关键修复**：The Graph 日级 `date` 是「天数」非秒级时间戳，必须 `×86400` 归一化，否则 1d 与 1h 时间轴错位（现有代码存在此隐患）。

---

## 1. 当前问题

数据层要支撑「反推双币 LP 真实收益 + 抓妖币行情 + 回测」，但存在三大硬伤和四处未定稿：

**三大难题（CEO 最关心）：**
1. **API 限流**：The Graph 免费 10 万查询/月，若按现有增量脚本「小时级每 5 分钟拉一次」，仅小时级就 33 池×12 次/时×24×30 ≈ 28.5 万/月，直接爆额度。Gecko 免费端点今天已实测 429，无公开硬限额但限流激进。
2. **历史回补 + 增量共存**：一次性回补 180 天（1h+1d）与持续增量（Gecko 5min 快照 + The Graph 1h/1d）如何不冲突、不重复、时间轴无缝交接，尚无游标机制。
3. **断档补全**：回补追到"当前"后、增量启动前的窗口期；任务挂掉/被限流中断后的断点续跑；缺失桶检测与回填——三件事都缺一套「断点续跑 + 缺口检测 + 回填」机制。

**四处未定稿：**
- **8 个字段缺口**（有源但没存）：pool_meta 缺 token0_address/token1_address/token0_symbol/token1_symbol/token0_decimals/token1_decimals（6）；pool_axis 缺 liquidity + sqrt_price（2）。The Graph 同一条查询能全拿到，零额外成本。
- **筛池逻辑错误**：按 turnover 排序 → 小池换手率虚高（DOLO/CHIP/KINGPINS 垃圾币顶到最前）；按 TVL 排序 → USDC/USDT 稳定币对。CEO 定调「窄区间高换手抓热度币，排除稳定币对」，但无具体阈值。
- **时间粒度分层**：1h 基准 / 1d 宏观 / 分钟只算 σ 不落库，但 pool_axis 的 timeframe 取值、谁落谁不落，未定稿。
- **增量调度**：cron 频率、幂等、防重复，未定稿。

---

## 2. 原因分析

1. **限流爆炸的根因**：现有 `incr-graph-pools.js` 把「小时级」数据按 5 分钟周期拉（对齐 Gecko 快照周期），但 poolHourDatas 一小时才闭合一个桶，5 分钟拉一次有 11/12 次是重复劳动。频率错配是爆额度的直接原因。
2. **回补与增量冲突的根因**：没有「每个池每个粒度已拉到的最新 time」的游标，回补脚本和增量脚本各拉各的，边界靠人工 `gte` 硬编码（现有 backfill 用 `gte=0` / `gte=近N天`），无法无缝交接。
3. **断档无解的根因**：没有持久化游标（进程内存态丢了就重来），没有缺口扫描（断了不知道），没有定向回填（知道了也不会按区间补）。
4. **字段缺口的根因**：上一版方案把 The Graph 查询字段列全了（open/close/high/low/volume/tvl/fees），但漏了 token0/token1 元数据 6 字段和 liquidity/sqrtPrice 2 字段——纯属「查询没写全」，非数据源不给。
5. **筛池错误的根因**：只按单指标排序，没有「先排除无意义池 + 再排序」的两段式管道。
6. **隐藏 bug**：The Graph 日级时间字段是 `date`（= floor(ts/86400)，**天数**），小时级是 `periodStartUnix`（**秒级时间戳**）。现有 `modules/thegraph.js` 的 `fetchByField` 对两者都直接 `parseInt` 存 `time`，导致 1d 桶 time≈19900、1h 桶 time≈1.7e9，**两个粒度时间轴量级错位**，且与 Gecko 日级柱（秒级）无法合入同一 UNIQUE 行。

---

## 3. 方案设计

### 3.1 总体数据架构（源分工 + 表分工 + 粒度分层定稿）

```
┌────────────────────────────┐        ┌───────────────────────────────────┐
│ GeckoTerminal (免费)        │        │ The Graph (Uniswap V3 subgraph)     │
│  ① 全量池列表快照 (5min)    │        │  poolHourDatas (小时, periodStartUnix)│
│  ② 分钟级 OHLCV (算σ,瞬态)  │        │  poolDayDatas  (日,   date)          │
│  ③ 静态身份/当前价 (筛池用) │        │  → OHLC/volume/tvl/fees/liquidity/   │
└──────────┬─────────────────┘        │    sqrtPrice 一条查询全拿            │
           │                          └──────────────────┬────────────────┘
           ▼                                             ▼
  ┌──────────────────┐                    ┌───────────────────────────────┐
  │ defi.db          │                    │ dashboard.db                  │
  │  defi_pools      │                    │  pool_meta  (静态身份)         │
  │  (5min快照+风险)  │                    │  pool_axis  (1h/1d 对齐轴)     │
  │  → 筛池源/生老病死│                    │   ← 算法层唯一回测输入         │
  └──────────────────┘                    └───────────────────────────────┘
```

**表分工定稿（两套表不合并，各司其职）：**

| 表 | 源 | 内容 | 职责 |
|---|---|---|---|
| `defi_pools`（defi.db，追加式快照，已存在） | Gecko 池列表 5min | 当前 price/tvl/volume/turnover/tx/地址数/假量评分 | 筛池源 + 生老病死 + 向前攒「当前 TVL」快照 |
| `pool_meta`（dashboard.db，静态，已存在） | Gecko 列表 + The Graph Pool 实体 | 身份/fee/token0/token1 | 池静态身份 |
| `pool_axis`（dashboard.db，时变，已存在） | **The Graph 单源** | 1h/1d 的 OHLC/volume/tvl/fees/liquidity/sqrt_price | 算法层唯一回测输入 |

**时间粒度分层定稿：**

| 粒度 | timeframe | 落库 | 来源 | 用途 |
|---|---|---|---|---|
| 分钟级 1m | 不落库 | ❌（用后即弃） | Gecko OHLCV 1m | 算 σ，σ 落算法层输出表 |
| 小时级 1h | `'1h'` | ✅ | The Graph poolHourDatas | **基准粒度**（收益/IL/换手算得出来） |
| 日级 1d | `'1d'` | ✅ | The Graph poolDayDatas | 宏观趋势/TVL/fees |
| 5m/15m | 不落库 | ❌ | — | 需求 v2 里的理想档，受「subgraph 无分钟级」硬约束，实际不用 |

> **基准粒度 = 1h**：The Graph 最细到小时级（无分钟级），收益公式全部依赖 1h 轴算得出来；1d 看宏观；分钟只喂 σ。

**关键设计决策：1h/1d 轴由 The Graph 单源供给，不再双源混写。**
- 理由①：`poolHourDatas` 一条查询同时返回 open/high/low/close/volumeUSD/tvlUSD/feesUSD，再加 liquidity/sqrtPrice 即「1h 轴全部 8 个时变字段」，单源 = 零跨源时间对齐风险。
- 理由②：省掉 Gecko 1h/1d OHLCV 回补（180 天 × N 池的大量请求），Gecko 只留「分钟 σ + 全量快照 + 静态身份」，限流压力大减。
- 理由③：The Graph 的 open/close 是 **token0 计价池价（token1/token0 比值）**，IL 与收益本质是比值量，用比值价比 USD 价更直接、不受外部 token USD 汇率噪声干扰；「妖币价格」展示用 defi_pools 的当前 `price_usd` 即可。
- 取舍（见 §4 风险 6）：此决策覆盖需求 v2 里「price/volume=Gecko」的表述。若未来必须存 USD 计价历史价，用 token0/token1 的 USD 价 × 比值换算，或退回双源方案（见 §4 风险 7）。

### 3.2 难题一：API 限流怎么控

#### 3.2.1 The Graph（10 万查询/月）——预算分配 + 频率错配纠正

**核心纠正**：小时级从「每 5 分钟」改为「每小时 1 次」。poolHourDatas 一小时才闭合一个桶，5 分钟拉一次是 11/12 的浪费。改后预算直接回到安全区。

**预算分配表（tracked 池 N=30，当前实际 ~33）：**

| 任务 | 频率 | 月查询数 | 占额度 |
|---|---|---|---|
| 小时级增量 poolHourDatas（拉近 2h） | 每小时 1 次/池 | 30×24×30 = **21,600** | 21.6% |
| 日级增量 poolDayDatas（拉当日） | 每天 4 次/池 | 30×4×30 = **3,600** | 3.6% |
| 元数据刷新 Pool 实体（token0/token1/liquidity/sqrtPrice 当前值） | 每天 1 次/池 | 30×30 = **900** | 0.9% |
| 缺口回填（按需） | 预算上限 | ≤ **5,000** | 5% |
| 历史回补（一次性，首月） | 每池 ≈7 次 | 30×7 = **210** | 0.2% |
| 新池接入（筛池新增时） | 每新增池 ≈7 次 | ≤ **1,000** | 1% |
| **合计（稳态月）** | | **≈ 32,000** | **32%** |

> 安全余量 ≈ 68%。**结论：The Graph 不是瓶颈，前提是小时级按「每小时」而非「每 5 分钟」拉。**

**具体限速策略：**
- **全局软预算帽**：每小时 ≤ 45 次 GraphQL 请求（≈32,400/月），由「预算治理器」计数，超限则本轮任务让位、顺延到下个窗口。
- **每池间隔 sleep**：历史回补每池 300ms（现有 backfill 已用）；增量串行，池间 100ms。
- **分页**：单次 `first=1000`（上限），按时间游标翻页，`MAX_PAGES` 兜底防死循环（现有 `fetchByField` 已有）。
- **429/5xx 退避**：指数退避 + 尊重 `Retry-After` + 随机 jitter（现有 `post()` 已实现，保留）。
- **熔断**：连续 5 次 429 或单任务连续失败 2 次（对齐团队铁律）→ 停止该任务、持久化断点、上报 COO，等指示再续。
- **查询单位（units）预警**：去中心化网关按「复杂度」计费可能 >1 单位/请求。实施第 1 步实测单次查询 units 消耗，若 >1 则把预算表按 units 重新核算。

#### 3.2.2 Gecko（免费、429 激进）——令牌桶 + 熔断降级

**请求预算（tracked N=30）：**

| 任务 | 频率 | 月请求数 |
|---|---|---|
| 全量池列表快照（2 源各 per_page=100） | 每 5 分钟 | 2×288×30 = **17,280** |
| 分钟 OHLCV（σ：每池拉最近 24h 的 1m 柱，≤2 页） | 每 4 小时 1 次/池 | 30×2×6×30 = **10,800** |
| 池详情（新池静态身份） | 新池接入时 | ≤ 500 |
| **合计** | | **≈ 28,000** |

**具体限速策略：**
- **全局令牌桶**：所有 Gecko 调用共享一个 limiter，**≤ 25 req/min**（安全线，突发 ≤30）。全量快照 2 请求间 500ms；OHLCV 每池间隔 800–1200ms。
- **429 退避**：指数退避 + `Retry-After` + jitter（现有 `backfill-gecko-ohlcv.js` 的 `geckoGet()` 已实现，保留）。429 时暂停整类任务 60s 再试。
- **熔断降级**：连续 3 次 429 → 熔断该源 10 分钟（半开试探）；连续失败 2 轮 → 停止 + 上报 COO。**优先级降级顺序**：全量池快照（生老病死/筛池，最高）> 分钟 σ > 池详情。限流时先停 σ、保快照。
- **不中断保证**：σ 是「可降级」任务（σ 变化慢，晚几小时不影响收益反推），429 时把 σ 刷新周期从 4h 放宽到 12h，永不阻塞快照主链路。

#### 3.2.3 全量快照 vs 深拉历史——分频次解耦

| 层 | 对象 | 频率 | 用途 |
|---|---|---|---|
| 全量快照（轻量） | 全部 ~200 池 | Gecko 5min | 生老病死 + 筛池候选 |
| 深拉历史（重） | 仅 tracked ~30 池 | The Graph 1h/1d + Gecko 分钟 σ | 收益反推 + 回测 |

二者**完全解耦**：全量快照只喂 `defi_pools` 和筛池；深拉只针对筛出的 tracked 池。筛池结果变化 → 新增池触发一次历史回补（进 tracked 集）、退池池标记 `last_seen_at`（停增量）。

### 3.3 难题二：历史回补 + 增量保存如何共存

**核心机制：每池每粒度游标 + 重叠重拉（overlap）+ UPSERT 幂等 + 单源单写。**

#### 3.3.1 游标设计

新增一张 `ingest_cursor` 表（显式游标，比从 pool_axis 反推 MAX(time) 更可靠，因为要区分「回补完成」与「增量水位」两个状态）：

```sql
CREATE TABLE IF NOT EXISTS ingest_cursor (
  pool_id    TEXT NOT NULL,     -- join key：小写 0x 地址
  timeframe  TEXT NOT NULL,     -- '1h' | '1d'
  source     TEXT NOT NULL,     -- 'thegraph'（1h/1d 轴单源）
  last_time  INTEGER NOT NULL,  -- 已成功拉到的最新桶 time（秒）
  backfilled INTEGER DEFAULT 0, -- 0=历史回补未完成 1=已完成转入增量
  updated_at INTEGER,
  PRIMARY KEY (pool_id, timeframe, source)
);
```

> 注：Gecko 5min 快照流走 `defi_pools` 追加表，靠 `snapshot_ts` 排序，不需要此游标；分钟 σ 是瞬态不落库，也无需游标。游标只服务 1h/1d 轴。

#### 3.3.2 两阶段无缝交接

```
阶段 A 历史回补（一次性）：
  for each tracked pool P, tf in ['1h','1d']:
    cur = read_cursor(P,tf)
    rows = fetch_graph(P, tf, gte=cur.last_time)   # 从游标续拉，分页到 now
    upsert_axis(P, tf, rows)                        # UPSERT 幂等
    if 追到 now: cur.backfilled = 1
    cur.last_time = max(rows.time)                 # 持久化游标（中断→下次续拉）

阶段 B 增量（持续）：
  for each tracked pool P, tf in ['1h','1d']:
    cur = read_cursor(P,tf)
    gte = cur.last_time - OVERLAP[tf]              # 重叠重拉，见下
    rows = fetch_graph(P, tf, gte=gte)
    upsert_axis(P, tf, rows)
    cur.last_time = max(rows.time)                 # 推进水位
```

**OVERLAP（重叠窗口）定稿：** `OVERLAP['1h'] = 2*3600`，`OVERLAP['1d'] = 86400`。
- 作用①：**窗口期交接**——回补追到 T_cut 时，增量首次跑从 `T_cut − OVERLAP` 重拉，把回补期间「未定型的最近桶」重新 UPSERT 覆盖，缝隙消失。
- 作用②：**容错**——每轮永远重拉最近 2h/1d，任何单次中断漏的桶在下一轮被覆盖。
- **结论：overlap 重拉 + UPSERT 幂等 = 无缝交接，不需要精确对齐游标边界。**

#### 3.3.3 回补规模（180 天）

| 粒度 | 行数 | 查询次数/池 |
|---|---|---|
| 1d（全历史 gte=0，截到 180 天） | ≈180 | 1（<1000） |
| 1h（180 天） | 180×24=4,320 | 5（1000/页） |
| Pool 实体（元数据 6 字段） | 1 | 1 |
| **合计** | | **7 查询/池** |

30 池 ≈ 210 次查询，300ms 间隔 + 退避，**几十分钟内跑完**，不构成限流压力。

#### 3.3.4 防冲突

- **推荐顺序**：先跑完一次性回补，再启动增量（回补是离线 CLI，增量是常驻）。
- **若并行**：better-sqlite3 单写连接天然串行 + UPSERT 幂等 → 并行不产生重复行，只多耗一点查询量，无害。故「先回补后增量」是推荐而非硬约束。
- **跨进程防重复**：加 `ingest_lock` 表（`name PK, locked_by, locked_until`）做跨进程互斥，防止 cron 与常驻进程同时跑同一任务（现有 `inFlight` 只防单进程内并发）。

### 3.4 难题三：断档怎么补全

**一套机制解决三件事：游标断点续跑 + overlap 兜底 + 每日缺口扫描 + 定向回填。**

#### 3.4.1 断点续跑（任务挂/被限流中断后重启）

- 游标 `last_time` 每成功写入一批就持久化（同一事务里推进）。
- 重启后从 `last_time` 续拉，UPSERT 幂等 → **不重**（已落库的行被覆盖而非新增）、**不漏**（last_time 之前均已落库）。
- 中断点若恰好在「某桶拉了一半」，下轮 overlap 重拉覆盖该桶 → 不会半截数据。

#### 3.4.2 缺失桶检测（每日缺口扫描）

每天低峰（UTC 03:00）跑一次缺口扫描，对每个 tracked 池、每个粒度排序后扫相邻桶间隔：

```
for each tracked pool P:
  for tf in ['1h','1d']:
    step = (tf=='1h') ? 3600 : 86400
    times = SELECT time FROM pool_axis WHERE pool_id=P AND timeframe=tf ORDER BY time
    for i in 1..len(times)-1:
      gap = times[i] - times[i-1]
      if gap > step
         and times[i-1] >= P.created_at          # 池创建前不算缺口
         and times[i]   <= P.last_seen_at        # 池死亡后不算缺口
         and P 未标记 dead:
        enqueue_backfill(P, tf, times[i-1]+step, times[i]-step)
```

**关键区分（真缺口 vs 假缺口）**：The Graph 的 PoolHourData 只在「该小时有 swap/流动性变动」时才生成实体，**安静小时可能本就无数据**。所以缺口分两类：
- **真缺口**（我们该拉没拉，如任务宕机）：The Graph 有数据，回填能补上。
- **假缺口**（subgraph 本就无该小时实体）：回填查不到，不算失败。

**处理方式**：回填直接「重查 The Graph 该区间」——查得到就 UPSERT 补上；查不到（空）就标记该缺口为 `source-empty`，跳过，后续扫描不再重复尝试。**「重查源」是通用解药，无需预先区分真假缺口。**

#### 3.4.3 定向回填

```
for each gap in queue（按「缺口越大越先、时间越新越先」排序）:
  rows = fetch_graph(P, tf, gte=gap.start, lte=gap.end)  # 按区间查，跨页分页
  upsert_axis(P, tf, rows)
  if rows 为空: mark gap source-empty
  受全局预算帽 + 令牌桶约束
```

#### 3.4.4 静默小时的 TVL 连续性（提示算法层）

数据层只存 The Graph 实际返回的桶；安静小时无 TVL/fees 桶是正常的。算法层做**前向填充**：TVL 用最近已知值延续、fees 按 0、volume 按 0，保证 1h 轴收益序列连续。这是算法层职责，数据层只需保证「有活动的桶一个不漏」。

#### 3.4.5 defi_pools 快照流的断档

defi_pools 是「向前攒 TVL 近似层」非严格回测轴，漏几个 5min 周期可接受（严格回测用 pool_axis）。可选：检测 `snapshot_ts` 间隔 > 10min 时告警（不强制补）。

### 3.5 表结构字段补全（8 字段，定稿）

#### 3.5.1 pool_meta 补 6 字段

| 字段 | 类型 | 来源（The Graph Pool 实体） | 对齐方式 |
|---|---|---|---|
| token0_address | TEXT | `Pool.token0.id` | toLowerCase + 补 0x 前缀（对齐 pool_id） |
| token1_address | TEXT | `Pool.token1.id` | 同上 |
| token0_symbol | TEXT | `Pool.token0.symbol` | 直接 |
| token1_symbol | TEXT | `Pool.token1.symbol` | 直接 |
| token0_decimals | INTEGER | `Pool.token0.decimals` | parseInt |
| token1_decimals | INTEGER | `Pool.token1.decimals` | parseInt |

> **顺序一致性警告**：Uniswap 的 token0/token1 按「地址排序」，Gecko 的 base/quote 按「展示顺序」，二者**可能不一致**。规则：算法层以 token0/token1 + sqrt_price 为唯一计算依据；base/quote 仅前端展示。实现第 1 步冒烟验证「token0_symbol 与 base/quote 是否同序」，不一致则前端展示时按地址重排。

#### 3.5.2 pool_axis 补 2 字段

| 字段 | 类型 | 来源（poolHourDatas/poolDayDatas） | 对齐方式 |
|---|---|---|---|
| liquidity | REAL | `liquidity`（BigInt，字符串） | parseFloat，可 null |
| sqrt_price | REAL | `sqrtPrice`（BigInt，Q64.96） | parseFloat；价格 = `(sqrt_price / 2^96)^2` |

> `sqrtPrice` 是 Q64.96 定点（量级 ~2^96），float64 相对误差 ~1e-13，对收益/IL 计算可忽略；若算法层要求精确，改存 TEXT 保留原始 BigInt 字符串。

#### 3.5.3 DDL（SQLite ALTER TABLE ADD COLUMN，增量加列，不重建表）

```sql
ALTER TABLE pool_meta ADD COLUMN token0_address TEXT;
ALTER TABLE pool_meta ADD COLUMN token1_address TEXT;
ALTER TABLE pool_meta ADD COLUMN token0_symbol TEXT;
ALTER TABLE pool_meta ADD COLUMN token1_symbol TEXT;
ALTER TABLE pool_meta ADD COLUMN token0_decimals INTEGER;
ALTER TABLE pool_meta ADD COLUMN token1_decimals INTEGER;
ALTER TABLE pool_axis ADD COLUMN liquidity REAL;
ALTER TABLE pool_axis ADD COLUMN sqrt_price REAL;
```

> 注意：现有 `CREATE TABLE IF NOT EXISTS` 不会给已存在的库加新列，必须用 `ALTER TABLE ADD COLUMN`（或写迁移脚本判断列是否存在）。

#### 3.5.4 The Graph 查询扩展（8 字段来源）

```graphql
# Pool 实体（元数据 6 字段，一次性）
pool(id: $id) {
  id feeTier
  token0 { id symbol decimals }
  token1 { id symbol decimals }
  totalValueLockedUSD liquidity sqrtPrice
}
# poolHourDatas / poolDayDatas（加 liquidity + sqrtPrice）
poolHourDatas(...) {
  periodStartUnix tvlUSD feesUSD volumeUSD open close high low liquidity sqrtPrice
}
poolDayDatas(...) {
  date tvlUSD feesUSD volumeUSD open close high low liquidity sqrtPrice
}
```

#### 3.5.5 时间轴归一化（关键修复）

| 粒度 | 源字段 | 入库 time 规则 |
|---|---|---|
| 1h | `periodStartUnix`（秒） | 直接存，防御性 `floor(ts/3600)*3600` |
| 1d | `date`（**天数**） | **`date × 86400`** 转秒级，再防御性 `floor(ts/86400)*86400` |

> ⚠️ 现有 `fetchByField` 对日级 `date` 直接 `parseInt` 存 time，1d 桶会存成 ≈19900 的天数，与 1h 桶（秒级）量级错位，且无法与 Gecko 日级柱合入同一 UNIQUE 行。**这是必须修的正确性问题。**

#### 3.5.6 列所有权（单源，无冲突）

1h/1d 轴由 The Graph 单源写入，pool_axis 的 8 个时变字段（open/high/low/close/volume_usd/tvl_usd/fees_usd/liquidity/sqrt_price）全部由 `backfill-graph-pools.js` / `incr-graph-pools.js` 写入；`turnover = volume_usd / tvl_usd` 在写入时派生（建议算法层读时重算，避免双写源导致 stale）。Gecko 不再写 pool_axis（`backfill-gecko-ohlcv.js` 转型为「分钟 σ 瞬态拉取」）。

### 3.6 筛池逻辑修正（抓热度币，定稿）

**两段式管道：先硬过滤排除无意义池，再按热度分排序。**

#### 3.6.1 硬过滤（排除层）

| 规则 | 阈值 | 作用 |
|---|---|---|
| 排除稳定币对 | `base ∈ STABLECOINS AND quote ∈ STABLECOINS` | 杀掉 USDC/USDT 等无意义对 |
| TVL 下限 | `tvl_usd ≥ 50,000`（$5 万） | 过滤灰尘池（小池换手虚高） |
| 地址数下限 | `unique_addresses ≥ 30`（24h 买卖独立地址） | 反 DOLO/CHIP/KINGPINS 对倒刷量 |
| 换手率区间 | `1 ≤ turnover ≤ 30` | 冷池下限 / 刷量上限 |

**STABLECOINS 集合（可维护常量）**：`USDC, USDT, DAI, FRAX, TUSD, USDD, BUSD, GUSD, LUSD, sUSD, FDUSD, USDe, PYUSD`。新稳定币（RLUSD、USD1 等）需持续维护，否则会重新混入。

#### 3.6.2 排序 + 选取

硬过滤后剩下的池，换手率已「真实」（大池 + 足够地址），再按综合热度分排序：

```
heat = turnover × ln(1 + unique_addresses) × ln(1 + tvl_usd)
```

- **tracked 池（深拉历史 + 增量 + 收益计算）**：`heat` 降序取 top N（**N=30**，可配）。
- **watchlist 池（只快照 + 生老病死 + 新池发现）**：top M（**M=100**）。

> 排序键以「换手率」为主、地址数/TVL 作可信度权重，保证「窄区间高换手」的热度币排前，同时小池虚高换手率被 TVL 下限 + 地址数下限 + 换手上限三重过滤掉。

#### 3.6.3 现有 defi.js 的改动点（交 developer）

`modules/defi.js` 的 `/pools` 路由默认 `sort=turnover` 且无稳定币排除 → 改为：`normalize()` 里加 `is_stable_pair` 判定，路由先 `filter(!is_stable_pair && tvl>=MIN_TVL && addr>=MIN_ADDR && 1<=turnover<=MAX)`，再按 heat 排序。

### 3.7 增量任务调度设计（定稿）

| 任务 | 频率 | 说明 |
|---|---|---|
| Gecko 全量池快照 | 每 5 分钟 | `defi.js` 已内置 timer，保持不变 |
| Gecko 分钟 OHLCV（σ） | 每 4 小时/池 | 拉最近 24h 1m 柱，算 σ，丢弃原始柱；429 降级 12h |
| The Graph 小时级增量 | 每小时 1 次（整点后 +5min） | 拉近 2h poolHourDatas，UPSERT 1h |
| The Graph 日级增量 | 每天 4 次（UTC 00/06/12/18 后 +15min） | 拉当日 poolDayDatas，UPSERT 1d |
| The Graph 元数据刷新 | 每天 1 次 | Pool 实体 token0/token1/liquidity/sqrtPrice 当前值 |
| 缺口扫描 + 回填 | 每天 1 次（UTC 03:00） | 扫 gap → 定向回填 |

**幂等与防重复（四重保障）：**
1. `pool_axis UNIQUE(pool_id,timeframe,time)` + UPSERT → 重跑零重复（已验证）。
2. 游标 `last_time` 持久化 → 每次从游标续拉，不重复拉已落库历史。
3. `inFlight`（进程内）+ `ingest_lock` 表（跨进程）→ 防并发重复执行。
4. 单源单写（The Graph 独占 pool_axis 时变字段）→ 无双写源冲突。

**部署形态**：推荐并入 `server.js` 常驻进程（require 时启动 setInterval，与 `defi.js` 5min timer 同模式，`.unref()` 不阻塞退出）；一次性回补脚本保持独立 CLI（`--dry-run`/`--pools`/`--sleep` 参数沿用现有骨架）。

---

## 4. 风险与取舍

1. **The Graph 计费单位**：去中心化网关按「查询复杂度」计 units，可能 >1 单位/请求。预算表按「1 查询=1 单位」估算，实施第 1 步实测校正；若 units 翻倍仍留 ~32% 余量，可承受。
2. **日级 `date` 单位 bug**：现有代码把「天数」当「秒」存，1d/1h 时间轴错位。必须 `×86400` 修复，且已入库的 1d 数据可能需重灌（实施时先查存量再决定重灌范围）。
3. **Gecko 429 突发**：无公开硬限额，令牌桶 + 熔断 + 「保快照停 σ」降级兜底；σ 可延迟不影响收益反推。
4. **稳定币集合维护**：靠 symbol 集合识别，新稳定币漏加会重新混入稳定币对。需定期维护，或用地址白名单（更准但更重）。
5. **幸存者偏差**：The Graph 可回补已死池，Gecko 记录生老病死，叠加为当前最优，但历史已彻底消失的池仍缺失——声明为已知局限，无法 100% 消除。
6. **token0/token1 vs base/quote 顺序**：可能不一致，算法层以 token0/token1 + sqrt_price 为准，base/quote 仅展示。
7. **单源 vs 双源取舍**：本方案推荐 The Graph 单源喂 1h/1d 轴（覆盖需求 v2「price/volume=Gecko」表述），换 zero 对齐风险 + 省 Gecko 限流。若未来必须存 USD 历史价，退回双源（Gecko 喂 OHLC/volume + The Graph 喂 tvl/fees/liquidity/sqrt_price），代价是跨源时间对齐 + 列所有权拆成两条 UPSERT 路径。
8. **静默小时无桶**：subgraph 只在有活动时生成 PoolHourData，安静小时天然无桶。算法层前向填充 TVL、fees/volume 按 0 处理，数据层保证「有活动桶一个不漏」。

---

## 5. 实施步骤（交 COO 派单）

1. **冒烟验证**（developer，约 30min）：The Graph 单次查询实测 (a) poolHourDatas/poolDayDatas 的 liquidity/sqrtPrice 字段存在且为 BigInt 字符串；(b) poolDayDatas.date 是「天数」需 ×86400；(c) Pool 实体 token0/token1 六字段；(d) 单次查询 units 消耗。失败即熔断上报。
2. **DDL 迁移**：`ALTER TABLE` 加 8 字段；新建 `ingest_cursor`、`ingest_ledger`（预算计数）、`ingest_lock` 三张辅助表。
3. **`modules/thegraph.js` 扩展**：`fetchByField` 加 liquidity/sqrtPrice；`fetchPool` 加 token0/token1 全字段；日级 time ×86400 归一化。
4. **回补脚本改造**：`backfill-graph-pools.js` 加游标持久化 + 断点续跑 + 8 字段写入 + 单源单写（含 pool_meta 6 字段）。
5. **筛池逻辑**：STABLECOINS 集合 + 硬过滤 + heat 排序 → tracked 池（改 `modules/defi.js`）。
6. **增量调度**：`incr-graph-pools.js` 改小时级「每小时」、日级「每天 4 次」，加游标 + 锁；并入 server 常驻；新增「分钟 σ 瞬态拉取」任务。
7. **缺口巡检 + 回填**：每日扫描脚本 + 定向回填队列。
8. **tester 验证**：UNIQUE 无重复、8 字段落库、1h/1d time 单位一致（1d 为秒级）、筛池结果排除稳定币对、断点续跑重跑零重复、限流下不中断快照主链路。

---

## 附：执行摘要（给 CEO，≤300 字）

数据层三大难题的解法已定稿，全部落在可执行机制上：

**限流**：The Graph 小时级从「每 5 分钟」改为「每小时」，稳态月耗 ~3.2 万/10 万额度（32%），余 68% 安全垫；Gecko 用全局令牌桶（≤25 req/min）+ 熔断降级，限流时「保快照、停 σ」，主链路不中断。

**回补+增量共存**：每池每粒度游标持久化，回补追到当前后，增量用 2h/1d 重叠窗口重拉 + UPSERT 幂等，时间轴无缝交接、零重复。

**断档补全**：游标断点续跑 + 每日缺口扫描 + 定向重查回填，安静小时自动识别为「源无数据」不误报。

**同时定稿**：8 字段补全（The Graph 一条查询零成本）；筛池改为「排除稳定币对 + TVL≥5万 + 地址≥30 + 换手 1~30」后按热度取 top30；粒度 1h 基准/1d 宏观/分钟只算 σ 不落库。另发现现有代码日级时间字段存的是「天数」非秒级，需 ×86400 修复，否则 1d/1h 时间轴错位。方案已落盘，请 COO 派单实现。
