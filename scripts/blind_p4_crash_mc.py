#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
blind_p4_crash_mc.py — 独立盲算复现：崩盘联合压测（Kou-GARCH 全路径 MC）
=========================================================================
【铁律遵守声明】本实现完全独立编写，未参考/未读取
  /root/.openclaw/workspace/crypto-dashboard/scripts/p4_crash_joint_mc.py（DeepSeek 落地脚本）。
仅使用：
  - 参数清单中给定的数学定义（净收益公式、路径生成规则、走路径规则）
  - kou_garch_il.py 中的 il_loss_vec（IL 损失几何式，已验收数学引擎，direct import）
  - 原始 CSV 数据文件

路径生成（GARCH 递推）、走路径（触界/去抖/re-center）、净收益汇总逻辑全部自己实现。
"""
import math
import numpy as np
import pandas as pd
import sys

sys.path.insert(0, '/root/.openclaw/workspace/crypto-dashboard/scripts')
from kou_garch_il import il_loss_vec  # 只借用几何 IL 损失函数（已验收数学引擎）

BARS_PER_DAY = 288
N_DAYS = 30
N_STEPS = N_DAYS * BARS_PER_DAY   # 8640
DT = 1.0 / BARS_PER_DAY
DEBOUNCE = 12


def _sample_kou(rng, n, p, eta1, eta2):
    """Kou 双指数跳幅采样：n 个样本，上跳概率 p（均值 1/eta1），下跳概率 1-p（均值 -1/eta2）。"""
    if n <= 0:
        return np.empty(0)
    u = rng.random(n)
    up = u < p
    sizes = np.empty(n, dtype=float)
    n_up = int(up.sum())
    if n_up:
        sizes[up] = rng.exponential(1.0 / eta1, n_up)
    if n - n_up:
        sizes[~up] = -rng.exponential(1.0 / eta2, n - n_up)
    return sizes


def simulate_pool_paths(params, delta_pct, n_paths, seed, debounce=DEBOUNCE):
    """
    Kou-GARCH 全路径 MC + 走路径（触界/去抖/re-center），逐 bar 演进。
    返回每条路径的：n_exit（换仓次数）、IL_B（累积已实现无常损失，比例）、pin（带内时间占比）。

    这部分逻辑（GARCH 递推 + 走路径状态机）完全自行实现，未参考 DeepSeek 脚本。
    """
    rng = np.random.default_rng(seed)

    lam = float(params['lambda'])            # 次/天
    p = float(params['p'])
    eta1 = float(params['eta1'])
    eta2 = float(params['eta2'])
    kappa = float(params['kappa_jump_comp'])
    alpha = float(params['alpha'])
    beta = float(params['beta'])
    sigma0_daily = float(params['sigma0_daily'])
    Delta = delta_pct / 100.0

    # 每-bar 稳态方差（与 kou_garch_il.garch_omega_raw 同一关系式，独立推导：
    #   sigma0_daily 是"去跳后扩散"的日化波动率，稳态每-bar方差 = sigma0_daily^2/288）
    sig2_stat = (sigma0_daily ** 2) / BARS_PER_DAY
    persist = alpha + beta
    if persist < 1.0:
        omega = sig2_stat * (1.0 - persist)
    else:
        # IGARCH 边界情形（persist==1，本候选池中 2 个 garch_ok=False 的池属此情况）：
        # 长期无条件方差无定义，omega=0 是标准 IGARCH 处理（方差路径本身是 martingale）。
        omega = 0.0

    X = np.zeros(n_paths)                       # 累积对数价格（p0=1 起点）
    sig2 = np.full(n_paths, sig2_stat)
    center = np.ones(n_paths)                    # 当前区间中心价（走路径 re-center 用）
    cooldown = np.zeros(n_paths, dtype=np.int32)
    n_exit = np.zeros(n_paths, dtype=np.int64)
    IL_B = np.zeros(n_paths)
    in_range_count = np.zeros(n_paths, dtype=np.int64)

    lam_dt = lam * DT

    for _ in range(N_STEPS):
        Z = rng.standard_normal(n_paths)
        eps = np.sqrt(sig2) * Z
        drift = -lam_dt * kappa - 0.5 * sig2
        X = X + drift + eps

        if lam_dt > 0:
            nj = rng.poisson(lam_dt, n_paths)
            pos = np.where(nj > 0)[0]
            if pos.size:
                for jc in np.unique(nj[pos]):
                    idx = pos[nj[pos] == jc]
                    js = _sample_kou(rng, idx.size * jc, p, eta1, eta2).reshape(idx.size, jc).sum(axis=1)
                    X[idx] += js

        # GARCH(1,1) 波动率递推（只喂扩散残差 eps，跳跃不进入，spec 口径）
        sig2 = omega + alpha * (eps ** 2) + beta * sig2
        sig2 = np.maximum(sig2, 1e-14)

        price = np.exp(X)
        lower = center * (1.0 - Delta)
        upper = center * (1.0 + Delta)

        # pin：用本 bar 生效的区间（本 bar re-center 之前）判断带内
        in_range = (price >= lower) & (price <= upper)
        in_range_count += in_range

        # 去抖：先把 cooldown 计数减 1（下限 0）
        cooldown = np.maximum(cooldown - 1, 0)
        active = cooldown == 0
        breach = active & ((price < lower) | (price > upper))

        if breach.any():
            k_exit = price[breach] / center[breach]
            IL_B[breach] += il_loss_vec(k_exit, Delta)
            center[breach] = price[breach]
            n_exit[breach] += 1
            cooldown[breach] = debounce

    pin = in_range_count / N_STEPS
    return n_exit, IL_B, pin


def net_return(fee_income_30d, pin, IL_B, n_exit, gas_per_rebal_usd, slip_frac, mult, capital_usd=1000.0):
    """净收益 = fee_income_30d*pin - IL_B - n_exit*(gas/1000)*mult - n_exit*0.5*slip*mult"""
    fee_term = fee_income_30d * pin
    gas_term = n_exit * (gas_per_rebal_usd / capital_usd) * mult
    slip_term = n_exit * 0.5 * slip_frac * mult
    return fee_term - IL_B - gas_term - slip_term


def run_pool(row, n_paths, seed, mults=(1.5, 2.5, 4.0)):
    params = dict(lambda_=row['lambda'], p=row['p'], eta1=row['eta1'], eta2=row['eta2'],
                  kappa_jump_comp=row['kappa_jump_comp'], alpha=row['alpha'], beta=row['beta'],
                  sigma0_daily=row['sigma0_daily'])
    # 兼容 key 名
    params['lambda'] = row['lambda']

    n_exit, IL_B, pin = simulate_pool_paths(params, row['optimal_delta_pct'], n_paths, seed)

    results = {}
    for mult in mults:
        net = net_return(row['fee_income_30d'], pin, IL_B, n_exit,
                          row['gas_per_rebal_usd'], row['slippage_bps_used'], mult)
        results[mult] = net
    return dict(n_exit=n_exit, IL_B=IL_B, pin=pin, net=results)


if __name__ == '__main__':
    import json
    merged = pd.read_csv('/tmp/candidates_merged.csv')
    print(merged[['rank', 'address', 'optimal_delta_pct', 'fee_income_30d',
                  'gas_per_rebal_usd_l6', 'slippage_bps_used_l6']].to_string())
