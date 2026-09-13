#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 6 关「成本建模」560 池（2026-08-30，σ0 端到端返工 2026-09-02）
================================================================
把做市全成本链串起来：手续费收入 - 无常损失(逐池纯跳跃 κ 校准) - gas 费 - 滑点
唯一交付数字：net_30d = fee_income_30d - IL_30d_cal - gas_30d_frac - slippage_30d_frac
（全部折算成"占投入资本的比例"，持有期 30 天）。

唯一定义见 50 号范围清单，本脚本与之一一对应，不允许第二口径。

成本项：
  1. 手续费收入 fee_income_30d = y_full_daily × ε(1%) × CAPTURE[0.01] × pin_30d_d1 × 30 （实测，第4/5关；单一固定带 pin_30d 口径，与 g7 一致；含 ε 捕获率折扣 0.45）
  2. 无常损失   IL_30d_cal = E_il_30d * calib_factor，
     calib_factor = clip(kappa_diffusion, 1.0, 3.0) （纯跳跃 κ，Δ=1%、t=30d，σ0 口径）
  3. gas 费     gas_30d_frac = n_exit_30d * gas_cost_per_rebalance_usd / REF_CAPITAL
  4. 滑点       slippage_30d_frac = n_exit_30d * SWAP_FRACTION * SLIPPAGE_BPS

【2026-09-02 返工：σ 口径 + calib_factor 两条线】见 P3返工_IL跳跃_σ口径与κ接回建议.md
  - 下游 GBM 基线 σ 从 sigma_final 切到 σ0（5m 去跳连续扩散波动率，参数表 sigma0_annual）
  - E_il_30d = gbm_e_il(sigma0_annual, 30/365, 0.01) 闭式重算（不再读 L5 sigma_used 口径）
  - calib_factor = clip(kappa_diffusion, 1.0, 3.0)（κ 表，纯跳跃效应，Δ=1%、t=30d）
  - IL_FALLBACK 1.26 → 1.13（κ 中位，无有效 κ 兜底）
  - 低 bar 池（n_obs_bars<8640，104 池）σ0 按 spec Step8 分桶 shrinkage 后再算 E_gbm；
    κ 是比值（分子分母同 σ0），对 σ0 水平不敏感，原样用、不 shrink。
    shrinkage：w = n_obs_bars/8640；σ0_used = w·σ0_raw + (1-w)·σ0_ref，
    σ0_ref = 同 sigma_bucket 内 OK 池 σ0_annual 中位（对齐现有 sigma_bucket 4 档）。

防未来函数：本关不重取数，只 join 上游字段（timestamp/date < T0=1787270400 已由
46/49 号验收核验）。本关新输入仅 gas 价/原生币价（成本换算，非交易信号）。

方案：方案 2（链 gas 均值常数 + 标注假设，成本降级为量级估算）。方案 1 无 gas 历史数据不可行。

产出：
  - data/p3_level6_cost_net_560.csv
  - data/p3_level6_cost_net_560_summary.json

用法：
  - 冒烟（前 N 池）：python3 scripts/p3_g6_cost_net_560.py 25
  - 全量（560 池）： python3 scripts/p3_g6_cost_net_560.py
