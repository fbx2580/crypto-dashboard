# DeFi 量化 — 字段完整性评估（架构师 2026-08-15）

> 结论先行：**GeckoTerminal 单源不够。必须引入 subgraph（Uniswap V3 / PancakeSwap V3）作为第二数据源，否则历史回测的 TVL 与手续费拿不到，收益算不出来。**
> 本文 = 字段需求 → 数据源覆盖 → 缺口 → 补源方案。开发拿到即可落地。

---

## 1. 收益公式字段需求清单

收益公式（按 100u 投某池，粗版）：`fee × 换手率 × 份额 − IL − gas`
其中：换手率 = volume / TVL；份额 = 100u / TVL。**换手率与份额都依赖 TVL，且是时变分母。**

| 收益项 | 展开 | 需要的原始字段 | 类型 | 用途 |
|---|---|---|---|---|
| fee（费率） | fee_tier | fee_tier（0.01%/0.05%/0.3%/1%） | 静态（池详情一次性） | 手续费乘数 |
| 换手率 | volume ÷ TVL | volume(t) **时变** + TVL(t) **时变** | 时变（历史时序） | 每期成交占池子比例 |
| 份额 | 100u ÷ TVL | TVL(t) | **时变（历史时序）** | 100u 占池子比例 |
| IL（无常损失） | f(Δ, σ, 价格路径) | price(t) 分钟级 **时变** + 区间参数 Δ | 时变（历史时序） | 价格波动损失 |
| gas | 每链常量 × rebalance 次数 | gas 单价（静态参数）+ 链 | 静态参数（当前快照够） | 交易成本 |
| 滑点 | f(深度/流动性分布) | tick 级流动性分布（精化可选） | 时变（精化才需） | 建仓成本 |

**精确手续费替代项（强烈建议）**：subgraph 的 `feesUSD(t)` 直接给「该池 LP 实际赚的手续费」，比 `volume × fee_tier` 更准（后者会高估：非全部 volume 落在区间内、协议可能抽 protocolFee、部分 swap 不满额费率）。

**原始必采字段汇总**：
1. pool 身份（address/dex/network/base/quote）— 静态
2. fee_tier — 静态
3. pool_created_at — 静态
4. price(t) 分钟级 — 时变
5. volume(t) 分钟/小时级 — 时变
6. **TVL(t) — 时变（关键缺口）**
7. **feesUSD(t) — 时变（精确手续费，可选但强烈建议）**

---

## 2. GeckoTerminal 覆盖情况

| 字段 | GeckoTerminal 能否给 | 说明 |
|---|---|---|
| pool 身份 / dex / network / base / quote | ✅ 池列表 + 详情 | 静态 |
| fee_tier | ⚠️ 间接 | 从 name 后缀"0.05%"或 `pool_fee_percentage` 解析，需验证字段名 |
| pool_created_at | ✅ 详情 | 静态 |
| price 快照 | ✅ 详情 `base_token_price_usd` | 当前 |
| price 历史 | ✅ OHLCV(1m/5m/15m/1h/1d) | 时变，约 180 天（分钟级可能更短，需实测） |
| volume 历史 | ✅ OHLCV `volume`(USD) + 详情 24h/h6/m5 | 时变 |
| TVL 快照 | ✅ 详情 `reserve_in_usd`（新字段 `liquidity_volume_usd` 更准） | **仅当前快照** |
| **TVL 历史** | ❌ **无** | 只能靠增量 5min 快照从今天起攒 |
| feesUSD 历史 | ❌ **无** | 只能 volume × fee_tier 近似 |
| tick 深度 / active liquidity | ❌ 无 | CLMM 精确份额做不了 |
| gas / 滑点 | ❌ 无 | gas 用外部常量，滑点需 subgraph/RPC |

**核心结论**：GeckoTerminal 覆盖了「价格 + volume + 静态身份」，但**两处硬缺口**：① 历史 TVL；② 历史手续费。这两个恰好是算收益分母与分子的关键，单源无法补。

---

## 3. TVL 历史缺口怎么补（关键）

### Uniswap V3 官方 subgraph —— ✅ 能，且能连手续费一起拿
- 端点（The Graph 托管服务已 deprecated，建议用去中心化网络）：
  - 旧：`https://api.thegraph.com/subgraphs/name/uniswap/uniswap-v3`
  - 去中心化（subgraph id `5zvR82QoaXYFyDEKLZ9t6v9adJpt2hBEyYKVk8SSSPor`）：
    `https://gateway.thegraph.com/api/{API_KEY}/subgraphs/id/5zvR82QoaXYFyDEKLZ9t6v9adJpt2hBEyYKVk8SSSPor`（需 The Graph Studio 免费 API key）
