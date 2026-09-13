#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 10 关「仓位管理」560 池（2026-09-05）
================================================================
决策线最后一步（主线 8→9→10）。回答：第 9 关筛出的「可做池 79 / 低波动有戏 19」
每个池该下多大本钱？

方法（口径已定死，照此执行）：
  - 资金约束：本金 CAPITAL ≤ $1000（默认 1000，单可调参数，不硬编码 $100）
  - 分数凯利：f_kelly = μ / σ_h²  →  f_frac = KELLY_FRACTION × f_kelly
  - CVaR 风险上界：95% CVaR 亏损 = ES_const × σ_h − μ，仓位 f 须满足
        f × CVaR_loss ≤ CVAR_LOSS_TOLERANCE
    → f_cvar = CVAR_LOSS_TOLERANCE / CVaR_loss（CVaR_loss>0 时）
  - 最终仓位上界 f_final = min(f_frac, f_cvar, MAX_POS_FRAC)，下限 0（无杠杆）

收益分布口径（唯一）：
  把每池 30 天净收益 R 建模为近似正态 R ~ N(μ, σ_h)：
    μ   = optimal_net（第 7 关最优 Δ 的期望净收益，占本金 fraction，30 天）
    σ_h = sigma_pct/100 × √(30/365)（年化波动率 → 30 天持有期波动率）
  （σ 口径 = sigma_final 年化，与第 9 关 sigma_bucket 同源；σ_h 是 IL 主导的
    收益不确定性的保守代理。正态近似 + 净收益上界乐观是已知病根，见 summary caveats。）

输入（只读 join，键 (chain,address)）：
  - data/p3_level9_pool_ranking_sigma_corrected.csv（第 9 关干净池，重点 19 低波动池）
  - data/p3_level7_optimal_delta_560.csv（optimal_net / sigma_pct / net_A / net_B）
  - data/p3_level6_cost_net_560.csv（breakeven_capital / net_30d_c1000 / net_30d_c10000）

产出：
  - data/p3_level10_position_sizing_560.csv（79 可做池全量，含 19 低波动池）
  - data/p3_level10_position_sizing_560_summary.json（参数 + 19 池仓位表 + 统计）

多池相关性：本关只留扩展口（函数 signature + 注释），不实现；
  组合层归一化/协方差矩阵放 Phase 4（见补缺 #12）。

用法：
  - 全量：  python3 scripts/p3_g10_position_sizing_560.py
  - 调参：  python3 scripts/p3_g10_position_sizing_560.py --capital 1000 --kelly 0.5 --tol 0.05