"""
import csv, json, math, sys
from collections import defaultdict
import numpy as np

from kou_garch_il import gbm_e_il

T0 = 1787270400  # 2026-08-21 00:00:00 UTC

# ---- 成本参数（逐项标注 实测/假设，与 50 号范围清单一致）----
# ---- R-1 gas 口径回填（2026-09-13｜判据 REQ-20260912-defect-fix.md §R-1）----
# 做法 B（**口径敏感性分析**，非逐时点代入）：本窗口无逐时点 gasPrice 历史序列——Etherscan 免费
#   V2 仅 current gas、历史 dailyavggasprice 为 Pro 端点不可用、公共 RPC 历史 gas 回测失败
#   → 无法用做法 A；故统一按新口径重算，并按判据要求显式标注为「口径敏感性分析」。
# 点估计口径 = 执行层地板对齐 1 gwei（real_exit/guard_policy.py:99 GAS_RESERVE_FLOOR_GAS_PRICE_WEI）；
#   NATIVE_USD = T0(2026-08-21 00:00 UTC) 时点价（防未来函数，沿用 batch4_item14 口径）。
# 四套口径登记见 p3_reworks/gas_caliber.py；旧口径 3 gwei 仅在对比表中出现，不得再作点估计。
# GAS_UNITS：⚠️ 未验证假设（真实合约调用 gas 消耗未经链上验证；S5 §288/旋钮#14），不得当已知量用
# ---- R-1b（2026-09-13）：gas 常量改为单一真源 import，禁止再本地复制（根治 F1）----
import os as _os, sys as _sys
_GC_DIR = '/root/.openclaw/workspace-quant/p3_reworks'
if _GC_DIR not in _sys.path:
    _sys.path.append(_GC_DIR)
from gas_caliber import (  # noqa: E402  单一口径源 p3_reworks/gas_caliber.py
    GAS_UNITS, GAS_UNITS_VERIFIED, GAS_PRICE_GWEI, NATIVE_USD, ACTIVE_CALIBER,
)
if GAS_UNITS_VERIFIED is not False:  # 显式 raise：assert 可被 python -O 剥离
    raise AssertionError('GAS_UNITS 未验证假设旗标被改，须先复验再动')  # 未验证假设，不得当已知量
SLIPPAGE_BPS_BUCKET = {'<50%': 0.001, '50-100%': 0.002, '100-200%': 0.0035, '>=200%': 0.005}
SLIPPAGE_BPS_FALLBACK = 0.003  # 兜底：无 sigma_bucket 用保守 30bps
# 滑点按池波动率分档（2026-09-02 返工清单第14项）：高波动币对真实滑点 20~50bps，
# 原固定 10bps 低估 2~5 倍。映射表：σ<50%→10bps(稳定币对不变)、50-100%→20bps、100-200%→35bps、≥200%→50bps。
SWAP_FRACTION = 0.5            # 假设：再平衡 swap 名义 = 50% 仓位
REF_CAPITAL_TIERS = [100.0, 1000.0, 10000.0]   # 2026-09-02 返工清单第9项：本金三档浮动（$100/$1k/$10k）
REF_CAPITAL = REF_CAPITAL_TIERS[0]              # 主口径默认 $100（第1批修正后）；gas_30d_frac 随本金反比缩放
TVL_MIN = 50_000.0             # 假设：绝对 TVL 过滤阈值（46 号建议③）
IL_FALLBACK = 1.13             # 兜底：无有效 κ 的池用 κ 中位 1.13（纯跳跃，σ0 口径）
CALIB_CLIP = (1.0, 3.0)        # 稳健性：κ 裁剪区间（跳跃只增不减 E[IL]，下界 1.0）
SHRINK_THRESHOLD = 8640        # spec Step8：低 bar 门槛（30 天 × 288 = 8640 bar）

BASE = '/root/.openclaw/workspace/crypto-dashboard'
L5_CSV = f'{BASE}/data/p3_level5_exit_freq_560.csv'
L3_CSV = f'{BASE}/data/p3_level3_il_560.csv'
L4_CSV = f'{BASE}/data/p3_level4_fee_560_v2.csv'
PARAMS_CSV = f'{BASE}/data/p3_level3b_kou_garch_params_560.csv'
KAPPA_CSV = f'{BASE}/data/p3_level3b_kou_garch_kappa_560.csv'
OUT_CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'
OUT_JSON = f'{BASE}/data/p3_level6_cost_net_560_summary.json'


def fin(v):
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def clip(x, lo, hi):
    if np.isfinite(x):
        return float(min(max(x, lo), hi))
    return np.nan


def gas_price_gwei(chain):
    return GAS_PRICE_GWEI.get(chain, np.nan)


def native_usd(chain):
    return NATIVE_USD.get(chain, np.nan)

def slippage_bps(sigma_bucket):
    return SLIPPAGE_BPS_BUCKET.get(sigma_bucket, SLIPPAGE_BPS_FALLBACK)


# ε(Δ) 资本效率（= 第 4 关 epsilon_v3 / g7 EPS），g6 只用 Δ=1% 固定带
def epsilon(d):
    pa, pb = 1.0 - d, 1.0 + d
    denom = 2.0 - 1.0 / math.sqrt(pb) - math.sqrt(pa)
    return 2.0 / denom if denom > 0 else np.nan


EPS_D1 = epsilon(0.01)

# ε 捕获率折扣（返工第 1 批第 2 条：fee 按 Δ 档打折，模拟实际捕获不足；与 g7 一致）
# g6 固定 Δ=1% 带 → 用 CAPTURE[0.01] = 0.45
CAPTURE = {0.005: 0.18, 0.01: 0.45, 0.02: 0.63, 0.05: 1.00}


def load():
    l5 = list(csv.DictReader(open(L5_CSV)))
    l3 = {(r['chain'], r['address']): r for r in csv.DictReader(open(L3_CSV))}
    l4 = {(r['chain'], r['address']): r for r in csv.DictReader(open(L4_CSV))}
    params = {r['address']: r for r in csv.DictReader(open(PARAMS_CSV))}
    kappa = {r['address']: r for r in csv.DictReader(open(KAPPA_CSV))}
    return l5, l3, l4, params, kappa


def build_sigma0_ref(params_by_addr, l5map_by_addr):
    """spec Step8 档位参考：同 sigma_bucket 内 OK 池（数据充足）σ0_annual 中位。
    分桶口径对齐现有 sigma_bucket（4 档）；只在数据充足(OK)池上聚合，避免短样本虚高污染。"""
    buckets = defaultdict(list)
    for addr, pr in params_by_addr.items():
        if pr.get('sample_flag') == 'ok':
            s0 = fin(pr.get('sigma0_annual'))
            sb = l5map_by_addr.get(addr, {}).get('sigma_bucket', '')
            if np.isfinite(s0) and s0 > 0 and sb:
                buckets[sb].append(s0)
    return {sb: float(np.median(vals)) for sb, vals in buckets.items()}


def sigma0_used(pr, sigma_bucket, s0_ref):
    """低 bar 池 σ0 shrinkage（spec Step8）：σ0_used = w·σ0_raw + (1-w)·σ0_ref，w=n_obs_bars/8640。"""
    if not pr:
        return np.nan
    s0 = fin(pr.get('sigma0_annual'))
    if not np.isfinite(s0) or s0 <= 0:
        return np.nan
    flag = pr.get('sample_flag', '')
    nb = fin(pr.get('n_obs_bars'))
    if flag == 'short' or (np.isfinite(nb) and nb < SHRINK_THRESHOLD):
        w = min(max(nb / float(SHRINK_THRESHOLD), 0.0), 1.0)
        ref = s0_ref.get(sigma_bucket, np.nan)
        if np.isfinite(ref):
            return w * s0 + (1.0 - w) * ref
    return s0


def compute_row(r, r4, l3row, prow, krow, sigma_bucket, s0_ref):
    chain = r['chain']
    # fee 口径修正（2026-09-02 返工清单第 5 项）：去掉 pin_daily 双重占用，统一用固定带 pin_30d，与 g7 一致
    y_full = fin(r4.get('y_full_daily')) if r4 else np.nan
    pin_30d_d1 = fin(r.get('pin_30d_d1'))
    e_il_1d = fin(r.get('E_il_1d'))
    # σ0 口径：E_il_30d 用 gbm_e_il(σ0, 30/365, 1%) 闭式重算（不再读 L5 sigma_used 口径）
    sigma0_ann = fin(prow.get('sigma0_annual')) if prow else np.nan
    sigma0 = sigma0_used(prow, sigma_bucket, s0_ref) if prow else np.nan
    e_il_30d = gbm_e_il(sigma0, 30.0 / 365.0, 0.01) if np.isfinite(sigma0) else np.nan
    n_exit = fin(r.get('n_exit_30d_d1'))
    exit_rate = fin(r.get('exit_rate_d1'))
    tvl_med = fin(r.get('tvl_median_30d'))
    tvl_latest = fin(r.get('tvl_latest'))

    # IL 校准因子 = 纯跳跃 κ（σ0 口径，Δ=1%、t=30d），clip[1.0, 3.0]
    kappa = fin(krow.get('kappa_diffusion')) if krow else np.nan
    calib_raw = kappa
    calib_factor = clip(kappa, CALIB_CLIP[0], CALIB_CLIP[1])
    il_fallback = 0 if np.isfinite(calib_factor) else 1
    il_cal_mult = calib_factor if np.isfinite(calib_factor) else IL_FALLBACK

    # 各项成本（fraction）
    # fee(Δ=1%) = y_full × ε(1%) × pin_30d × 30（任务书唯一定义，单一固定带占用，30 天）
    fee_income_30d = y_full * EPS_D1 * CAPTURE[0.01] * pin_30d_d1 * 30.0 if (np.isfinite(y_full) and np.isfinite(pin_30d_d1)) else np.nan
    il_30d_cal = e_il_30d * il_cal_mult if np.isfinite(e_il_30d) else np.nan

    gpg = gas_price_gwei(chain)
    nusd = native_usd(chain)
    gas_per_rebal_usd = GAS_UNITS * gpg * 1e-9 * nusd if (np.isfinite(gpg) and np.isfinite(nusd)) else np.nan
    gas_30d_usd = n_exit * gas_per_rebal_usd if (np.isfinite(n_exit) and np.isfinite(gas_per_rebal_usd)) else np.nan
    gas_30d_frac = gas_30d_usd / REF_CAPITAL if np.isfinite(gas_30d_usd) else np.nan
    slip_bps = slippage_bps(sigma_bucket)
    slippage_30d_frac = n_exit * SWAP_FRACTION * slip_bps if np.isfinite(n_exit) else np.nan
    # 2026-09-02 返工清单第9项：本金三档浮动 → gas 占比（随本金反比缩放）+ 对应 net_30d
    gas_frac_c1000 = gas_30d_usd / 1000.0 if np.isfinite(gas_30d_usd) else np.nan
    gas_frac_c10000 = gas_30d_usd / 10000.0 if np.isfinite(gas_30d_usd) else np.nan
    net_30d_c1000 = (fee_income_30d - il_30d_cal - gas_frac_c1000 - slippage_30d_frac) if all(np.isfinite(x) for x in (fee_income_30d, il_30d_cal, gas_frac_c1000, slippage_30d_frac)) else np.nan
    net_30d_c10000 = (fee_income_30d - il_30d_cal - gas_frac_c10000 - slippage_30d_frac) if all(np.isfinite(x) for x in (fee_income_30d, il_30d_cal, gas_frac_c10000, slippage_30d_frac)) else np.nan

    # ---- 2026-09-02 返工第2批第4步：自洽口径净收益 A/B（CEO 拍板两个都要）----
    # 口径 A「被动持有」(set-and-forget 基准)：纯 fee - IL（去掉 gas 与滑点）
    net_A = (fee_income_30d - il_30d_cal) if (np.isfinite(fee_income_30d) and np.isfinite(il_30d_cal)) else np.nan
    # 口径 B「出界即再平衡」：满 30 天 fee（每次出界重新居中、价格始终在区间内）+ 每次换仓结算持有期 IL
    fee_B = y_full * EPS_D1 * CAPTURE[0.01] * 30.0 if np.isfinite(y_full) else np.nan
    il_B = np.nan
    if np.isfinite(sigma0) and np.isfinite(n_exit) and n_exit > 0 and np.isfinite(il_cal_mult):
        il_B = n_exit * gbm_e_il(sigma0, (30.0 / n_exit) / 365.0, 0.01) * il_cal_mult
    net_B = (fee_B - il_B - gas_30d_frac - slippage_30d_frac) if all(np.isfinite(x) for x in (fee_B, il_B, gas_30d_frac, slippage_30d_frac)) else np.nan

    net_30d = np.nan
    net_30d_gbm = np.nan
    net_30d_no_gas = np.nan
    cost_chain_ok = 0
    if all(np.isfinite(x) for x in (fee_income_30d, il_30d_cal, gas_30d_frac, slippage_30d_frac)):
        cost_chain_ok = 1
        net_30d = fee_income_30d - il_30d_cal - gas_30d_frac - slippage_30d_frac
    if all(np.isfinite(x) for x in (fee_income_30d, e_il_30d, gas_30d_frac, slippage_30d_frac)):
        net_30d_gbm = fee_income_30d - e_il_30d - gas_30d_frac - slippage_30d_frac
    if all(np.isfinite(x) for x in (fee_income_30d, il_30d_cal, slippage_30d_frac)):
        net_30d_no_gas = fee_income_30d - il_30d_cal - slippage_30d_frac

    gas_share_of_fee = (gas_30d_frac / fee_income_30d) if (np.isfinite(gas_30d_frac) and np.isfinite(fee_income_30d) and fee_income_30d > 1e-12) else np.nan
    breakeven_capital = (gas_30d_usd / net_30d_no_gas) if (np.isfinite(gas_30d_usd) and np.isfinite(net_30d_no_gas) and net_30d_no_gas > 1e-12) else np.nan

    # TVL 过滤
    tvl_used = tvl_med if np.isfinite(tvl_med) else (tvl_latest if np.isfinite(tvl_latest) else np.nan)
    tvl_src = 'median30d' if np.isfinite(tvl_med) else ('latest' if np.isfinite(tvl_latest) else '')
    tvl_filter_pass = 1 if (np.isfinite(tvl_used) and tvl_used >= TVL_MIN) else 0

    return dict(
        fee_income_30d=fee_income_30d, calib_factor=calib_factor, calib_raw=calib_raw,
        il_fallback=il_fallback, il_30d_cal=il_30d_cal, E_il_30d=e_il_30d,
        sigma0_annual=sigma0_ann, sigma0_used=sigma0, kappa_diffusion=kappa,
        gas_price_gwei=gpg, gas_per_rebal_usd=gas_per_rebal_usd,
        gas_30d_usd=gas_30d_usd, gas_30d_frac=gas_30d_frac,
        slippage_30d_frac=slippage_30d_frac, slippage_bps_used=slip_bps,
        net_30d=net_30d, net_30d_gbm=net_30d_gbm, net_30d_no_gas=net_30d_no_gas,
        net_30d_c1000=net_30d_c1000, net_30d_c10000=net_30d_c10000,
        gas_frac_c1000=gas_frac_c1000, gas_frac_c10000=gas_frac_c10000,
        net_A=net_A, fee_B=fee_B, il_B=il_B, net_B=net_B,
        gas_share_of_fee=gas_share_of_fee, breakeven_capital=breakeven_capital,
        tvl_used=tvl_used, tvl_src=tvl_src, tvl_filter_pass=tvl_filter_pass,
        cost_chain_ok=cost_chain_ok,
    )


FIELDNAMES = [
    'chain', 'address', 'protocol', 'method', 'method_used', 'degraded_flag',
    'sigma_final', 'sigma_pct', 'sigma_bucket', 'is_stable', 'is_main',
    'tvl_median_30d', 'tvl_latest', 'tvl_used', 'tvl_src', 'tvl_filter_pass',
    'fee_ceil_daily_d1', 'fee_sat_days_d1', 'fee_income_30d',
    'E_il_1d', 'E_il_30d', 'emp_mean_1d',
    'sigma0_annual', 'sigma0_used', 'kappa_diffusion', 'calib_raw', 'calib_factor',
    'il_fallback', 'il_30d_cal',
    'n_exit_30d_d1', 'exit_rate_d1',
    'gas_price_gwei', 'gas_per_rebal_usd', 'gas_30d_usd', 'gas_30d_frac',
    'slippage_30d_frac', 'slippage_bps_used', 'net_30d', 'net_30d_gbm', 'net_30d_no_gas',
    'net_A', 'fee_B', 'il_B', 'net_B',
    'net_30d_c1000', 'net_30d_c10000', 'gas_frac_c1000', 'gas_frac_c10000',
    'gas_share_of_fee', 'breakeven_capital', 'cost_chain_ok',
]


def fmt(v):
    return '' if (isinstance(v, float) and np.isnan(v)) else v


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    l5, l3map, l4map, params, kappa = load()
    if limit:
        l5 = l5[:limit]

    l5map_by_addr = {r['address']: r for r in l5}
    s0_ref = build_sigma0_ref(params, l5map_by_addr)

    out = []
    for r in l5:
        key = (r['chain'], r['address'])
        addr = r['address']
        c = compute_row(r, l4map.get(key), l3map.get(key), params.get(addr), kappa.get(addr),
                        r.get('sigma_bucket', ''), s0_ref)
        rec = {k: r.get(k, '') for k in ['chain', 'address', 'protocol', 'method', 'method_used',
                                          'degraded_flag', 'sigma_final', 'sigma_pct', 'sigma_bucket',
                                          'is_stable', 'is_main', 'tvl_median_30d', 'tvl_latest',
                                          'fee_ceil_daily_d1', 'fee_sat_days_d1', 'E_il_1d', 'E_il_30d',
                                          'n_exit_30d_d1', 'exit_rate_d1']}
        # 数值化上游列，保证 CSV 类型一致
        for k in ['sigma_final', 'sigma_pct', 'tvl_median_30d', 'tvl_latest',
                  'fee_ceil_daily_d1', 'fee_sat_days_d1', 'E_il_1d', 'E_il_30d',
                  'n_exit_30d_d1', 'exit_rate_d1']:
            rec[k] = fin(r.get(k))
        rec['emp_mean_1d'] = fin(l3map.get(key, {}).get('emp_mean_1d'))
        rec.update(c)
        out.append(rec)

    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=FIELDNAMES, extrasaction='ignore')
        w.writeheader()
        for r in out:
            w.writerow({k: fmt(r.get(k)) for k in FIELDNAMES})
    print(f'[cost] 逐池表 {len(out)} 行 -> {OUT_CSV}')

    # ---- 自洽核验（验收标准 4）----
    maxdiff = 0.0
    n_checked = 0
    for r in out:
        if r['cost_chain_ok'] == 1:
            recompute = (r['fee_income_30d'] - r['il_30d_cal'] - r['gas_30d_frac'] - r['slippage_30d_frac'])
            maxdiff = max(maxdiff, abs(recompute - r['net_30d']))
            n_checked += 1
    print(f'[selfcheck] 成本链自洽：{n_checked} 池 diff 最大 = {maxdiff:.2e}（应=0）')

    # ---- 汇总 ----
    summary = _summary(out)
    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=_json_default)
    print(f'[summary] -> {OUT_JSON}')
    _print_summary(summary)


def _json_default(o):
    if isinstance(o, (np.floating, float)):
        return None if np.isnan(o) else float(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    return str(o)


def _med_frac(subset, col='net_30d'):
    vals = [fin(r.get(col)) for r in subset]
    vals = [v for v in vals if np.isfinite(v)]
    if not vals:
        return None
    a = np.array(vals)
    return dict(median=float(np.median(a)), mean=float(a.mean()),
                n=len(vals), pos_frac=float((a > 0).mean()))


def _summary(out):
    s = {
        'level': 6, 'title': '成本建模', 'T0': T0, 'hold_days': 30,
        'params': {
            'gas_units_per_rebalance': GAS_UNITS,
            'gas_price_gwei': GAS_PRICE_GWEI,
            'native_usd': NATIVE_USD,
            'slippage_bps_bucket': SLIPPAGE_BPS_BUCKET, 'slippage_bps_fallback': SLIPPAGE_BPS_FALLBACK,
            'slippage_assumption': '按 sigma_bucket 分档：σ<50%→10bps、50-100%→20bps、100-200%→35bps、≥200%→50bps（高波动币对真实滑点20~50bps，返工清单第14项）',
            'swap_fraction': SWAP_FRACTION,
            'reference_capital_usd': REF_CAPITAL, 'reference_capital_tiers': REF_CAPITAL_TIERS,
            'capital_tiers_note': '返工清单第9项：本金三档浮动；gas_30d_frac 随本金反比缩放（$100→$1k÷10→$10k÷100），slippage/IL/fee 为占比不随本金变',
            'tvl_min_usd': TVL_MIN,
            'il_fallback': IL_FALLBACK, 'calib_clip': list(CALIB_CLIP),
            'sigma_caliber': 'sigma0（5m 去跳连续扩散波动率，参数表 sigma0_annual）',
            'calib_source': 'kappa_diffusion（纯跳跃 κ，Δ=1%、t=30d，clip[1.0,3.0]）',
            'sigma0_shrinkage': 'spec Step8：低 bar 池(n_obs_bars<8640) σ0 向同 sigma_bucket OK 池中位收缩，w=n_obs_bars/8640',
            'scheme': '方案2（链gas均值常数+标注假设，量级估算）',
            'fee_formula': 'fee_income_30d = y_full × ε(1%) × CAPTURE[0.01] × pin_30d_d1 × 30（单一固定带 pin_30d，2026-09-02 修正双重占用；2026-09-03 补 ε 捕获率折扣 0.45）',
            'capture_discount': CAPTURE,
            'capture_note': '2026-09-03 返工第1批第2项补漏：g6 手续费收入补乘 ε 捕获率折扣（Δ=1% → 0.45），此前漏乘致 headline 虚高',
            'net_A_formula': '被动持有口径A：net_A = fee_income_30d - il_30d_cal（去 gas/滑点，set-and-forget 基准）',
            'net_B_formula': '出界即再平衡口径B：fee_B = y_full × ε(1%) × CAPTURE[0.01] × 30（满30天）；IL_B = n_exit × gbm_e_il(σ0_used, (30/n_exit)/365, 1%) × calib_factor；gas_B=gas_30d_frac；slippage_B=slippage_30d_frac；net_B = fee_B - IL_B - gas_B - slippage_B',
            'net_30d_note': 'net_30d 为旧混搭口径（fee被动+gas/滑点再平衡），2026-09-02 返工第2批第4步起作废、仅作对照',
        },
        'n_total': len(out),
        'n_cost_chain_ok': sum(1 for r in out if r.get('cost_chain_ok') == 1),
    }
    stable = [r for r in out if r.get('is_stable') == '1']
    stable_chain_ok = sum(1 for r in stable if r.get('cost_chain_ok') == 1)
    s['stable'] = dict(n=len(stable), n_cost_chain_ok=stable_chain_ok,
                       frac=stable_chain_ok / len(stable) if stable else None)
    stable_filt = [r for r in stable if r.get('tvl_filter_pass') == 1]
    s['stable_filtered'] = dict(n=len(stable_filt))

    groups = [
        ('all', out),
        ('main', [r for r in out if r.get('is_main') == '1']),
        ('stable', stable),
        ('stable_filtered', stable_filt),
    ]
    s['net'] = {}
    for name, g in groups:
        s['net'][name] = _med_frac(g, 'net_30d')
        s['net'][name]['net_30d_gbm'] = _med_frac(g, 'net_30d_gbm')
        s['net'][name]['net_30d_no_gas'] = _med_frac(g, 'net_30d_no_gas')
        s['net'][name]['net_A'] = _med_frac(g, 'net_A')
        s['net'][name]['net_B'] = _med_frac(g, 'net_B')

    # κ / σ0 生效核验（验收：calib_factor 来自 κ 表，σ 口径已切换）
    calibs = [fin(r.get('calib_factor')) for r in out if np.isfinite(fin(r.get('calib_factor')))]
    kappas = [fin(r.get('kappa_diffusion')) for r in out if np.isfinite(fin(r.get('kappa_diffusion')))]
    s0s = [fin(r.get('sigma0_used')) for r in out if np.isfinite(fin(r.get('sigma0_used')))]
    s['calib_factor_dist'] = (dict(median=float(np.median(calibs)), mean=float(np.mean(calibs)),
                                   min=float(np.min(calibs)), max=float(np.max(calibs)),
                                   n=len(calibs)) if calibs else None)
    s['kappa_diffusion_dist'] = (dict(median=float(np.median(kappas)), mean=float(np.mean(kappas)),
                                      min=float(np.min(kappas)), max=float(np.max(kappas)),
                                      n=len(kappas)) if kappas else None)
    s['sigma0_used_dist'] = (dict(median=float(np.median(s0s)), mean=float(np.mean(s0s)),
                                  n=len(s0s)) if s0s else None)
    # 低 bar 池 shrinkage 生效核验
    n_shrunk = sum(1 for r in out if np.isfinite(fin(r.get('sigma0_used'))) and np.isfinite(fin(r.get('sigma0_annual')))
                   and abs(fin(r.get('sigma0_used')) - fin(r.get('sigma0_annual'))) > 1e-12)
    s['n_sigma0_shrunk'] = n_shrunk

    # σ 分档
    buckets = ['<50%', '50-100%', '100-200%', '>=200%']
    s['by_sigma'] = {}
    for b in buckets:
        g = [r for r in out if r.get('sigma_bucket') == b]
        gf = [r for r in g if r.get('tvl_filter_pass') == 1]
        s['by_sigma'][b] = dict(
            n=len(g), n_filtered=len(gf),
            net=_med_frac(g, 'net_30d'), net_filtered=_med_frac(gf, 'net_30d'),
            net_A=_med_frac(g, 'net_A'), net_A_filtered=_med_frac(gf, 'net_A'),
            net_B=_med_frac(g, 'net_B'), net_B_filtered=_med_frac(gf, 'net_B'))
    # σ<50% 口径补丁（49 号）：纯5m vs 含日线降级
    s50 = [r for r in out if r.get('sigma_bucket') == '<50%']
    s['sigma_lt50_split'] = {
        'all': _med_frac(s50, 'net_30d'),
        'pure_5m': _med_frac([r for r in s50 if r.get('method_used') == '5m'], 'net_30d'),
        'daily_degraded': _med_frac([r for r in s50 if r.get('method_used') == 'daily'], 'net_30d'),
    }
    s['sigma_lt50_split_A'] = {
        'all': _med_frac(s50, 'net_A'),
        'pure_5m': _med_frac([r for r in s50 if r.get('method_used') == '5m'], 'net_A'),
        'daily_degraded': _med_frac([r for r in s50 if r.get('method_used') == 'daily'], 'net_A'),
    }
    s['sigma_lt50_split_B'] = {
        'all': _med_frac(s50, 'net_B'),
        'pure_5m': _med_frac([r for r in s50 if r.get('method_used') == '5m'], 'net_B'),
        'daily_degraded': _med_frac([r for r in s50 if r.get('method_used') == 'daily'], 'net_B'),
    }

    # 本金三档 → net 汇总（返工清单第9项）
    s['net_by_capital'] = {}
    for cap_label, cap_col in [('100', 'net_30d'), ('1000', 'net_30d_c1000'), ('10000', 'net_30d_c10000')]:
        s['net_by_capital'][cap_label] = dict(
            stable_filtered=_med_frac(stable_filt, cap_col),
            all=_med_frac(out, cap_col))

    # gas 是否吃掉稳池利润
    sf = stable_filt
    gas_fracs = [fin(r.get('gas_30d_frac')) for r in sf if np.isfinite(fin(r.get('gas_30d_frac')))]
    gas_share = [fin(r.get('gas_share_of_fee')) for r in sf if np.isfinite(fin(r.get('gas_share_of_fee')))]
    gas_share = [x for x in gas_share if x >= 0]
    s['gas_analysis'] = dict(
        stable_filtered_gas_30d_frac_median=(float(np.median(gas_fracs)) if gas_fracs else None),
        stable_filtered_gas_share_of_fee_median=(float(np.median(gas_share)) if gas_share else None),
        stable_filtered_gas_share_of_fee_p75=(float(np.percentile(gas_share, 75)) if gas_share else None),
    )
    return s


def _print_summary(s):
    print('\n' + '=' * 90)
    print(f"P3 第 6 关成本建模汇总（持有 30 天，参考资本 ${REF_CAPITAL:,.0f}）")
    print('=' * 90)
    print(f"总 {s['n_total']} 池 | 成本链完整 {s['n_cost_chain_ok']} | "
          f"稳池(σ<100%&main) {s['stable']['n']} 池，完整 {s['stable']['n_cost_chain_ok']} "
          f"({s['stable']['frac']*100:.1f}%) | 稳池过滤(TVL≥$50k) {s['stable_filtered']['n']} 池")
    cd = s['calib_factor_dist'] or {}
    kd = s['kappa_diffusion_dist'] or {}
    sd = s['sigma0_used_dist'] or {}
    print(f"  calib_factor(κ clip[1,3]) 中位={cd.get('median', float('nan')):.4f} "
          f"| κ 表中位={kd.get('median', float('nan')):.4f} | σ0_used 中位={sd.get('median', float('nan')):.4f} "
          f"| σ0 shrinkage 生效池数={s.get('n_sigma0_shrunk', 0)}")
    for name in ['all', 'main', 'stable', 'stable_filtered']:
        n = s['net'][name]
        if n and n['median'] is not None:
            print(f"  [{name:>16}] net_30d(旧混搭,作废) 中位={n['median']*100:+.2f}%  转正={n['pos_frac']*100:.1f}%  (n={n['n']})")
        for cal, lbl in [('net_A', 'net_A(被动持有)'), ('net_B', 'net_B(出界即再平衡)')]:
            m = n.get(cal)
            if m and m['median'] is not None:
                print(f"  [{name:>16}] {lbl:>20} 中位={m['median']*100:+.2f}%  转正={m['pos_frac']*100:.1f}%  (n={m['n']})")
    print('  σ 分档（全量 / 过滤后 TVL≥$50k）:')
    for b, v in s['by_sigma'].items():
        net = v['net']; netf = v['net_filtered']
        a = f"net中位={net['median']*100:+.2f}% 转正{net['pos_frac']*100:.0f}%" if net and net['median'] is not None else "net=NA"
        af = f"net_f中位={netf['median']*100:+.2f}% 转正{netf['pos_frac']*100:.0f}%" if netf and netf['median'] is not None else "net_f=NA"
        print(f"    σ{b:<10} n={v['n']:>3}  {a}  |  {af}  (过滤n={v['n_filtered']})")
        na = v.get('net_A'); nb = v.get('net_B')
        sa = f"A中位={na['median']*100:+.2f}% 转正{na['pos_frac']*100:.0f}%" if na and na['median'] is not None else "A=NA"
        sb = f"B中位={nb['median']*100:+.2f}% 转正{nb['pos_frac']*100:.0f}%" if nb and nb['median'] is not None else "B=NA"
        print(f"            A/B口径  {sa}  |  {sb}")
    sp = s['sigma_lt50_split']
    for k in ['all', 'pure_5m', 'daily_degraded']:
        m = sp[k]
        if m and m['median'] is not None:
            print(f"    σ<50% [{k:>14}] net中位={m['median']*100:+.2f}% 转正={m['pos_frac']*100:.1f}% (n={m['n']})")
    ga = s['gas_analysis']
    print(f"  gas 分析（稳池过滤后）：gas_30d_frac 中位={ga['stable_filtered_gas_30d_frac_median']*100:.4f}%  "
          f"gas/fee 中位={ga['stable_filtered_gas_share_of_fee_median']*100:.2f}%  "
          f"gas/fee p75={ga['stable_filtered_gas_share_of_fee_p75']*100:.2f}%")


if __name__ == '__main__':
    main()
