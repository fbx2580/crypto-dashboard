#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""批量跑全部 18 个候选池，n_paths=3000/池，汇总 P5/P50/P95/CVaR5%。"""
import pandas as pd
import numpy as np
import time
import json
import sys
sys.path.insert(0, '/root/.openclaw/workspace/crypto-dashboard/scripts')
from blind_p4_crash_mc import run_pool

merged = pd.read_csv('/tmp/candidates_merged.csv')
merged['gas_per_rebal_usd'] = merged['gas_per_rebal_usd_l6']
merged['slippage_bps_used'] = merged['slippage_bps_used_l6']

N_PATHS = 3000
MULTS = (1.5, 2.5, 4.0)

all_results = {}
t_start = time.time()
for _, row in merged.iterrows():
    rank = int(row['rank'])
    addr = row['address']
    t0 = time.time()
    res = run_pool(row, n_paths=N_PATHS, seed=1000 + rank, mults=MULTS)
    dt = time.time() - t0
    n_exit = res['n_exit']
    IL_B = res['IL_B']
    pin = res['pin']
    entry = {
        'rank': rank, 'address': addr, 'chain': row['chain'],
        'delta_pct': float(row['optimal_delta_pct']),
        'fee_income_30d': float(row['fee_income_30d']),
        'gas_per_rebal_usd': float(row['gas_per_rebal_usd']),
        'slippage_bps_used': float(row['slippage_bps_used']),
        'garch_ok': bool(row['garch_ok']),
        'n_exit_mean': float(n_exit.mean()), 'n_exit_median': float(np.median(n_exit)),
        'n_exit_p5': float(np.percentile(n_exit, 5)), 'n_exit_p95': float(np.percentile(n_exit, 95)),
        'pin_mean': float(pin.mean()),
        'IL_B_mean': float(IL_B.mean()), 'IL_B_median': float(np.median(IL_B)),
        'net_by_mult': {}
    }
    for mult in MULTS:
        net = res['net'][mult]
        p5 = float(np.percentile(net, 5))
        p50 = float(np.median(net))
        p95 = float(np.percentile(net, 95))
        cvar5 = float(net[net <= p5].mean())  # CVaR@5% = 尾部均值
        entry['net_by_mult'][str(mult)] = dict(P5=p5, P50=p50, P95=p95, CVaR5=cvar5,
                                                worst=float(net.min()))
    all_results[str(rank)] = entry
    print(f"rank={rank:2d} addr={addr[:12]} delta={row['optimal_delta_pct']:.1f}% "
          f"n_exit_med={np.median(n_exit):.0f} IL_B_med={np.median(IL_B):.3f} "
          f"[mult=2.5 P50={entry['net_by_mult']['2.5']['P50']:.3f} "
          f"P5={entry['net_by_mult']['2.5']['P5']:.3f}] time={dt:.1f}s")

print(f"\nTotal time: {time.time()-t_start:.1f}s")
with open('/tmp/full_batch_results.json', 'w') as f:
    json.dump(all_results, f, indent=2)
print("Saved to /tmp/full_batch_results.json")
