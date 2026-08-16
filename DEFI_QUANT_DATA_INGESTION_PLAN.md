# DeFi 量化「GeckoTerminal + The Graph」双源历史数据接入方案

> 版本：v1（架构师产出）
> 日期：2026-08-16
> 状态：待 COO 派单 → developer 实现 / tester 验证
> 边界：本文只出方案，不写业务代码、不改业务文件、不跑部署。

---

## 0. 结论速览（两个关键问题的直接回答）

**问题①：The Graph 的 pool id 与 Gecko 的 pool address 是否同一个 0x 地址，能否直接 join？**

**是，两者是同一个 0x 池地址，可以直接 join。**

- Gecko 侧：`pool_address` = `0xe0554a476a092703abdb3ef35c80e0d76d32939f`（0x 开头的池合约地址）；`pool.id` = `eth_0xe0554a...`（= 网络前缀 `eth_` + 下划线 + 同一个小写地址）。
- The Graph 侧（Uniswap V3 subgraph）：`Pool.id` 就是池合约地址本身，小写 0x hex（官方 schema 定义，Pool 实体以池合约地址为主键）。
- **join key = 小写、去 0x 前缀的地址**：
  - 从 Gecko `pool_address` 取 → `lowercase` + 去掉 `0x` 前缀；
  - 从 Gecko `pool.id` 取 → 剥掉 `"{network}_"` 前缀；
  - 与 The Graph `Pool.id`（已小写）直接 `=` 比对。

⚠️ **范围限制**：当前 The Graph subgraph 只覆盖 **Uniswap V3 / Ethereum**。现有 `pancakeswap-v3-bsc` 池不在该 subgraph 内，其历史 TVL/fees 无法通过本 subgraph 回补（只能保留 Gecko 当前快照）。故本方案的 join 仅对 `dex=uniswap_v3 AND network=ethereum` 的池子成立。

**问题②：历史回补 + 增量更新的频率设计？**

- **历史回补（backfill）**：一次性脚本，逐池拉 `poolDayDatas`（日级，全历史）+ `poolHourDatas`（小时级，近 N 天，受单次 1000 条分页约束）。跑一次即可，无需常驻。
- **增量更新（incremental）**：常驻定时任务，**小时级每 5 分钟**拉一次「最近 1~2 小时」的 `poolHourDatas`（对齐 Gecko 现有 5 分钟快照周期）；**日级每 1 小时**补一次当日 `poolDayDatas`。用唯一键 `UNIQUE(pool_id, timeframe, time)` 做 UPSERT 防重、天然幂等。

---

## 1. 现状梳理（第 1 步产出）

已读真实代码，梳理如下：

### 1.1 现有 DeFi 采集（`modules/defi.js`）
- 独立 SQLite 库 **`data/defi.db`**（与主库 `data/dashboard.db` 分离）。
- 单表 **`defi_pools`**：**追加式快照表**（每次拉取新增一行 + `snapshot_ts`），无历史 TVL 语义，靠重复 append 累积快照。
- 数据源：2 个 Gecko 端点（`uniswap_v3/eth`、`pancakeswap-v3-bsc`），各取 `per_page=100`（TOP 100 池）。
- 字段：`pool_id`（Gecko id=`eth_0x..`）、`pool_address`（0x 地址）、`name/dex/network/base/quote/fee_tier`、`price_usd`、`tvl_usd`（=Gecko `reserve_in_usd` 当前快照）、`volume_24h_usd`、`turnover`、`tx_24h`、`unique_addresses`、`risk_score/fake_liquidity/reason`（自研假流动性评分）、`snapshot_ts`。
- 节奏：**5 分钟**主动快照定时器 + 5 分钟内存缓存 TTL + in-flight 并发去重 + WAL + 每 5 分钟 PASSIVE checkpoint。
- 路由：`GET /api/defi/pools`、`GET /api/defi/llama`。

