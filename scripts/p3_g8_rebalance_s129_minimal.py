#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 8 关「rebalance 触发规则」最小验证（2026-09-05，s129 × 3 方案，garch 模式，修复后）
====================================================================================
口径（与 p3_g8_rebalance_trigger_560.py 完全一致，只缩小范围）：
  - 价格路径 = full-Kou（σ0 扩散 + Kou 跳跃），vol_mode='garch'，走修复后的
    kou_garch_il.simulate_price_paths(return_paths=True)。
  - IL 在出界价直接用 il_loss_vec 算（full-Kou 路径的 IL 已含跳跃效应，不再乘 κ）。
  - 3 方案：A(检查1h,hyst=0.25Δ,最小间隔1h) / B(检查1h,hyst=0,最小间隔1h) /
            C(检查4h,hyst=0.5Δ,最小间隔24h)
  - Δ=1%，n_paths=2000，seed=42，本金 $100，30 天。

产出：
  - data/p3_level8_rebalance_s129_minimal.csv
  - 控制台 3 方案对比表
"""
import csv, json, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import p3_g8_rebalance_trigger_560 as g8

BASE = '/root/.openclaw/workspace/crypto-dashboard'
N_PATHS = 2000
SEED = 42
PID = 's129'


def main():
    pool = g8.POOLS[PID]
    print(f'[g8-minimal] {PID} {pool["name"]} 开始路径仿真 n_paths={N_PATHS} seed={SEED} ...', flush=True)
    paths = g8.simulate_full_paths(pool, N_PATHS, SEED)
    print(f'[g8-minimal] 路径仿真完成 shape={paths.shape}', flush=True)

    rows = []
    for sid in ['A', 'B', 'C']:
        scheme = g8.SCHEMES[sid]
        res = g8.run_scheme(pool, scheme, paths)
        s = g8.summarize(res)
        row = dict(pool=PID, pool_name=pool['name'], scheme=sid,
                   check_h=scheme['check_h'], hysteresis=scheme['hysteresis'],
                   min_h=scheme['min_h'], delta=g8.DELTA,
                   net_median=s['net']['median'], net_mean=s['net']['mean'],
                   net_p5=s['net']['p5'], net_p95=s['net']['p95'],
                   n_rebalance=s['n_rebalance'], gas_frac=s['gas_frac'],
                   time_in_band=s['time_in_band'], capture_ratio=s['capture_ratio'],
                   fee_mean=s['fee_mean'], il_mean=s['il_mean'])
        rows.append(row)
        print(f'    {sid}: net median={s["net"]["median"]*100:+.2f}% '
              f'mean={s["net"]["mean"]*100:+.2f}% CI[{s["net"]["p5"]*100:+.2f}%,{s["net"]["p95"]*100:+.2f}%] '
              f'n_reb={s["n_rebalance"]:.1f} gas={s["gas_frac"]*100:.2f}% '
              f'tib={s["time_in_band"]*100:.1f}% capture={s["capture_ratio"]*100:.1f}%',
              flush=True)

    fieldnames = ['pool', 'pool_name', 'scheme', 'check_h', 'hysteresis', 'min_h', 'delta',
                  'net_median', 'net_mean', 'net_p5', 'net_p95', 'n_rebalance', 'gas_frac',
                  'time_in_band', 'capture_ratio', 'fee_mean', 'il_mean']
    out_csv = f'{BASE}/data/p3_level8_rebalance_s129_minimal.csv'
    with open(out_csv, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k) for k in fieldnames})
    print(f'[g8-minimal] CSV -> {out_csv}')

    # 对比表
    print('\n' + '=' * 96)
    print(f'P3 第 8 关最小验证：s129(中σ ETH) × 3 方案（Δ=1%，{N_PATHS} 路径，seed={SEED}，$100，30 天）')
    print('=' * 96)
    hdr = (f'{"方案":<6}{"net中位":>9}{"net均值":>9}{"net[5%,95%]":>22}'
           f'{"n_reb":>7}{"gas%":>7}{"tib%":>7}{"capture%":>9}')
    print(hdr)
    for r in rows:
        print(f'{r["scheme"]:<6}{r["net_median"]*100:>8.2f}%{r["net_mean"]*100:>8.2f}%'
              f'[{r["net_p5"]*100:>8.1f}%,{r["net_p95"]*100:>8.1f}%]'
              f'{r["n_rebalance"]:>7.1f}{r["gas_frac"]*100:>6.2f}%'
              f'{r["time_in_band"]*100:>6.1f}%{r["capture_ratio"]*100:>8.1f}%')


if __name__ == '__main__':
    main()