"""
import argparse, csv, json, math, os, sys

import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'

# ===================== 可调参数（单点真源，可命令行覆盖） =====================
CAPITAL = 1000.0           # 本金（USD，单参数，默认 $1000；CEO 08-23「现阶段基本不超过 1000u」）
KELLY_FRACTION = 0.5       # 分数凯利系数（0.5×Kelly）
CVAR_ALPHA = 0.95          # CVaR 置信度
CVAR_LOSS_TOLERANCE = 0.05 # 可承受亏损占本金比例（95% CVaR 上界，默认 5%）
# [口径澄清 2026-09-05] tol=5% 是 pool-level（单池预算）：单池 95% CVaR 亏损 ≤ 本金的 5%。
# 组合层相关性调整（跨池归一 / 协方差矩阵 / 组合总 CVaR）留 Phase 4，本关不实现（见 portfolio_alloc_correlation_extension）。
HOLD_DAYS = 30             # 持有期（天）
ANN_DAYS = 365             # 年化天数（日线 √365 口径，与 g2 一致）
MAX_POS_FRAC = 1.0         # 单池仓位硬上限（占本金 fraction，=1 即无杠杆）
NET_ANOMALY_ABS = 2.0      # |optimal_net| 超此阈（>200%/30d）判为净收益异常（fee_ceil/ε 污染）
# [门一搬运 2026-09-13] 组合层总敞口上限 + 集中度（规格源：
#   scripts/r9_g1g3_recompute_20260913.py + memory/quant-research/账户聚合与敞口上限裁决-2026-09-12.md §2/§3）
MAX_POOL_WEIGHT = 0.25     # 单池权重上限（占本金 fraction，裁决 §2 Step4 推荐值，待 CEO 确认）
MAX_POOLS = 8              # 同时持仓池数上限（裁决 §2 Step4 推荐值）
# [碎单闸改动态 2026-09-13] 写死 MIN_POSITION_USD=50.0 退役：
#   $50 本金下「单池 ≤25%×C = $12.5」< $50 ⇒ 全判碎单 ⇒ **一单开不出**（本刀必须通）。
# 唯一形式（裁决 §1.6.1，勿改）：min_position_usd(C) = max(c_gas, k × C)，k = 2.5%
#   k 依据：锚 = $5/$200；临界佐证 = 104 张票据 w_min = 2.9061%（k<2.9061% 全部票据过闸）。
#   ⚠️ 本脚本**无 gas 口径**（无 gas 单价/gas_caliber import）⇒ c_gas 项缺失，只做 k×C，**不臆造 gas**。
MIN_POSITION_PCT = 0.025   # k（动态闸门比例项）
MIN_POSITION_USD = None    # 已退役（历史值 50.0）：保留名字防旧调用；None ⇒ 按 min_position_usd(C) 动态


def min_position_usd(capital):
    """[碎单闸] 单池最小下单额（动态）= max(c_gas, k×C)。
    本脚本无 gas 口径 ⇒ c_gas 缺项，退化为 k×C（缺项已在 diag['min_position_usd_form'] 标注）。"""
    return MIN_POSITION_PCT * float(capital)


_MIN_POSITION_USD_DYN = min_position_usd   # 别名：供函数体回避同名形参遮蔽

# 输入/输出（只读 join，不改上游 CSV）
L9_CSV = f'{BASE}/data/p3_level9_pool_ranking_sigma_corrected.csv'
L7_CSV = f'{BASE}/data/p3_level7_optimal_delta_560.csv'
L6_CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'
OUT_CSV = f'{BASE}/data/p3_level10_position_sizing_560.csv'
OUT_JSON = f'{BASE}/data/p3_level10_position_sizing_560_summary.json'


# ===================== 正态分布工具（自实现，无 scipy 依赖） =====================
def norm_pdf(x):
    """标准正态 PDF。"""
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def norm_ppf(p):
    """标准正态分位数（Acklam 有理近似，精度 ~1e-9）。p∈(0,1)。"""
    if p <= 0.0 or p >= 1.0:
        return -math.inf if p <= 0.0 else math.inf
    a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
         1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
    b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
         6.680131188771972e+01, -1.328068155288572e+01]
    c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
         -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
    d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
         3.754408661907416e+00]
    plow, phigh = 0.02425, 1.0 - 0.02425
    if p < plow:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / \
               ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
    if p <= phigh:
        q = p - 0.5
        r = q * q
        return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / \
               (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / \
           ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)


def _self_test_norm():
    """对拍 scipy.stats.norm（若可用）验证 ppf/pdf。"""
    try:
        from scipy.stats import norm as _norm
    except Exception:
        return 'scipy_unavailable'
    maxerr = 0.0
    for p in [0.001, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.975, 0.99, 0.999]:
        maxerr = max(maxerr, abs(norm_ppf(p) - _norm.ppf(p)))
    maxpdf = max(abs(norm_pdf(x) - _norm.pdf(x)) for x in [-3, -2, -1, 0, 1, 2, 3])
    return {'ppf_max_abs_err': maxerr, 'pdf_max_abs_err': maxpdf}


# ===================== 门一：组合层总敞口上限 + 集中度（2026-09-13 搬进生产） =====================
def portfolio_alloc_correlation_extension(pool_positions, corr_matrix=None, capital=CAPITAL,
                                          max_pool_weight=MAX_POOL_WEIGHT,
                                          max_pools=MAX_POOLS,
                                          min_position_usd=None,   # [改动态] None ⇒ max(c_gas, k×C) = k×C（本脚本无 gas 口径）
                                          rescale_to_one=False):
    """[门一] 组合层总敞口上限（Σw≤1 零杠杆）+ 集中度（单池/池数/最小下单）。

    规格来源（照搬，未改口径）：
      - workspace-quant/scripts/r9_g1g3_recompute_20260913.py 的
        portfolio_alloc_correlation_extension()（五步归一化 + 集中度）
      - memory/quant-research/账户聚合与敞口上限裁决-2026-09-12.md §2「可执行规则 Step1~Step5」
        + §3 第一阶段实现规格
    本函数只做「逐池 f_i → 真实下单金额」这一层，不改逐池 f_i 定义（position_upper_bound 不动）。

    参数（前两个形参名保持不变，只在其后追加；旧签名 (pool_positions, corr_matrix) 仍可用）:
      pool_positions  : iterable/dict of (key, f_i) 或 dict[key]->f_i
                        （f_i = 第10关 position_upper_bound 输出的 per-pool 仓位上界 fraction，未跨池归一）
      corr_matrix     : 可选，池间收益相关矩阵（第二阶段风险簇用；本阶段传 None 跳过）
      capital         : 账户本金（USD）。默认 = 模块 CAPITAL（**默认仍 $1000；$200 基准须显式传 capital=200**）
      max_pool_weight : 单池权重上限，默认 25%
      max_pools       : 同时持仓池数上限，默认 8
      min_position_usd: 单池最小下单额，默认 None ⇒ 动态 max(c_gas, k×C)（k=2.5%；本脚本无 gas 口径 ⇒ k×C）
      rescale_to_one  : False(默认/V1) = clip 后**不上调**权重（Σw<=1，严格零杠杆，硬约束必定满足）
                        True(V2，仅敏感性) = clip 后将剩余权重重标定到 Σw=1（可能轻微突破 25% 上限）

    返回:
      (weights, diag)
        weights : list[(key, w)]，按 w 降序；Σw <= 1（零杠杆）
        diag    : dict，含 Sigma_f_before / mode / Sigma_w_after / cash_frac / n_after /
                  clipped_pools / dropped_by_count / dropped_by_min_usd / n_inputs

    可执行规则（裁决 §2 Step1~Step5，逐字对齐）:
      Step1  逐池 f_i 由上游给定（本函数不重算）；
      Step2  Σf = Σ f_i；
      Step3  Σf<=1 → w_i=f_i（保留闲置现金，不强制满仓）；Σf>1 → w_i=f_i/Σf（等比例缩放，强制 Σw=1）；
      Step4  集中度叠加：a 单池 w≤25% → b 按 w 降序取前 8 池 → c w×capital < min_position_usd(C) 清零
             （C=本金；min_position_usd(C)=max(c_gas, k×C)，k=2.5%）
             → d 兜底：若 Σw>1（或 V2 要求）再归一化一次，**不允许 Σw>1**；
      Step5  position_usd_i = w_i × capital，Σposition_usd ≤ capital（永远不超本金，零杠杆）。

    硬约束（任一情况都不得突破）:
      1. Σ position_usd ≤ capital（零杠杆）
      2. 每池 w ≤ max_pool_weight
      3. 非零持仓池数 ≤ max_pools
      4. position_usd < min_position_usd(C) 的池清零
    注：corr_matrix 第二阶段（风险簇上限）未实现——本阶段传 None 时退化为「零杠杆等比例缩放」。
    """
    # 兼容 dict 与 iterable 两种输入
    it = pool_positions.items() if isinstance(pool_positions, dict) else pool_positions
    items = [(k, float(f)) for k, f in it if f is not None and float(f) > 0]
    Sigma_f = sum(f for _, f in items)
    diag = dict(Sigma_f_before=Sigma_f, clipped_pools=[], dropped_by_count=[],
                dropped_by_min_usd=[], n_inputs=len(items))
    if Sigma_f <= 0 or capital <= 0:
        diag.update(mode='empty', Sigma_w_after=0.0, cash_frac=1.0, n_after=0)
        return [], diag

    # Step3 归一化：Σf<=1 保留现金；Σf>1 等比例缩放
    if Sigma_f <= 1.0:
        w = {k: f for k, f in items}
        diag['mode'] = 'no_scale_cash_kept'
    else:
        w = {k: f / Sigma_f for k, f in items}
        diag['mode'] = 'scaled_Sigma_w_1'

    # Step4a 单池上限
    for k in list(w):
        if w[k] > max_pool_weight:
            w[k] = max_pool_weight
            diag['clipped_pools'].append(k)
    # Step4b 持仓池数 <= max_pools（按 w 降序）
    order = sorted(w.items(), key=lambda kv: (-kv[1], str(kv[0])))
    diag['dropped_by_count'] = [k for k, _ in order[max_pools:]]
    w = dict(order[:max_pools])
    # Step4c 最小下单额（碎单清零）·[碎单闸改动态 2026-09-13] 动态闸门 min_position_usd(C)
    if min_position_usd is None:                      # None ⇒ 动态（本脚本无 gas 口径 ⇒ 纯 k×C）
        min_position_usd = _MIN_POSITION_USD_DYN(capital)
    diag['min_position_usd_used'] = float(min_position_usd)
    diag['min_position_usd_form'] = 'max(c_gas(缺项), k*C) = k*C'   # 缺 c_gas：本脚本无 gas 口径
    for k in list(w):
        if w[k] * capital < min_position_usd:
            diag['dropped_by_min_usd'].append(k)
            del w[k]
    # Step4d 归一化兜底：不允许 Σw>1
    sw = sum(w.values())
    if rescale_to_one and 0 < sw < 1.0:          # V2：重标定到满仓
        for k in w:
            w[k] /= sw
        sw = 1.0
        over = [k for k in w if w[k] > max_pool_weight]   # 重标定后兜底压一次单池上限
        if over:
            for k in over:
                w[k] = max_pool_weight
            sw = sum(w.values())
            if sw > 1.0:
                for k in w:
                    w[k] /= sw
                sw = 1.0
    if sw > 1.0:                                  # 硬约束兜底
        for k in w:
            w[k] /= sw
        sw = 1.0
    diag.update(Sigma_w_after=sw, cash_frac=max(0.0, 1.0 - sw), n_after=len(w))
    return sorted(w.items(), key=lambda kv: -kv[1]), diag


# ===================== 单池仓位上界计算 =====================
def position_upper_bound(mu, sigma_pct, capital=CAPITAL, kelly_frac=KELLY_FRACTION,
                         cvar_alpha=CVAR_ALPHA, cvar_tol=CVAR_LOSS_TOLERANCE,
                         hold_days=HOLD_DAYS, ann_days=ANN_DAYS, max_pos_frac=MAX_POS_FRAC,
                         net_anomaly=False):
    """计算单池仓位上界（分数凯利 + 95% CVaR 上界）。

    参数:
      mu         : 期望 30 天净收益（占本金 fraction，= optimal_net）
      sigma_pct  : 年化波动率（百分比，如 49.8 表示 49.8%）
      net_anomaly: |optimal_net|>200%/30d 的异常净收益标志（fee_ceil/ε 污染嫌疑）
    返回:
      dict {kelly_raw, kelly_frac, sigma_ann, sigma_hold, cvar_loss, cvar_frac,
            position_frac, position_usd, cvar_binding, constraint}

    硬阻断（2026-09-05 返工）：net_anomaly==True 或 cvar_loss<=0 → position=0。
      病根：正态 CVaR 假设 R~N(μ,σ_hold)，当 μ 相对 σ_hold 偏大（深正边际）时
      cvar_loss = ES_const·σ_hold − μ ≤ 0 → f_cvar=inf → f_final 被 MAX_POS_FRAC=1.0
      兜底成满仓（rank17 等）。正态低估左尾 + μ 双渠道放大，不可信，直接归零。
    """
    sigma_ann = sigma_pct / 100.0 if sigma_pct is not None else np.nan
    sigma_hold = sigma_ann * math.sqrt(hold_days / ann_days) if np.isfinite(sigma_ann) else np.nan

    out = dict(kelly_raw=np.nan, kelly_frac=np.nan, sigma_ann=sigma_ann, sigma_hold=sigma_hold,
               cvar_loss=np.nan, cvar_frac=np.inf, position_frac=0.0, position_usd=0.0,
               cvar_binding=False, constraint='none')

    # ---- 无有效收益 / 无波动 → 无法定价，仓位 0 ----
    if mu is None or not np.isfinite(mu):
        out['constraint'] = 'no_net'
        return out
    if not np.isfinite(sigma_hold) or sigma_hold <= 0.0:
        out['constraint'] = 'no_vol'
        return out

    # ---- 负期望（或零）→ Kelly 不做庄，仓位 0 ----
    if mu <= 0.0:
        out['kelly_raw'] = 0.0
        out['kelly_frac'] = 0.0
        out['constraint'] = 'net_anomaly' if net_anomaly else 'negative_edge'
        # 仍给出 CVaR 参考（供审查）
        z = norm_ppf(cvar_alpha)
        es_c = norm_pdf(z) / (1.0 - cvar_alpha)
        out['cvar_loss'] = es_c * sigma_hold - mu
        out['cvar_frac'] = cvar_tol / out['cvar_loss'] if out['cvar_loss'] > 0 else np.inf
        return out

    # ---- Kelly：f* = μ / σ² ----
    f_kelly = mu / (sigma_hold ** 2)
    f_frac = kelly_frac * f_kelly

    # ---- CVaR 上界：95% CVaR 亏损（fraction） ----
    z = norm_ppf(cvar_alpha)                       # 1.64485 @ α=0.95
    es_c = norm_pdf(z) / (1.0 - cvar_alpha)        # 2.06271 @ α=0.95
    cvar_loss = es_c * sigma_hold - mu             # 可为负（深正边际 → 无尾部损失）
    f_cvar = cvar_tol / cvar_loss if cvar_loss > 0 else np.inf

    # ==== 硬阻断（2026-09-05 返工）：net_anomaly 或 cvar_loss<=0 → position=0 ====
    # 高斯 CVaR 宣称「无尾部损失」（cvar_loss<=0）时 f_cvar=inf，f_final 会被
    # MAX_POS_FRAC=1.0 兜底成满仓 —— 这是致命伤：正态低估左尾（忽略 Kou 跳跃），
    # μ 又被 fee_ceil 上界 + ε 上界双渠道放大。此处直接归零，不做满仓兜底。
    if net_anomaly or cvar_loss <= 0.0:
        out.update(kelly_raw=f_kelly, kelly_frac=f_frac, cvar_loss=cvar_loss,
                   cvar_frac=f_cvar, position_frac=0.0, position_usd=0.0,
                   cvar_binding=False,
                   constraint='net_anomaly' if net_anomaly else 'cvar_loss_nonpositive')
        return out

    # ---- 最终仓位上界 = min(分数凯利, CVaR 上界, 硬上限)，下限 0 ----
    f_final = min(f_frac, f_cvar, max_pos_frac)
    f_final = max(0.0, min(f_final, max_pos_frac))

    cvar_binding = bool(np.isfinite(f_cvar) and f_cvar < f_frac)

    # 判定生效约束（按优先级）
    if cvar_binding:
        constraint = 'cvar'
    elif f_frac >= max_pos_frac:
        constraint = 'cap'
    else:
        constraint = 'kelly'

    out.update(kelly_raw=f_kelly, kelly_frac=f_frac, cvar_loss=cvar_loss, cvar_frac=f_cvar,
               position_frac=f_final, position_usd=f_final * capital,
               cvar_binding=cvar_binding, constraint=constraint)
    return out


# ===================== I/O 工具 =====================
def fin(v):
    """安全转 float，空/缺失/nan → None。"""
    if v is None:
        return None
    if isinstance(v, str):
        v = v.strip()
        if v == '':
            return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if np.isfinite(f) else None


def load_map(path):
    d = {}
    with open(path, newline='') as f:
        for row in csv.DictReader(f):
            d[(row['chain'], row['address'])] = row
    return d


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--capital', type=float, default=CAPITAL)
    ap.add_argument('--kelly', type=float, default=KELLY_FRACTION)
    ap.add_argument('--tol', type=float, default=CVAR_LOSS_TOLERANCE)
    ap.add_argument('--alpha', type=float, default=CVAR_ALPHA)
    ap.add_argument('--max-frac', type=float, default=MAX_POS_FRAC)
    args = ap.parse_args()

    capital = args.capital
    kelly_frac = args.kelly
    cvar_tol = args.tol
    cvar_alpha = args.alpha
    max_pos_frac = args.max_frac

    l9 = load_map(L9_CSV)
    l7 = load_map(L7_CSV)
    l6 = load_map(L6_CSV)

    norm_check = _self_test_norm()

    rows = []
    for key in sorted(l9.keys(), key=lambda k: int(l9[k]['rank'])):
        g9 = l9[key]
        g7 = l7.get(key, {})
        g6 = l6.get(key, {})
        mu = fin(g9.get('optimal_net'))          # 期望 30 天净收益（fraction）
        sigma_pct = fin((g7 or {}).get('sigma_pct'))
        breakeven = fin(g6.get('breakeven_capital'))
        c1000 = fin(g6.get('net_30d_c1000'))
        c10000 = fin(g6.get('net_30d_c10000'))

        net_anomaly = (mu is not None and abs(mu) > NET_ANOMALY_ABS)
        below_breakeven = (breakeven is not None and capital < breakeven)

        pb = position_upper_bound(
            mu, sigma_pct, capital=capital, kelly_frac=kelly_frac,
            cvar_alpha=cvar_alpha, cvar_tol=cvar_tol,
            max_pos_frac=max_pos_frac, net_anomaly=net_anomaly)

        rows.append({
            'rank': g9['rank'],
            'chain': g9['chain'],
            'address': g9['address'],
            'protocol': g9.get('protocol', ''),
            'scope': 'low_vol_19' if g9.get('low_vol_flag') == '1' else 'actionable_79',
            'sigma_bucket': g9.get('sigma_bucket', ''),
            'sigma_pct': sigma_pct if sigma_pct is not None else '',
            'optimal_net': mu if mu is not None else '',
            'net_anomaly_flag': int(net_anomaly),
            'breakeven_capital': breakeven if breakeven is not None else '',
            'below_breakeven_flag': int(below_breakeven),
            'net_30d_c1000': c1000 if c1000 is not None else '',
            'net_30d_c10000': c10000 if c10000 is not None else '',
            'sigma_ann': pb['sigma_ann'],
            'sigma_hold': pb['sigma_hold'],
            'kelly_raw': pb['kelly_raw'],
            'kelly_frac': pb['kelly_frac'],
            'cvar_loss': pb['cvar_loss'],
            'cvar_frac': pb['cvar_frac'],
            'position_frac': pb['position_frac'],
            'position_usd': pb['position_usd'],
            'pct_of_capital': pb['position_frac'] * 100.0,
            'cvar_binding': int(pb['cvar_binding']),
            'constraint': pb['constraint'],
        })

    # ---- 落盘 CSV ----
    cols = ['rank', 'chain', 'address', 'protocol', 'scope', 'sigma_bucket', 'sigma_pct',
            'optimal_net', 'net_anomaly_flag', 'breakeven_capital', 'below_breakeven_flag',
            'net_30d_c1000', 'net_30d_c10000', 'sigma_ann', 'sigma_hold', 'kelly_raw',
            'kelly_frac', 'cvar_loss', 'cvar_frac', 'position_frac', 'position_usd',
            'pct_of_capital', 'cvar_binding', 'constraint']
    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        for r in rows:
            w.writerow(r)

    # ---- 统计 + summary ----
    low19 = [r for r in rows if r['scope'] == 'low_vol_19']
    act79 = [r for r in rows if r['scope'] == 'actionable_79']

    def _fmt(x, nd=4):
        if x is None or (isinstance(x, str) and x.strip() == ''):
            return None
        if isinstance(x, str):
            try:
                x = float(x)
            except ValueError:
                return None
        if isinstance(x, float) and not np.isfinite(x):
            return None
        return round(x, nd)

    summary = {
        'level': 10,
        'title': '仓位管理（分数凯利 0.5× + 95% CVaR 上界）',
        'method': 'f_kelly=mu/sigma_h^2; f=min(0.5*f_kelly, tol/CVaR_loss, max_frac); '
                  'CVaR_loss=ES_const*sigma_h-mu (Gaussian R~N(optimal_net, sigma_hold))',
        'params': {
            'capital_usd': capital,
            'kelly_fraction': kelly_frac,
            'cvar_alpha': cvar_alpha,
            'cvar_loss_tolerance': cvar_tol,
            'hold_days': HOLD_DAYS,
            'ann_days': ANN_DAYS,
            'max_pos_frac': max_pos_frac,
            'net_anomaly_abs': NET_ANOMALY_ABS,
        },
        'sigma_hold_formula': 'sigma_pct/100 * sqrt(30/365)',
        'norm_self_test': norm_check,
        'n_actionable_79': len(act79),
        'n_low_vol_19': len(low19),
        'low_vol_19_table': [
            {
                'rank': r['rank'], 'chain': r['chain'], 'address': r['address'],
                'protocol': r['protocol'], 'sigma_bucket': r['sigma_bucket'],
                'sigma_pct': _fmt(r['sigma_pct'], 1),
                'optimal_net': _fmt(r['optimal_net'], 4),
                'net_anomaly_flag': r['net_anomaly_flag'],
                'breakeven_capital': _fmt(r['breakeven_capital'], 1),
                'kelly_raw': _fmt(r['kelly_raw'], 4),
                'cvar_loss': _fmt(r['cvar_loss'], 4),
                'cvar_binding': bool(r['cvar_binding']),
                'position_usd': _fmt(r['position_usd'], 2),
                'pct_of_capital': _fmt(r['pct_of_capital'], 2),
                'constraint': r['constraint'],
            } for r in low19
        ],
        'stats_19': {
            'n_position_gt0': sum(1 for r in low19 if r['position_usd'] > 0),
            'n_negative_edge': sum(1 for r in low19 if r['constraint'] == 'negative_edge'),
            'n_cvar_binding': sum(1 for r in low19 if r['cvar_binding']),
            'n_cap': sum(1 for r in low19 if r['constraint'] == 'cap'),
            'n_net_anomaly': sum(1 for r in low19 if r['net_anomaly_flag']),
            'n_below_breakeven': sum(1 for r in low19 if r['below_breakeven_flag']),
            'sum_position_usd_naive': round(sum(r['position_usd'] for r in low19), 2),
        },
        'stats_79': {
            'n_position_gt0': sum(1 for r in act79 if r['position_usd'] > 0),
            'n_negative_edge': sum(1 for r in act79 if r['constraint'] == 'negative_edge'),
            'n_cvar_binding': sum(1 for r in act79 if r['cvar_binding']),
            'n_cap': sum(1 for r in act79 if r['constraint'] == 'cap'),
            'n_net_anomaly': sum(1 for r in act79 if r['net_anomaly_flag']),
        },
        'caveats': [
            '净收益口径继承第 7 关 optimal_net（上界/乐观值）：fee_ceil 上界 + ε 上界污染 + GBM IL 低估',
            '  三条病根仍在，本表仓位为「上界」而非「可直接部署的建议」，净收益未重审前禁单点决策。',
            '正态近似 R~N(μ,σ_h) 低估 LP 收益左尾（IL 有界但资产价格跳空/黑天鹅未纳入），CVaR 仍可能低估真实左尾。',
            'per-pool 独立上界未跨池归一；19 池 naive 加总通常 > 本金，组合层相关性/归一化留 Phase 4（扩展口 portfolio_alloc_correlation_extension）。',
            'net_anomaly_flag=1 的池（|optimal_net|>200%/30d）为 fee_ceil/ε 污染嫌疑，建议仓位决策前先重审净收益。',
            'breakeven_capital > 本金 的池在既定本金下结构性亏（gas/slippage 吃光），below_breakeven_flag 标记。',
        ],
    }

    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    # ---- 控制台：19 池仓位表（最小结果） ----
    print('=' * 100)
    print(f'第 10 关 仓位管理 · 本金 ${capital:.0f} · 分数凯利 {kelly_frac}× · CVaR α={cvar_alpha} 容忍 {cvar_tol*100:.0f}%')
    print(f'19 低波动池仓位表（n={len(low19)}）')
    print('-' * 100)
    print(f'{"rank":>4} {"chain":>4} {"addr":>10} {"σ_bucket":>9} {"σ_pct":>7} {"μ(opt_net)":>11} '
          f'{"kelly_raw":>10} {"CVaR_loss":>9} {"pos_frac":>8} {"pos_USD":>9} {"pct%":>6} {"bind":>4} {"constraint"}')
    for r in low19:
        def g(v, nd=4):
            return '' if v is None or (isinstance(v, float) and not np.isfinite(v)) else f'{v:.{nd}f}'
        print(f"{r['rank']:>4} {r['chain']:>4} {r['address'][:10]:>10} {r['sigma_bucket']:>9} "
              f"{g(r['sigma_pct'],1):>7} {g(r['optimal_net']):>11} {g(r['kelly_raw']):>10} "
              f"{g(r['cvar_loss']):>9} {g(r['position_frac']):>8} {g(r['position_usd'],2):>9} "
              f"{g(r['pct_of_capital'],2):>6} {'Y' if r['cvar_binding'] else '-':>4} {r['constraint']}")
    print('-' * 100)
    s19 = summary['stats_19']
    print(f"19 池统计：仓位>0={s19['n_position_gt0']} 负边际={s19['n_negative_edge']} "
          f"CVaR绑定={s19['n_cvar_binding']} 顶到硬上限={s19['n_cap']} "
          f"净收益异常={s19['n_net_anomaly']} 低于breakeven={s19['n_below_breakeven']}")
    print(f"naive 加总仓位=${s19['sum_position_usd_naive']:.2f}（>本金属预期，未跨池归一，见 caveats）")
    print('=' * 100)
    print(f'已落盘: {OUT_CSV}')
    print(f'已落盘: {OUT_JSON}')


if __name__ == '__main__':
    main()