### 1.2 建表层（`db/index.js`，主库 dashboard.db）
- 已有两张「v2 对齐设计」表，**正是为 DeFi 量化历史数据预留的**：
  - **`pool_meta`**（静态，每池一行）：`pool_id` PK、`pool_address`、`dex/network/base/quote/fee_tier`、`created_at/first_seen_at/last_seen_at`。
  - **`pool_axis`**（时变，池 × 粒度）：`pool_id`、`timeframe`、`time`、OHLC、`volume_usd/tvl_usd/fees_usd/turnover`，`UNIQUE(pool_id, timeframe, time)`。
- 注意：`pool_axis` 已含 `fees_usd` / `tvl_usd` / `volume_usd`，**与 The Graph `poolHourDatas/poolDayDatas` 的 `tvlUSD/feesUSD/volumeUSD` 字段一一对应**。

### 1.3 挂载（`server.js`）
- `app.use('/api/defi', require('./modules/defi'))`；顶部 `require('./db')`（dashboard.db 被常驻加载，被动 checkpoint 定时器随之生效）。

### 1.4 回补脚本参考（`scripts/backfill-klines.js`）
- Binance 现货 K 线回补，已有可复用的**分页拉取 + 按 time 去重 + 归一化 + CLI 参数 + dry-run** 模式；其 `getAssetsFromDb()` 已示范「从 defi_pools 读 base/quote 清单」。

### 1.5 已确认的矛盾（需在方案中明确取舍）
- **两套表并存未统一**：`defi.db.defi_pools`（Gecko 实时快照 + 风险评分）与 `dashboard.db.pool_meta/pool_axis`（v2 对齐历史层）并存，尚无明确分工。本方案不强行二选一，而是**明确分工**（见下）。

---

## 2. 可复用清单（第 1 步产出）

| 可复用项 | 位置 | 用途 |
|---|---|---|
| `pool_meta` / `pool_axis` 表 | `db/index.js` | The Graph 历史数据落库目标表（零新表） |
| `UNIQUE(pool_id,timeframe,time)` | `pool_axis` | 增量 UPSERT 天然幂等防重 |
| Gecko 池清单 + `pool_address` | `defi_pools` / `defi-pools.json` | 生成 The Graph 查询的池地址清单（仅 uniswap_v3/eth） |
| WAL + 被动 checkpoint 模式 | `db/index.js` / `defi.js` | 新模块照抄，避免巡检误报「数据停滞」 |
| 分页 + 去重 + dry-run CLI 模式 | `scripts/backfill-klines.js` | 历史回补脚本骨架 |
| The Graph API key | `secrets/thegraph.key` | 新模块读取，组装查询端点 |
| `snapshotInFlight` 去重 + 定时器 | `modules/defi.js` | 增量定时任务防并发/防重复拉取模式 |

---

## 3. 方案设计（第 2 步产出，共 2 个方案）

### 方案 1（推荐）：复用 `dashboard.db` 的 `pool_meta` + `pool_axis`，The Graph 历史数据直接落 v2 对齐层

**分工定位：**
- `pool_meta` = 池身份静态层（Gecko 提供清单 + 0x 地址 + base/quote/fee 归一化）。
- `pool_axis` = 时变历史层（The Graph 提供 `timeframe='1h'`（来自 poolHourDatas）与 `timeframe='1d'`（来自 poolDayDatas））。
- `defi_pools`（defi.db）= **保留不动**，继续作为「Gecko 实时快照 + 假流动性风险评分」层，与历史回测层职责分离，不迁移、不合并。

**优点：**
1. 零新表：`pool_axis` 的 `tvl_usd/fees_usd/volume_usd` 字段与 The Graph 字段一一对应，直接用。
2. 唯一键已内置，增量 UPSERT 天然幂等，回补重跑不会产生重复行。
3. 主库统一（dashboard.db 已被 server/巡检监控），历史数据与 whale/news 等共用一套监控口径。
4. 与早期 v2 需求设计对齐，未来扩展 `pool_axis` 加字段/粒度最省事。

