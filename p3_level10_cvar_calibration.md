# P3 第 10 关「仓位管理」返工 —— CVaR 校准 + 硬阻断（2026-09-05）

> 返工范围（缩小后只做三小件）：① μ 异常硬阻断 ② tol=5% 口径澄清 ③ 正态 vs 模拟 CVaR 校准。
> 不做全 19 池经验 CVaR 落地（留 Phase 4），不重跑全量仓位表。

## 一、结论（TL;DR）

1. **μ 异常硬阻断已落地**：脚本里 `net_anomaly_flag==1` 或 `CVaR_loss<=0` 的池，`position` 强制归零。
   rank17（`optimal_net=59.12`，fee_ceil/ε 污染嫌疑）已从「满仓 $1000」修正为「仓位 0」。
   修正后全表无任何 `position_frac=1.0`（满仓）池。
2. **tol=5% 口径已澄清**：`CVAR_LOSS_TOLERANCE=0.05` 是 pool-level（单池预算），
   组合层相关性归一化留 Phase 4（只在注释/扩展口声明，不实现）。
3. **正态低估左尾的倍数区间：约 1.15 ~ 1.34 倍**（即正态 CVaR 低估真实左尾 15%~34%）。
   低 σ 池（s043）低估最重（~1.3×），高 σ 池（s129/s161）低估较轻（~1.15~1.18×）。

## 二、第 1 件：μ 异常硬阻断（致命伤修复）

### 病根
第 10 关用正态近似 `R ~ N(μ, σ_hold)` 算 95% CVaR 亏损：

```
cvar_loss = ES_const · σ_hold − μ        (ES_const = φ(z0.05)/0.05 = 2.0627)
f_cvar    = tol / cvar_loss  (cvar_loss > 0 时)
f_final   = min(f_kelly, f_cvar, MAX_POS_FRAC)
```

当 `μ` 相对 `σ_hold` 偏大（深正边际）时 `cvar_loss ≤ 0` → `f_cvar = inf` →
`f_final` 被 `MAX_POS_FRAC=1.0` 兜底成**满仓**。这是两处致命伤的合流：

- **正态假设低估左尾**：只用去跳扩散波动率 `σ0`，忽略 Kou 跳跃带来的左尾增厚（见第三节）。
- **μ 双渠道复合放大**：`optimal_net` 继承第 7 关的 fee_ceil 上界 + ε 上界，被乐观放大。

### 修复
在 `position_upper_bound` 里，CVaR_loss 计算后、position 赋值前加硬阻断：

```python
if net_anomaly or cvar_loss <= 0.0:
    out.update(..., position_frac=0.0, position_usd=0.0,
               constraint='net_anomaly' if net_anomaly else 'cvar_loss_nonpositive')
    return out
```

### 修复前后对比（rank17 + 其它异常池）

| rank | chain | σ_pct | optimal_net(μ) | 修复前 position | 修复后 position | constraint |
|------|-------|-------|----------------|-----------------|-----------------|------------|
| 1 | bsc | 49.78 | 0.4856 | 满仓 $1000 | **0** | cvar_loss_nonpositive |
| 2 | bsc | 2.39 | 0.2000 | 满仓 $1000 | **0** | cvar_loss_nonpositive |
| 3 | bsc | 44.75 | 0.3099 | 满仓 $1000 | **0** | cvar_loss_nonpositive |
| 17 | eth | 53.23 | 59.1168 | 满仓 $1000 | **0** | net_anomaly |
| 38 | bsc | 159.52 | 1.0815 | 满仓 $1000 | **0** | cvar_loss_nonpositive |
| 40/48/49/51/54/55/58/59/60 | eth | — | ≤−2.4 | 0 | 0 | net_anomaly |

修正后全表 79 池：`position_frac=1.0`（满仓）池数 = **0**。

## 三、第 2 件：tol=5% 口径澄清

- `CVAR_LOSS_TOLERANCE = 0.05` = **单池预算**：单池 95% CVaR 亏损 ≤ 本金的 5%。
- 组合层相关性调整（跨池归一 / 协方差矩阵 / 组合总 CVaR ≤ 本金可承受比例）
  **留 Phase 4**，本关不实现（扩展口 `portfolio_alloc_correlation_extension` 已声明，未实现）。
- 脚本内已加注释（参数定义处 + 函数 docstring + summary caveats）。

## 四、第 3 件：正态 vs 模拟 CVaR 对比校准

