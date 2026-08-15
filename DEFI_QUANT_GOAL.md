# DeFi 量化 — 最终目标与范围（CEO 2026-08-15 明确）

## 最终目的（一句话）
**反推 Uniswap V3 + PancakeSwap V3 两个平台上 DeFi 双币质押（LP 流动性做市）池子的真实收益。**

## 范围铁律（CEO 强调）
- ✅ 只录：Uniswap V3 + PancakeSwap V3 的双币质押池（LP 做市）相关数据
- ❌ 不录：其他 DeFi 平台、无关数据一律不要
- ⚠️ 每个池子用「池子自己的」数据独立算收益，绝不跨链/跨平台反推（如不能用 BSC 交易量反推 Uniswap）

## 收益反推链路（每 100u 投某池）
```
该池净收益 = 该池交易量 × 该池 fee_tier × 份额 − IL(该池价格波动×区间) − gas−滑点
```
- 数据源：GeckoTerminal 池子级 OHLCV(1m) 给「该池自己的价格 + 交易量」，池详情给 fee_tier + 当前 TVL
- 份额 = 100u ÷ 该池 TVL（粗版近似）

## 已知精度缺口（记录在案）
1. 分钟级 TVL 历史缺失 → 份额分母用「当前 TVL」近似
2. CLMM 精确份额 = 流动性 ÷ 价格所在 tick 活跃流动性（非 100u÷总TVL），需 tick 级数据（subgraph/RPC），GeckoTerminal 不给
- 策略：先粗版跑通（允许误差），后精化补 tick 数据

## 关联
- 算法层 12 点：DEFI_QUANT_ALGO_PLAN.md
- 数据源方案：DEFI_QUANT_DATA_SOURCE_PLAN.md

## 变更记录
- 2026-08-15 13:02：CEO 明确最终目的 = 反推双币质押收益，其他不录
- 2026-08-15 13:04：平台确认为 Uniswap V3 + PancakeSwap V3；确认各池独立算收益，不跨链反推