**缺点：**
1. 两套表（defi_pools vs pool_axis）并存问题**仍然存在**，只是「明确分工」而非「合并」，未来若要彻底统一仍需一次迁移。
2. `pool_meta.pool_id` 是主键，需定义清楚存「Gecko id（`eth_0x..`）」还是「裸 0x 地址」，否则 join 语义混淆（建议：`pool_id` 存裸小写 0x 地址，另存 `pool_address` 带 0x 前缀，`dex/network` 区分来源）。

---

### 方案 2：新建独立历史库/表 `thegraph_pool_history`，与现有两套表完全解耦

在 `data/` 下新建独立表（或独立 `defi_history.db`），字段自行定义，不碰 `defi_pools` 也不碰 `pool_axis`。

**优点：**
1. 完全解耦，迁移风险最低，绝不破坏现有 defi_pools 与 pool_meta/pool_axis。
2. 表结构可自由裁剪，不必迁就 v2 设计字段。

**缺点：**
1. **又新增一套表**（系统内将并存三套 DeFi 表），表设计矛盾进一步加剧，后期合并成本最高。
2. 与 `pool_axis` 字段/唯一键逻辑重复，维护两套几乎一样的「池 × 时间」逻辑。
3. pool id 映射、UPSERT、checkpoint 等逻辑全部要重写，不能复用 `db/index.js` 已建好的层。

---

## 4. 结论与推荐（第 3 步产出）

**推荐：方案 1**。理由：`pool_axis` 就是为这个场景预留的，The Graph 字段零改造、唯一键幂等、主库统一；方案 2 会制造第三套表、增加长期合并成本，收益仅「短期解耦」，不值当。

---

## 5. 数据流图（ASCII）

```
┌───────────────────────────┐        ┌─────────────────────────────┐
│  GeckoTerminal (免费)      │        │  The Graph (Uniswap V3)     │
│  - 当前 TVL 快照           │        │  - poolHourDatas (小时级)    │
│  - 分钟 OHLCV             │        │    tvlUSD/feesUSD/volumeUSD  │
│  - 24h volume/tx/地址数    │        │  - poolDayDatas  (日级)      │
│  - 无历史 TVL             │        │    tvlUSD/feesUSD/volumeUSD  │
└────────────┬──────────────┘        └──────────────┬──────────────┘
             │  5min 快照                             │  backfill(一次性)
             │  (modules/defi.js)                     │  + 增量 5min/1h
             ▼                                        ▼
   ┌───────────────────┐              ┌──────────────────────────┐
   │ defi.db           │              │ dashboard.db             │
   │  defi_pools       │              │  pool_meta (静态身份)     │
   │  (实时快照+风险)   │              │  pool_axis (时变历史)     │
   └───────────────────┘              │   ├ timeframe='1h'        │
                                      │   └ timeframe='1d'        │
                                      └──────────────────────────┘
             │  join key = 小写 0x 地址（去 0x 前缀）
             └──────────────────────────────────────────────────────►
                     pool_meta.pool_id == The Graph Pool.id
```

**数据流说明：**
1. Gecko 侧照旧走 `modules/defi.js`，只负责「当前快照 + 风险评分」，落 `defi.db.defi_pools`（不动）。
2. The Graph 侧新增 `modules/thegraph.js`（读 key + 封装 GraphQL 查询）：
   - **回补脚本** `scripts/backfill-graph-pools.js`：从 `defi_pools` 取 `dex=uniswap_v3 AND network=ethereum` 的 distinct 池地址 → 逐池拉 poolDayDatas/poolHourDatas → 写 `pool_axis`。
   - **增量任务**：常驻定时，小时级每 5 分钟、日级每 1 小时，拉最近桶 → UPSERT `pool_axis`。
3. `pool_meta` 由 Gecko 池清单 + 归一化逻辑（小写地址、fee tier 映射）UPSERT 维护。

---

## 6. 表结构 DDL

以下 DDL 基于 `db/index.js` **已有表**（方案 1 零新表，仅补一个索引）；`pool_axis` 字段已覆盖 The Graph 需求。

