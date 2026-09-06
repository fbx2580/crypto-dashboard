#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 换仓成本日内重估 · 第 2 步：换仓成本冲击（2026-09-06）
================================================================
读 p4_intraday_n_exit_recalc.csv（新 n_exit 4 口径）+ p3_level6_cost_net_560.csv（g6 已算
σ0_used / calib_factor / sigma_bucket / gas_per_rebal_usd / slippage_bps_used）→ 重算换仓成本
（gas + 滑点 + IL_B，公式=范围清单/reproduce_netB/g6 同式），对比旧 n_exit（close 口径）。

换仓成本(n) = gas_frac(n) + slippage_frac(n) + IL_B(n)
  gas_frac(n)     = n × gas_per_rebal_usd / CAPITAL
  slippage_frac(n)= n × 0.5 × slippage_bps_used
  IL_B(n)         = n × gbm_e_il(σ0_used, (30/n)/365, 1%) × calib_factor   (n>0；n=0→0)
本金双档：CAPITAL ∈ {$100（g6 默认）, $1000（OOS 归一口径）}（gas 随本金反比，滑点/IL_B 为占比不随本金）。

产出：
  - data/p4_rebal_cost_impact_summary.json
只读上游 CSV，不碰 p3_g5/p3_g6 原脚本。

