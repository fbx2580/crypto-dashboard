# DeFi 量化 — 数据采集需求文档 v2（2026-08-15 定稿）

> 整合全部讨论 + 架构师字段完整性评估。这是开发的唯一依据。
> 核心变化：数据源从「GeckoTerminal 单源」升级为「GeckoTerminal + Uniswap V3 subgraph + PancakeSwap V3 subgraph」三源。

---

## 一、目标（一句话）
反推 **Uniswap V3 + PancakeSwap V3** 双币 LP（做市）池的真实收益：每投 100u，到底 +多少 / −多少。数据层为「判断妖币行情 + 算收益 + 回测」提供干净、对齐、可追溯的时序。

## 二、数据源组合（三源，缺一不可）

| 数据源 | 角色 | 拉什么 |
|---|---|---|
| **GeckoTerminal**（主源）| 行情 + 身份 | 静态身份、分钟级 OHLCV（价格/成交量）、5 分钟 TVL 快照 |
| **Uniswap V3 subgraph** | 补历史 | 历史 TVL + 历史手续费（日级/小时级）|
| **PancakeSwap V3 subgraph** | 补历史 | 同上（BSC 链）|

**为什么必须三源**：收益公式的分母是 TVL（份额=100u/TVL，换手率=volume/TVL），GeckoTerminal 只有「当前 TVL 快照」，拿不到历史 TVL → 必须靠 subgraph 回补。这是本次评估的致命缺口结论。

## 三、字段需求清单（按收益公式展开）

收益公式：`净收益 = 手续费率 × 换手率 × 份额 − 无常损失 − gas`

| 收益项 | 需要的字段 | 类型 | 数据源 |
|---|---|---|---|
| 手续费率 fee | fee_tier | 静态 | GeckoTerminal 池详情 |
| 换手率 = 成交额÷TVL | volume(t) + TVL(t) | 时变 | volume=GeckoTerminal，TVL=subgraph |
| 份额 = 100u÷TVL | TVL(t) | 时变 | **subgraph（关键）** |
| 无常损失 IL | price(t) 分钟级 | 时变 | GeckoTerminal OHLCV |
| gas | gas 单价参数 + 链 | 快照 | 外部常量 |
| 精确手续费（建议）| feesUSD(t) | 时变 | **subgraph（替代 volume×fee_tier，更准）** |

**必采字段汇总**：
1. pool 身份（address/dex/network/base/quote）— 静态
2. fee_tier — 静态
3. pool_created_at — 静态
4. price(t) 分钟级 — 时变（GeckoTerminal）
5. volume(t) — 时变（GeckoTerminal）
6. **TVL(t) — 时变（subgraph，关键缺口）**
7. **feesUSD(t) — 时变（subgraph，精确手续费）**

## 四、建表对齐设计（两张表）

### 静态表 `pool_meta`（每池一行）
| 字段 | 类型 | 说明 |
|---|---|---|
| pool_id | TEXT PK | 池 id |
| pool_address | TEXT | 合约地址 |
| dex | TEXT | uniswap_v3 / pancakeswap-v3 |
| network | TEXT | eth / bsc |
| base / quote | TEXT | 币种符号 |
| fee_tier | TEXT | 费率档 |
| created_at | INTEGER | 池创建时间戳 |
| first_seen_at | INTEGER | 首次采集（生）|
| last_seen_at | INTEGER | 末次采集（死，NULL=存活）|

### 时变表 `pool_axis`（池×时间粒度，联合唯一 pool_id+timeframe+time）
| 字段 | 类型 | 说明 |
|---|---|---|
| pool_id | TEXT FK | |
| timeframe | TEXT | 1m/5m/15m/1h/1d |
| time | INTEGER | bar 时间戳 |
| open/high/low/close | REAL | base 计价 |
| volume_usd | REAL | 该 bar 成交额 |
| tvl_usd | REAL | 历史 TVL（subgraph 回补）|
| fees_usd | REAL | 历史手续费（subgraph 回补）|
| turnover | REAL | = volume_usd / tvl_usd（派生）|

## 五、采集策略（分三步）

### 第 1 步：历史回拉（一次性）
- GeckoTerminal：全量拉两 dex 池列表 → 每个池看「费率×换手」筛出高价值池 → 只对筛出的池拉 180 天 OHLCV（day+1h 粒度）
- subgraph：对筛出的池，回拉 `PoolDayData.tvlUSD` + `PoolDayData.feesUSD`（日级，+ 可选 `PoolHourData` 小时级）
- **不预先拍「前40」，用策略标准（费率×换手）动态筛**

### 第 2 步：增量采集（持续）
- GeckoTerminal：每 5 分钟全量拉池列表+详情，记录**所有池**的快照 + first_seen/last_seen（生老病死，解决幸存者偏差）
- 对重点池追加最新 OHLCV
- subgraph：定期（如每小时）拉最新 `tvlUSD`/`feesUSD` 追加

### 第 3 步：对齐
- 所有字段按 pool_id + 时间轴对齐存库，增量按同 schema 追加不重复

## 六、卡点与风险（已认，提前声明）
1. **subgraph 最细小时级，无分钟级 TVL** → 收益按「小时」粒度回测（与算法层"每小时基准"一致，可接受）
2. **The Graph 托管服务正下线** → 需申请去中心化 API key
3. **PancakeSwap subgraph 端点需先验证**当前官方地址
4. **幸存者偏差**：subgraph 可回补已死池历史 + GeckoTerminal 增量记录生老病死，叠加为当前最优，无法 100% 消除
5. 手续费口径统一用 `feesUSD`（LP 实际到手），不要与 volume×fee_tier 混用

## 七、分阶段落地
1. **验证阶段（先做）**：开发 curl 验证三个数据源端点连通性 + 字段名（subgraph 端点基于既有知识，必须先实测）
2. **历史回拉**：筛池 → 拉 OHLCV + subgraph 历史
3. **增量采集**：5 分钟全量 + 定期 subgraph 追加
4. **对齐入库**：字段对齐、去重、生老病死记录

## 八、验收标准（开发交付后测）
- 三源端点连通，字段名实测正确
- 静态表：两 dex 双币池入库，fee_tier/created_at 准确
- 时变表：筛出的池 180 天 OHLCV + 历史 TVL/fees 落库，对齐无重复
- 增量：5 分钟一次，新池进 first_seen、消失池标 last_seen
- 换手率 turnover = volume/tvl 计算正确

## 变更记录
- v1（15:47）：初版需求（GeckoTerminal 单源）
- v2（15:57）：整合字段完整性评估，升级三源，补 subgraph 历史 TVL/fees