```sql
-- 静态身份层（已存在，复用）
CREATE TABLE IF NOT EXISTS pool_meta (
  pool_id TEXT PRIMARY KEY,          -- 建议存裸小写 0x 地址（join key）
  pool_address TEXT,                 -- 带 0x 前缀的地址（Gecko 原值，便于展示）
  dex TEXT,
  network TEXT,
  base TEXT,
  quote TEXT,
  fee_tier TEXT,                     -- 归一化为 "0.01%" / "0.05%" / "0.3%" / "1%"
  created_at INTEGER,
  first_seen_at INTEGER,
  last_seen_at INTEGER
);

-- 时变历史层（已存在，复用；The Graph 数据落这里）
CREATE TABLE IF NOT EXISTS pool_axis (
  pool_id TEXT NOT NULL,             -- join key：小写 0x 地址
  timeframe TEXT NOT NULL,           -- '1h' | '1d'
  time INTEGER NOT NULL,             -- periodStartUnix（秒级，桶起点）
  open REAL,
  high REAL,
  low REAL,
  close REAL,
  volume_usd REAL,                   -- ← The Graph volumeUSD
  tvl_usd REAL,                      -- ← The Graph tvlUSD
  fees_usd REAL,                     -- ← The Graph feesUSD
  turnover REAL,
  FOREIGN KEY (pool_id) REFERENCES pool_meta(pool_id),
  UNIQUE (pool_id, timeframe, time)  -- 增量 UPSERT 幂等键
);

-- 建议补充索引（现有仅有 idx_pool_axis_time；UNIQUE 已覆盖 pool_id+timeframe+time 前缀）
CREATE INDEX IF NOT EXISTS idx_pool_axis_tf_time ON pool_axis(timeframe, time);
```

> 说明：The Graph 的 `poolHourDatas` 中 OHLC 字段（open/close/high/low/periodStartUnix）可直接映射 `pool_axis` 的 OHLC；若无 OHLC 需求，可只填 volume/tvl/fees + time。`turnover` 可推导（volume/tvl）或留空。

---

## 7. Pool id 映射方案（重点）

**映射规则（统一 `toPoolKey` 函数）：**

| 来源 | 原始值示例 | 归一化 join key |
|---|---|---|
| Gecko `pool_address` | `0xe0554a476a...` | `e0554a476a...`（去 0x、小写） |
| Gecko `pool.id` | `eth_0xe0554a476a...` | `e0554a476a...`（剥 `eth_` 前缀、去 0x、小写） |
| The Graph `Pool.id` | `e0554a476a...`（小写） | `e0554a476a...`（直接用） |

**关键注意点：**
1. **大小写统一**：Gecko `pool_address` 可能是 EIP-55 校验和混合大小写，The Graph `Pool.id` 恒为小写 → 必须统一 `toLowerCase()`。
2. **前缀剥离**：Gecko `pool.id` 的 `{network}_` 前缀需按 `network`（eth/bsc）动态剥离；更稳妥的做法是**只信 `pool_address`**，不用 `pool.id` 做映射。
3. **fee tier 单位差异**：The Graph 的 `feeTier` 是整数（100/500/3000/10000，单位 1e-6），Gecko 是百分比字符串（"0.01%"/"0.05%"/"0.3%"/"1%"）。入库 `pool_meta.fee_tier` 需统一为百分比字符串：`feeTier / 10000 → "x%"`。
4. **范围**：join 仅对 `uniswap_v3/ethereum` 成立；`pancakeswap-v3-bsc` 需另找 BSC subgraph（本方案暂不覆盖，列为风险）。

---

## 8. The Graph 查询样例（文档用，非业务代码）

```
POST https://gateway.thegraph.com/api/{key}/subgraphs/id/5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV

query {
  poolHourDatas(
    where: { pool: "e0554a476a092703abdb3ef35c80e0d76d32939f",
             periodStartUnix_gte: <ts> }
    orderBy: periodStartUnix, orderDirection: asc
    first: 1000
  ) {
    periodStartUnix
    tvlUSD feesUSD volumeUSD
    open close high low
  }
  poolDayDatas(...) { ... }
}
```

