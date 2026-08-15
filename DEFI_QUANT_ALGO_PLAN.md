# DeFi 量化 — 算法层攻克计划（唯一权威来源）

> 本文件是 DeFi 量化算法层的**唯一权威计划**。任何会话/子代理碰 DeFi 量化，先读本文件，不得另起炉灶。

## 项目定位
Crypto Dashboard（`/root/.openclaw/workspace/crypto-dashboard`）内的 DeFi 量化。

## 算法层 = 12 个待攻克点，分三线

### 主攻线（底层数学，1→7 逐个攻，不跳步，每个依赖前一个）
| # | 攻克点 | 产出 | 前置 |
|---|---|---|---|
| 1 | 价格过程选型（GBM/跳跃扩散/GARCH） | σ 分布模型 | 无 |
| 2 | 头寸资产构成 V(P)（CLMM 公式） | 价值函数，出界变单边 | 无 |
| 3 | 无常损失 IL | E[IL] 与 Δ、σ 关系式 | 1+2 |
| 4 | 手续费收入 | E[fee] 与 Δ、成交量、占比关系式 | 2 |
| 5 | 出界频率（首达时间） | E[出界频率] 与 Δ、σ 关系式 | 1 |
| 6 | 成本（gas+滑点） | E[成本] 与 Δ 关系式 | 5 |
| 7 | **净收益函数 + 最优 Δ 求解** | Δ*(σ,成交量,fee,gas) 决策函数 | 3+4+6 |

第 7 关是主攻线终点：回答「给定市场参数，最优区间开多宽」。

### 决策线（8~10）
8. rebalance 触发规则（hysteresis + 最小间隔）
9. 币种/池筛选算法（假流动性量化剔除）
10. 仓位管理（分数凯利 + CVaR）

### 对抗线（11~12，进阶）
11. 流动性竞争博弈（避开拥挤区间）
12. MEV/JIT 对抗（被夹损失量化 + 防护）

## 推进原则
- 先攻透主攻线 1→7，中间不跳步；8~12 是下游或加固。
- 第 1 关 = 价格过程选型（GBM 够不够、跳跃扩散要不要上、怎么选）。
- 这是量化研究（quant 角色，spawn），不是开发写码。

## 数据层状态（前情）
- P0 数据规范化 ✅ 完成（2026-08-15：采集频率固定 5 分钟主动快照，修掉重复写入）
- P1 数据积累 🔄 自动跑（每 5 分钟快照，攒 7–14 天干净时序）
- 现有数据字段（modules/defi.js normalize 输出 17 字段）：id, pool_address, name, dex, network, base, quote, fee_tier, price_usd, tvl_usd, volume_24h_usd, turnover, tx_24h, unique_addresses, risk_score, fake_liquidity, reason

## 相关文档（项目内）
- PROJECT_NOTES.md（项目总清单）
- factor-reverse-engineering/PLAN.md（选币因子方向，属对抗线/决策线范畴）
- CODE_MAP.md（代码地图）

## 变更记录
- 2026-08-15：初版定稿（CEO 提供 12 点计划，COO 落文档）
