# P2-B 候选池日线字段映射表（6 子图冒烟结论）

> 角色：developer（子代理）· 生成：2026-08-21
> 冒烟脚本：`scripts/_smoke_pool_daily.js`（每个子图各查 1 个候选池，orderBy date desc 取最近若干天）

## 0. 一句话结论

**6 个子图日线实体名与字段名完全一致，无 fork 差异**。实体名统一为 `poolDayDatas`（GraphQL 复数查询名，Type 名 `PoolDayData`），日期字段统一为 `date`（Unix 秒，UTC 当日 0 点，`date = 天数 × 86400`）。PancakeSwap V3（BSC / ETH）虽是 fork，但日级实体字段与 Uniswap 官方子图对齐，无需降级到小时级聚合。

---

## ① 子图 ID 对照表（6/6 已确认）

| # | chain | protocol | subgraph_id | 日线实体 | 冒烟样本池 | 最近 date |
|---|---|---|---|---|---|---|
| 1 | bsc | uniswap-v3 | `G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K` | poolDayDatas | 0x47a90a2d…10c4 | 2026-08-20 |
| 2 | bsc | uniswap-v4 | `EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX` | poolDayDatas | 0x4e594358…67d2 | 2026-08-20 |
| 3 | eth | uniswap-v3 | `5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV` | poolDayDatas | 0x88e6a0c2…5640 | 2026-08-20 |
| 4 | eth | uniswap-v4 | `DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G` | poolDayDatas | 0x00b9edc1…22d7 | 2026-08-20 |
| 5 | eth | pancakeswap-v3 | `CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS` | poolDayDatas | 0x6ca298d2…e15c | 2026-08-20 |
| 6 | bsc | pancakeswap-v3 | `Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ` | poolDayDatas | 0x5968feac…4ad33 | 2025-09-28（样本池已停更，属死池） |

> 注：#6 bsc/pancakeswap-v3 子图 ID 来自 `pull_bsc.js`（`Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ`），不在任务给的 5 个 ID 里，已补上。

---

## ② 字段映射表（6 子图一致，无缺失）

GraphQL 查询字段 → pool_daily 落库列：

| # | 需求字段 | 子图字段 | 类型 | 6 子图是否全有 | 落库列 |
|---|---|---|---|---|---|
| 1 | 日期 | `date` | Int（Unix 秒，UTC 0点）| ✅ 全有 | `date` |
| 2 | 日成交额 | `volumeUSD` | BigDecimal(字符串) | ✅ 全有 | `volume_usd` |
| 3 | 日手续费 | `feesUSD` | BigDecimal(字符串) | ✅ 全有 | `fees_usd` |
| 4 | 日锁仓 | `tvlUSD` | BigDecimal(字符串) | ✅ 全有 | `tvl_usd` |
| 5 | 收盘价 | `close` | BigDecimal(字符串) | ✅ 全有 | `close` |
| 6 | 日笔数 | `txCount` | BigInt(字符串) | ✅ 全有 | `tx_count` |
| 7 | （附）开/高/低 | `open`/`high`/`low` | BigDecimal | ✅ 全有 | `open`/`high`/`low` |
| 8 | （附）token0/1 价 | `token0Price`/`token1Price` | BigDecimal | ✅ 全有 | `token0_price`/`token1_price` |

**额外确认**：实体还有 `liquidity`、`sqrtPrice`、`id`（=`{pool}-{dayNumber}`）等字段，全部 6 子图一致，本轮未落库（不在任务字段清单内）。

**字段名踩坑记录**（已规避）：
- ❌ `PoolDayData` **没有** `totalValueLockedUSD`（那是 Pool 的字段），日锁仓是 `tvlUSD`。
- ❌ `PoolDayData` **没有** `periodStartUnix`（那是 PoolHourData 的字段），日级用 `date`。

---

## ③ 口径备注（供下一轮「持续性/真假量」筛选参考）

1. **date 口径**：`date = 天数 × 86400`，UTC 当日 0 点整，可直接当 INTEGER 存、做日期对齐。
2. **close vs token0Price**：实测 `token0Price × token1Price ≈ 1.0`（互为倒数，符合预期）；但 `close` 与 `token0Price` 存在 **0.9% ~ 3.4% 的差异**（子图自算 OHLC 口径，open 常等于 close）。两者已**同时落库**，下一轮可择用；`close` 按任务要求作为「收盘价」主字段。
3. **tvlUSD 可为负**：eth/uniswap-v4 样本出现 `tvlUSD = -1.79e8`（子图对非跟踪池的 TVL 估算可为负），属子图口径正常现象，已原样落库，不做修正。
4. **死池**：部分「保留」候选池（如 bsc/pancake 样本）最新 date 停留在数月前，说明已停更；仍按其最后一次活跃的 30 天拉取，日线行数 <30 属正常，不影响拉取。
5. **tvlUSD 数字精度**：子图返回高精度字符串（数十位小数），落库 parseFloat 为双精度浮点，财务分析足够（误差在 1e-12 量级）。

---

## ④ 方案结论

- **方案 1（The Graph poolDayDatas 直接查）全部命中**，无需方案 2（小时级聚合）。
- 6 子图字段**零缺失**，不需要降级任何组合、无缺失清单。