---

## 9. 风险点

1. **subgraph 只覆盖 Uniswap V3 / Ethereum**：PancakeSwap BSC 池无历史 TVL，量化只能对 uniswap_v3 池做历史回测（回补脚本需显式过滤 `dex/network`，避免空查）。
2. **免费 gateway 速率限制**：回补大量池子需限速 + 429 退避（参考 backfill-klines.js 的 sleep/退避模式），避免被限流。
3. **subgraph 索引延迟**：小时桶在整点后可能延迟几分钟闭合，增量任务需容忍「最近桶值未定型」，允许下一轮覆盖更新（UPSERT 天然支持）。
4. **TVL 口径差异**：The Graph `tvlUSD`（历史时点）与 Gecko `reserve_in_usd`（当前快照）的 USD 计价口径可能略有差异，回测时不要跨源直接比较同一时刻 TVL。
5. **fee tier 单位不一致**：未统一映射会污染 `pool_meta`，需在归一化层集中处理。
6. **两套表并存**：方案 1 是「明确分工」而非「合并」，`defi_pools` 与 `pool_axis` 长期并存，需在文档/代码注释中固化分工，避免后人重复建表。
7. **地址大小写/前缀**：映射不统一会导致 join 失败或重复池行（`pool_meta` 主键重复插入），实现阶段第 1 步需做「用已知 Gecko 地址查 The Graph Pool.id 非空」的冒烟验证。
8. **defi_pools 历史快照膨胀**：Gecko 5 分钟 × 200 池 append 会持续增长，量化若只用 The Graph 历史，可考虑对 defi_pools 做保留策略（非本方案范围，仅提示）。

---

## 10. 实施步骤（交 COO 派单）

1. **冒烟验证 join**：取 1 个已知 Gecko `pool_address`（如 USDC/WETH 0.01% 池）→ lowercase → 用 The Graph 查 `Pool(id: "...")`，确认非空即证明 join 成立（约 1 分钟，失败则熔断上报）。
2. **新增 `modules/thegraph.js`**：读 `secrets/thegraph.key`，封装「单次 GraphQL 查询 + 分页 + 429 退避」，导出 `fetchPoolHourDatas(poolKey, gte)` / `fetchPoolDayDatas(...)`。
3. **归一化工具**：`toPoolKey()`（小写去前缀）、`feeTierToPct()`（整数 → "x%"），照抄 defi.js 的 WAL + PASSIVE checkpoint 模式。
4. **回补脚本 `scripts/backfill-graph-pools.js`**：从 `defi_pools` 取 `dex=uniswap_v3 AND network=ethereum` distinct 地址 → 逐池拉全量 day + 近 N 天 hour → UPSERT `pool_axis` + `pool_meta`；带 `--dry-run`/`--sleep`/`--pools` 参数（复用 backfill-klines.js 骨架）。
5. **增量任务**：常驻定时（或并入 server 启动），小时级每 5 分钟拉最近 1~2 小时 poolHourDatas，日级每 1 小时拉当日 poolDayDatas，UPSERT `pool_axis`。
6. **联调验证**：tester 核对 `pool_axis` 的 `UNIQUE` 不产生重复行、feesUSD 无缺失、timeframe 粒度正确、与 Gecko 地址 join 命中率。

---

## 11. 交付小结

- 现状：Gecko 只有「当前快照 + 风险评分」（defi.db.defi_pools），主库已预留 `pool_meta`+`pool_axis` 历史层（含 fees/tvl/volume 字段），两套表未统一。
- 结论：**复用 `pool_axis`（方案 1）**接 The Graph 历史数据，零新表、唯一键幂等、主库统一。
- 关键确认：**The Graph Pool.id == Gecko pool_address（同一个小写 0x 地址）**，可直接 join（仅 uniswap_v3/ethereum 范围）；回补一次性 + 增量（小时 5 分钟 / 日 1 小时）UPSERT。