用法：python3 scripts/p4_rebal_cost_impact.py
"""
import csv, json, math
import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'
RECALC_CSV = f'{BASE}/data/p4_intraday_n_exit_recalc.csv'
G6_CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'
OUT_JSON = f'{BASE}/data/p4_rebal_cost_impact_summary.json'

MAIN = 0.01
HOLD_DAYS = 30.0
SQRT_PI = math.sqrt(math.pi)
CAPITALS = [100.0, 1000.0]

N_EXIT_COLS = ['n_exit_old', 'n_exit_hl_deb', 'n_exit_hl_raw', 'n_exit_cl_deb', 'n_exit_cl_raw']
NEW_COLS = ['n_exit_hl_deb', 'n_exit_hl_raw', 'n_exit_cl_deb', 'n_exit_cl_raw']


def fin(v):
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def med(x):
    x = [v for v in x if np.isfinite(v)]
    return float(np.median(x)) if x else np.nan


def mean(x):
    x = [v for v in x if np.isfinite(v)]
    return float(np.mean(x)) if x else np.nan


# ---- IL 闭式（与 reproduce_netB / g6 同式，内联重写）----
def il_loss_vec(k, Delta):
    k = np.asarray(k, dtype=float)
    pa, pb = 1.0 - Delta, 1.0 + Delta
    x0 = 1.0 - 1.0 / math.sqrt(pb)
    y0 = 1.0 - math.sqrt(pa)
    H = x0 * k + y0
    sp = np.sqrt(k)
    V = np.empty_like(k)
    below = k < pa
    above = k > pb
    inside = ~(below | above)
    V[below] = (1.0 / math.sqrt(pa) - 1.0 / math.sqrt(pb)) * k[below]
    V[inside] = 2.0 * sp[inside] - k[inside] / math.sqrt(pb) - math.sqrt(pa)
    V[above] = math.sqrt(pb) - math.sqrt(pa)
    return 1.0 - V / H


def gbm_e_il(sigma_ann, t_years, Delta, n=128):
    s = sigma_ann * math.sqrt(t_years)
    m = -0.5 * sigma_ann ** 2 * t_years
    x, w = np.polynomial.hermite.hermgauss(n)
    z = math.sqrt(2.0) * x
    k = np.exp(m + s * z)
    loss = il_loss_vec(k, Delta)
    return float(w @ loss) / SQRT_PI


def il_B(n_exit, sigma0, calib):
    if n_exit is None or not np.isfinite(n_exit) or n_exit <= 0:
        return 0.0
    if not (np.isfinite(sigma0) and np.isfinite(calib)):
        return np.nan
    t = (HOLD_DAYS / n_exit) / 365.0
    return n_exit * gbm_e_il(sigma0, t, MAIN) * calib


def rebal_cost(n_exit, gas_per_rebal, slippage_bps, sigma0, calib, capital):
    """换仓成本 = gas_frac + slippage_frac + IL_B（占投入资本比例）。"""
    if not np.isfinite(n_exit):
        return np.nan
    gas_frac = n_exit * gas_per_rebal / capital if np.isfinite(gas_per_rebal) else np.nan
    slippage_frac = n_exit * 0.5 * slippage_bps if np.isfinite(slippage_bps) else np.nan
    ilb = il_B(n_exit, sigma0, calib)
    if not (np.isfinite(gas_frac) and np.isfinite(slippage_frac) and np.isfinite(ilb)):
        return np.nan
    return gas_frac + slippage_frac + ilb


def main():
    recalc = {r['address']: r for r in csv.DictReader(open(RECALC_CSV))}
    g6 = {r['address']: r for r in csv.DictReader(open(G6_CSV))}

    # 逐池换仓成本（stable 5m 池 + 可对齐 g6 的池）
    rows = []
    for addr, rr in recalc.items():
        g = g6.get(addr)
        if not g:
            continue
        if rr.get('is_stable') != '1':
            continue
        sigma0 = fin(g.get('sigma0_used'))
        calib = fin(g.get('calib_factor'))
        gpr = fin(g.get('gas_per_rebal_usd'))
        slip_bps = fin(g.get('slippage_bps_used'))
        if not (np.isfinite(sigma0) and np.isfinite(calib)):
            continue
        rec = dict(chain=rr['chain'], address=addr, method_used=rr['method_used'],
                   sigma_bucket=rr.get('sigma_bucket', ''))
        for col in N_EXIT_COLS:
            rec[col] = fin(rr.get(col))
        for cap in CAPITALS:
            for col in N_EXIT_COLS:
                rec[f'cost_{col}_c{int(cap)}'] = rebal_cost(rec[col], gpr, slip_bps, sigma0, calib, cap)
        rows.append(rec)

    n_total = len(rows)
    n_5m = sum(1 for r in rows if r['method_used'] == '5m')
    print(f'[cost] stable 池可对齐 g6：{n_total}（其中 5m={n_5m}）')

    # ---- 汇总（stable 5m 池为主口径，全 stable 作对照）----
    summary = {'T0': '见预注册', 'hold_days': HOLD_DAYS, 'capitals': CAPITALS,
               'n_stable': n_total, 'n_stable_5m': n_5m}

    def group_stats(subset, label):
        out = {}
        for cap in CAPITALS:
            old = [r[f'cost_n_exit_old_c{int(cap)}'] for r in subset]
            old_med = med(old)
            out[f'capital_{int(cap)}'] = {'old_cost_median': old_med, 'old_cost_mean': mean(old)}
            for col in NEW_COLS:
                newv = [r[f'cost_{col}_c{int(cap)}'] for r in subset]
                incr = [r[f'cost_{col}_c{int(cap)}'] - r[f'cost_n_exit_old_c{int(cap)}'] for r in subset]
                out[f'capital_{int(cap)}'][col] = dict(
                    n_exit_median=med([r[col] for r in subset]),
                    cost_median=med(newv), cost_mean=mean(newv),
                    incr_median=med(incr), incr_mean=mean(incr))
                if old_med and old_med > 0:
                    out[f'capital_{int(cap)}'][col]['cost_ratio_vs_old'] = med(newv) / old_med
        summary[label] = out
        return out

    for label, subset in [('stable_5m', [r for r in rows if r['method_used'] == '5m']),
                          ('stable_all', rows)]:
        group_stats(subset, label)

    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    # ---- 控制台表 ----
    print('\n' + '=' * 100)
    print('换仓成本（gas+滑点+IL_B）中位：旧(close) vs 新(4口径)，stable 5m 池')
    print('=' * 100)
    for cap in CAPITALS:
        s = summary['stable_5m'][f'capital_{int(cap)}']
        print(f'\n--- CAPITAL=${int(cap):,} ---')
        print(f"  旧 close 换仓成本中位 = {s['old_cost_median']*100:.2f}%  (mean={s['old_cost_mean']*100:.2f}%)")
        for col in NEW_COLS:
            c = s[col]
            print(f"  {col:<16} n_exit中位={c['n_exit_median']:>7.1f}  cost中位={c['cost_median']*100:>8.2f}%  "
                  f"增量中位={c['incr_median']*100:>+8.2f}pp  倍数={c['cost_ratio_vs_old']:.2f}x")

    # ---- 分解（stable 5m，$1000）----
    print('\n' + '=' * 100)
    print('换仓成本增量分解（stable 5m，CAPITAL=$1000，中位，% 资本）')
    print('=' * 100)
    s5m = [r for r in rows if r['method_used'] == '5m']
    for col in NEW_COLS:
        gas_inc = [r[f'cost_{col}_c1000'] - r[f'cost_n_exit_old_c1000'] for r in s5m]
        # 单独拆 gas/slip/IL_B 增量
        parts = []
        for r in s5m:
            g = g6[r['address']]
            gpr = fin(g.get('gas_per_rebal_usd')); slip = fin(g.get('slippage_bps_used'))
            s0 = fin(g.get('sigma0_used')); cal = fin(g.get('calib_factor'))
            no, nn = r['n_exit_old'], r[col]
            if not (np.isfinite(no) and np.isfinite(nn)):
                continue
            dgas = (nn - no) * gpr / 1000.0
            dslip = (nn - no) * 0.5 * slip
            dilb = il_B(nn, s0, cal) - il_B(no, s0, cal)
            parts.append((dgas, dslip, dilb))
        mgas = med([p[0] for p in parts]); mslip = med([p[1] for p in parts]); milb = med([p[2] for p in parts])
        tot = med([p[0]+p[1]+p[2] for p in parts])
        print(f"  {col:<16} 增量中位={tot*100:>+8.2f}pp  =  gas {mgas*100:>+8.2f}pp + 滑点 {mslip*100:>+8.2f}pp + IL_B {milb*100:>+8.2f}pp")

    print(f'\nsaved -> {OUT_JSON}')


if __name__ == '__main__':
    main()