- 关键字段：
  - `Pool.totalValueLockedUSD`（当前 TVL）、`Pool.feesUSD`（累计手续费）、`Pool.liquidity`（active liquidity，CLMM 精确份额用）
  - `PoolDayData.tvlUSD` / `PoolDayData.feesUSD`（**历史日级 TVL + 手续费**）
  - `PoolHourData.tvlUSD` / `PoolHourData.feesUSD`（**历史小时级 TVL + 手续费**）
- 粒度：最细到**小时级**聚合；**无分钟级**聚合（分钟级需自己索引 Swap/Mint/Burn 事件，初期不推荐）。

### PancakeSwap V3 官方 subgraph —— ✅ 能（Uniswap V3 fork，schema 同构）
- 端点（历史托管）：
  - BSC：`https://api.thegraph.com/subgraphs/name/pancakeswap/exchange-v3-bsc`
  - ETH：`https://api.thegraph.com/subgraphs/name/pancakeswap/exchange-v3-eth`
- 字段与 Uniswap 完全同构：`totalValueLockedUSD`、`feesUSD`、`PoolDayData.tvlUSD/feesUSD`、`PoolHourData.tvlUSD/feesUSD`、`liquidity`。
- ⚠️ 需从 PancakeSwap 官方 SDK/文档确认当前自托管 GraphQL 端点（托管服务同样面临下线）。

### 替代方案（若 subgraph 不可用）
- ❌ DefiLlama：`yields.llama.fi/pools`（当前）+ `/chart/{pool}`（历史 APY/TVL），但**只覆盖 yield pools（vaults/借贷），对单池 AMM LP 覆盖差**，粒度日级，不适合本场景。
- ✅ 兜底：用 subgraph/RPC 取 `liquidity` + token0/token1 reserves，再 × 外部价格（Binance/GeckoTerminal）自建 TVL(t)=r0·P0+r1·P1（本质仍是 subgraph，只是自己算）。

---

## 4. 结论：增量采集字段 + 数据源组合

### 必须引入 subgraph 作为第二数据源：**是（必须）**

### 增量采集要采的字段（保证最后算收益够用）

| 数据源 | 采什么字段 | 类型 | 用途 |
|---|---|---|---|
| GeckoTerminal（主源） | 池静态身份 + fee_tier + created_at | 静态 | 池元数据 |
| GeckoTerminal | OHLCV 分钟级 price + volume | 时变 | IL + 分钟级换手率 |
| GeckoTerminal | 全量池 5min TVL 快照（reserve_in_usd） | 时变（攒未来历史） | 生老病死 + 向前攒 TVL |
| **Uniswap V3 subgraph** | `PoolDayData.tvlUSD` + `PoolDayData.feesUSD`（+`PoolHourData` 小时级） | 时变（回补历史） | **历史 TVL + 精确手续费** |
| **PancakeSwap V3 subgraph** | 同上（BSC） | 时变（回补历史） | 同上 |
| （精化可选）subgraph | `Pool.liquidity`（active liquidity）+ tick | 时变 | CLMM 精确份额，替代 100u/TVL |

### 字段完整性结论
- **粗版跑通**：`fee_tier（静态）+ volume(t) + TVL(t) + price(t)` 四件套即可算收益；其中 **volume/price 用 GeckoTerminal，TVL(t) 必须靠 subgraph 回补历史**（GeckoTerminal 只有当前快照，无法回补过去 180 天的 TVL）。
- **精确版**：加 subgraph `feesUSD(t)` 替换 `volume×fee_tier`；加 `liquidity` 替换 `100u/TVL`。
- **最小可用数据源组合 = GeckoTerminal + Uniswap V3 subgraph + PancakeSwap V3 subgraph**，缺 subgraph 则历史回测的收益分母（TVL）无解。

### 风险与取舍
1. subgraph 最细小时级 → 收益按「小时」粒度回测（与算法层"每小时基准"一致），分钟级 TVL 仍缺（可接受，用小时 TVL 插值或沿用当前快照近似）。
2. The Graph 托管服务正在下线 → 需申请去中心化网络 API key；PancakeSwap 端点需先验证当前官方地址。
3. feesUSD 口径 = LP 实际到手（扣 protocolFee），比 volume×fee_tier 更真；回测对齐时两者不能混用，统一用 feesUSD。
4. 幸存者偏差仍在：subgraph 有已死池历史（可回补部分），GeckoTerminal 增量记录生老病死（向前补），两者叠加是当前最优。
