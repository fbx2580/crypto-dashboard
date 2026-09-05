#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
p3_level10_cvar_calibration.py — 正态 vs 模拟 CVaR 对比校准（2026-09-05 返工，3 代表池）
====================================================================================
目的：量化第 10 关仓位算法里「正态解析 CVaR 低估左尾」的倍数区间。

口径：
  - 正态解析 CVaR（第 10 关现状）：
        cvar_loss = ES_const·σ_hold − μ
        ES_const = φ(z_0.05)/0.05 = 2.0627（z_0.05 = 1.64485）
        σ_hold = σ_pct/100 · √(30/365) = σ0_daily · √30
      （σ0_daily 是去跳扩散波动率；μ 取模拟收益的样本均值，隔离漂移、只比左尾/σ 口径）
  - 模拟 CVaR：Kou-GARCH 蒙特卡洛（n_paths=2000、seed=42、30 天）终端对数收益 R，
        损失 L = −R，95% 经验 CVaR = 最差 5%（R 最小 5%）的平均损失。
  - 低估倍数 = 模拟 CVaR / 正态 CVaR（>1 表示正态低估左尾）。

3 代表池 Kou 参数（来自 p3_g8_rebalance_trigger_560.py 硬编码 + kou_garch_il 估参）：
  s043 低σ BSC : sigma0_daily=0.021655 lambda=2.6457 p=0.536  eta1=132.15 eta2=119.51
  s129 中σ ETH : sigma0_daily=0.10283  lambda=2.1862 p=0.3698 eta1=27.585  eta2=27.939
  s161 高σ ETH : sigma0_daily=0.13241  lambda=2.4568 p=0.4302 eta1=23.739  eta2=22.460

用法：
  python3 p3_level10_cvar_calibration.py
"""
import math, os, sys, json
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kou_garch_il as kg
from kou_garch_il import _kou_kappa

BASE = '/root/.openclaw/workspace/crypto-dashboard'
HORIZON_DAYS = 30.0
N_PATHS = 2000
SEED = 42
ALPHA = 0.95
ES_CONST = 2.0627   # φ(1.64485)/0.05

POOLS = {
    's043': dict(name='低σ BSC', sigma0_daily=0.021655, lam=2.6457, p=0.536,
                 eta1=132.15, eta2=119.51, alpha=0.07770, beta=0.91698, omega=0.01142),
    's129': dict(name='中σ ETH', sigma0_daily=0.10283, lam=2.1862, p=0.3698,
                 eta1=27.585, eta2=27.939, alpha=0.042481, beta=0.940662, omega=0.006038),
    's161': dict(name='高σ ETH', sigma0_daily=0.13241, lam=2.4568, p=0.4302,
                 eta1=23.739, eta2=22.460, alpha=0.09, beta=0.892, omega=0.010958),
}


def sim_log_returns(pool, vol_mode='garch'):
    """返回 30 天终端对数收益 R = ln(p_T/p_0)（p0=1），n_paths=2000, seed=42。"""
    kappa = _kou_kappa(pool['p'], pool['eta1'], pool['eta2'])
    params = {'sigma0_daily': pool['sigma0_daily'], 'lambda': pool['lam'],
              'p': pool['p'], 'eta1': pool['eta1'], 'eta2': pool['eta2'],
              'kappa': kappa, 'omega': pool['omega'], 'alpha': pool['alpha'],
              'beta': pool['beta']}
    terminal = kg.simulate_price_paths(1.0, params, HORIZON_DAYS,
                                       n_paths=N_PATHS, seed=SEED,
                                       vol_mode=vol_mode)
    return np.log(terminal)   # p0=1 → R = ln(p_T)


def empirical_cvar_95(R):
    """95% 经验 CVaR（损失 L=−R 的最差 5% 平均），R 为收益数组。"""
    n = R.size
    k = max(1, int(round(n * (1.0 - ALPHA))))   # 最差 5% 路径数
    worst = np.sort(R)[:k]                       # R 最小 k 个
    return float(-worst.mean())                  # 平均损失


def main():
    rows = []
    for pid, pool in POOLS.items():
        sigma_hold = pool['sigma0_daily'] * math.sqrt(HORIZON_DAYS)   # σ0_daily·√30
        row = {'pool': pid, 'name': pool['name'],
               'sigma0_daily': pool['sigma0_daily'],
               'sigma_hold': sigma_hold}
        for vm in ('const', 'garch'):
            R = sim_log_returns(pool, vol_mode=vm)
            mu_emp = float(R.mean())
            sd_emp = float(R.std(ddof=1))
            cvar_emp = empirical_cvar_95(R)
            cvar_norm = ES_CONST * sigma_hold - mu_emp      # 同漂移、仅扩散 σ0
            cvar_norm_mu0 = ES_CONST * sigma_hold           # 参考：μ=0
            mult = cvar_emp / cvar_norm if cvar_norm > 0 else np.nan
            row[f'{vm}_mu_emp'] = mu_emp
            row[f'{vm}_sd_emp'] = sd_emp
            row[f'{vm}_cvar_emp'] = cvar_emp
            row[f'{vm}_cvar_norm'] = cvar_norm
            row[f'{vm}_cvar_norm_mu0'] = cvar_norm_mu0
            row[f'{vm}_mult'] = mult
        rows.append(row)

    # 打印 + 落盘
    print('=' * 100)
    print(f'正态 vs Kou-GARCH 模拟 CVaR 对比（n_paths={N_PATHS}, seed={SEED}, 30 天, 95% CVaR）')
    print('-' * 100)
    hdr = (f'{"pool":>5} {"name":>8} {"σ_hold":>8} | '
           f'{"μ_emp":>8} {"σ_emp":>8} {"CVaR_emp":>9} {"CVaR_norm":>9} {"倍":>6}')
    print(hdr)
    for vm in ('const', 'garch'):
        print(f'--- vol_mode={vm} ---')
        for r in rows:
            print(f"{r['pool']:>5} {r['name']:>8} {r['sigma_hold']:>8.4f} | "
                  f"{r[vm+'_mu_emp']:>8.4f} {r[vm+'_sd_emp']:>8.4f} "
                  f"{r[vm+'_cvar_emp']:>9.4f} {r[vm+'_cvar_norm']:>9.4f} "
                  f"{r[vm+'_mult']:>6.2f}")

    mults_garch = [r['garch_mult'] for r in rows if np.isfinite(r['garch_mult'])]
    mults_const = [r['const_mult'] for r in rows if np.isfinite(r['const_mult'])]
    print('-' * 100)
    print(f'低估倍数区间（garch）: {min(mults_garch):.2f} ~ {max(mults_garch):.2f}  (n={len(mults_garch)})')
    print(f'低估倍数区间（const）: {min(mults_const):.2f} ~ {max(mults_const):.2f}  (n={len(mults_const)})')

    out = {
        'title': '正态 vs Kou-GARCH 模拟 CVaR 校准（3 代表池）',
        'setup': {'n_paths': N_PATHS, 'seed': SEED, 'horizon_days': HORIZON_DAYS,
                  'alpha': ALPHA, 'ES_const': ES_CONST,
                  'sigma_hold_formula': 'sigma0_daily * sqrt(30)'},
        'pools': rows,
        'mult_range_garch': [min(mults_garch), max(mults_garch)],
        'mult_range_const': [min(mults_const), max(mults_const)],
    }
    with open(f'{BASE}/data/p3_level10_cvar_calibration.json', 'w') as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print(f'\n已落盘: {BASE}/data/p3_level10_cvar_calibration.json')


if __name__ == '__main__':
    main()