### 方法
- **模拟 CVaR**：Kou-GARCH 蒙特卡洛，`n_paths=2000`、`seed=42`、`horizon=30 天`，
  用 `kou_garch_il.simulate_price_paths`（`vol_mode='garch'` 为主口径，`const` 交叉核对），
  终端对数收益 `R = ln(p_T/p_0)`，损失 `L = −R`，95% 经验 CVaR = 最差 5% 的平均损失。
- **正态解析 CVaR**：`cvar_loss = 2.0627·σ_hold − μ_emp`，其中 `σ_hold = σ0_daily·√30`
  （只用去跳扩散波动率，忽略跳跃），`μ_emp` 取同一模拟收益的样本均值（隔离漂移、只比左尾/σ 口径）。
- **低估倍数** = 模拟 CVaR / 正态 CVaR（>1 表示正态低估左尾）。

### 3 代表池 Kou 参数（来自 `p3_g8_rebalance_trigger_560.py` 硬编码 + `kou_garch_il.py` 估参）

| pool | 名称 | σ0_daily | λ | p | η1 | η2 |
|------|------|----------|---|-----|------|------|
| s043 | 低σ BSC | 0.021655 | 2.6457 | 0.536 | 132.15 | 119.51 |
| s129 | 中σ ETH | 0.10283 | 2.1862 | 0.3698 | 27.585 | 27.939 |
| s161 | 高σ ETH | 0.13241 | 2.4568 | 0.4302 | 23.739 | 22.460 |

### 结果（95% CVaR，单位 = 30 天收益 fraction）

**vol_mode='garch'（主口径，spec martingale 漂移）**

| pool | σ_hold | CVaR_emp(模拟) | CVaR_norm(正态) | 低估倍数 |
|------|--------|----------------|-----------------|----------|
| s043 | 0.1186 | 0.3352 | 0.2573 | **1.30×** |
| s129 | 0.5632 | 1.6313 | 1.3981 | **1.17×** |
| s161 | 0.7252 | 2.2658 | 1.9288 | **1.17×** |

**vol_mode='const'（交叉核对）**

| pool | σ_hold | CVaR_emp | CVaR_norm | 低估倍数 |
|------|--------|----------|-----------|----------|
| s043 | 0.1186 | 0.3319 | 0.2478 | 1.34× |
| s129 | 0.5632 | 2.2311 | 1.9352 | 1.15× |
| s161 | 0.7252 | 2.7454 | 2.3288 | 1.18× |

### 低估倍数区间

- **主口径（garch）：1.17 ~ 1.30 倍**（低估 17%~30%）
- 交叉核对（const）：1.15 ~ 1.34 倍
- **合并结论：正态 CVaR 低估真实左尾约 1.15 ~ 1.34 倍（15%~34%）**，
  低 σ 池低估最重、高 σ 池较轻。

### 附注
- 跳跃不仅增厚左尾，还抬高总波动率：`σ_emp / σ_hold` ≈ 1.19~1.28（跳跃贡献额外方差），
  CVaR 倍数略高于纯方差倍数，说明在方差之外还有一层左尾偏度（Kou 下跳主导）。
- `const` 分支未含 `−λκ` 跳跃补偿（漂移更负），故其 CVaR_emp 系统性高于 garch 分支；
  但两者「低估倍数」结论一致（1.15~1.34），结论对漂移口径稳健。

## 五、产出文件

| 文件 | 说明 |
|------|------|
| `scripts/p3_g10_position_sizing_560_v2.py` | 硬阻断 + 口径注释后的脚本（新文件 v2，原脚本未动） |
| `data/p3_level10_position_sizing_560.csv` | 重跑后仓位表（rank17 等归零，全表无满仓池） |
| `data/p3_level10_position_sizing_560_summary.json` | 参数 + 19 池仓位表 + 统计 |
| `scripts/p3_level10_cvar_calibration.py` | 正态 vs 模拟 CVaR 校准脚本（可复现） |
| `data/p3_level10_cvar_calibration.json` | 校准原始数值 |
| `p3_level10_cvar_calibration.md` | 本报告 |

## 六、边界与遗留（明确不做的部分）

- **不做全 19 池经验 CVaR**（那是 Phase 4 组合层工作，本返工只做 3 代表池校准）。
- **不重跑全量仓位表做新决策**（v2 重跑仅用于验证硬阻断生效；仓位表数值本身仍是
  「上界」口径，净收益未重审前禁单点决策）。
- **tol=5% 的池间相关性 / 组合总 CVaR 归一化**留 Phase 4（扩展口已声明，未实现）。
