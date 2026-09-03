#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 返工第 12 项收尾 · PancakeSwap V3 协议抽成精确核实 + LP 到手费重算 g6/g7
================================================================================
步骤：
  1) 用精确 LP 到手比例（链上 feeProtocol 解码，见 p3_pcs_protocol_fee_bypool.csv）
     对 PancakeSwap V3 池的 y_full_daily 打折（毛费 → LP 净费）。
  2) 生成打折后的 L4 CSV（新文件，不改原文件）。
  3) 复用生产 g6/g7 脚本（import + 覆盖 L4/L6 路径 + 输出路径），零改动算法层，
     重跑 560 池，产出打折后 L6/L7。
  4) 打折前 vs 打折后对比（读生产 summary JSON，口径与生产 _summary 完全一致）。

铁律：不碰 σ0/κ/p_in/滑点/IL/假TVL；改前 cp 备份；只动 fee 口径。
"""
import csv, json, sys, shutil, os, io, contextlib
import numpy as np
import pandas as pd

BASE = '/root/.openclaw/workspace/crypto-dashboard'
DATA = f'{BASE}/data'
SCRIPTS = f'{BASE}/scripts'
sys.path.insert(0, SCRIPTS)

L4_SRC = f'{DATA}/p3_level4_fee_560_v2.csv'
POOLMAP_CSV = f'{DATA}/p3_pcs_protocol_fee_bypool.csv'   # 精确 per-pool LP share（feeProtocol 解码）

# 打折后新文件（不改原文件）
L4_DISCOUNTED = f'{DATA}/p3_level4_fee_560_v2_pcsnet.csv'
L6_NEW = f'{DATA}/p3_level6_cost_net_560_pcsnet.csv'
L6_NEW_JSON = f'{DATA}/p3_level6_cost_net_560_pcsnet_summary.json'
L7_NEW = f'{DATA}/p3_level7_optimal_delta_560_pcsnet.csv'
L7_NEW_JSON = f'{DATA}/p3_level7_optimal_delta_560_pcsnet_summary.json'

# 官方精确抽成比例（合约 initialize 默认，与链上 151 池 100% 一致）
TIER_PROTOCOL = {
    '0.01%': 33.0,   # fee=100   feeProtocol=3300/10000
    '0.05%': 34.0,   # fee=500   feeProtocol=3400/10000
    '0.25%': 32.0,   # fee=2500  feeProtocol=3200/10000
    '1%':    32.0,   # fee=10000 feeProtocol=3200/10000
}
TIER_LP_SHARE = {k: 1.0 - v / 100.0 for k, v in TIER_PROTOCOL.items()}
TIER_BPS = {'0.01%': 100, '0.05%': 500, '0.25%': 2500, '1%': 10000}

def load_pool_lpshare():
    df = pd.read_csv(POOLMAP_CSV)
    return {(str(r['chain']), str(r['address']).lower()): float(r['lp_share'])
            for _, r in df.iterrows()}

def make_discounted_l4(lp_map):
    with open(L4_SRC, newline='') as f:
        rd = csv.DictReader(f)
        fields = rd.fieldnames
        rows = []
        n_pcs = 0
        for r in rd:
            if r['protocol'] == 'pancakeswap-v3':
                key = (r['chain'], r['address'].lower())
                if key in lp_map:
                    sh = lp_map[key]
                    for col in ('y_full_daily', 'y_full_daily_p90'):
                        v = r.get(col, '')
                        if v not in ('', None):
                            r[col] = repr(float(v) * sh)
                    n_pcs += 1
            rows.append(r)
    with open(L4_DISCOUNTED, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fields, extrasaction='ignore')
        w.writeheader()
        for r in rows:
            w.writerow(r)
    print(f'[L4] 打折后 CSV -> {L4_DISCOUNTED}（PancakeSwap 池打折 {n_pcs} 个）')

def run_g6():
    import p3_g6_cost_net_560 as g6
    g6.L4_CSV = L4_DISCOUNTED
    g6.OUT_CSV = L6_NEW
    g6.OUT_JSON = L6_NEW_JSON
    argv_backup = sys.argv[:]
    sys.argv = ['p3_g6_cost_net_560']
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            g6.main()
    finally:
        sys.argv = argv_backup
    print('[g6] 完成')
    print(buf.getvalue())

def run_g7():
    import p3_g7_optimal_delta_560 as g7
    g7.L6_CSV = L6_NEW
    g7.L4_CSV = L4_DISCOUNTED
    g7.OUT_CSV = L7_NEW
    g7.OUT_JSON = L7_NEW_JSON
    argv_backup = sys.argv[:]
    sys.argv = ['p3_g7_optimal_delta_560']
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            g7.main()
    finally:
        sys.argv = argv_backup
    print('[g7] 完成')
    print(buf.getvalue())

def fin(v):
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan

def compare():
    g6b = json.load(open(f'{DATA}/p3_level6_cost_net_560_summary.json'))
    g6a = json.load(open(L6_NEW_JSON))
    g7b = json.load(open(f'{DATA}/p3_level7_optimal_delta_560_summary.json'))
    g7a = json.load(open(L7_NEW_JSON))
    out = {'g6': {}, 'g7': {}, 'g6_pcs_split': {}}

    for g in ['all', 'main', 'stable', 'stable_filtered']:
        for col in ['net_A', 'net_B']:
            b = g6b['net'][g][col]; a = g6a['net'][g][col]
            out['g6'][f'{g}_{col}'] = dict(before=b, after=a)
    for b in ['<50%', '50-100%', '100-200%', '>=200%']:
        for col in ['net_A', 'net_B']:
            bb = g6b['by_sigma'][b][col]; aa = g6a['by_sigma'][b][col]
            out['g6'][f'sigma_{b}_{col}'] = dict(before=bb, after=aa)
    # g7 main_non_anomaly
    mna = g7b['net_by_caliber']['main_non_anomaly']
    mna_a = g7a['net_by_caliber']['main_non_anomaly']
    for col in ['optimal_net', 'net_A', 'net_B']:
        out['g7'][f'main_non_anomaly_{col}'] = dict(before=mna[col], after=mna_a[col])
    for b in ['<50%', '50-100%', '100-200%', '>=200%']:
        for col in ['net_A', 'net_B']:
            out['g7'][f'sigma_{b}_{col}'] = dict(
                before=g7b['by_sigma'][b][col], after=g7a['by_sigma'][b][col])

    # PCS vs non-PCS（g6 CSV 全量）
    g6b_csv = pd.read_csv(f'{DATA}/p3_level6_cost_net_560.csv')
    g6a_csv = pd.read_csv(L6_NEW)
    pcs = (g6b_csv['protocol'] == 'pancakeswap-v3').to_numpy()
    for name, mb in [('pcs', pcs), ('non_pcs', ~pcs)]:
        for col in ['net_A', 'net_B']:
            def mp(df):
                v = df[col].map(fin).to_numpy(dtype=float)[mb]
                v = v[np.isfinite(v)]
                return dict(median=float(np.median(v)), pos_frac=float((v > 0).mean()), n=int(len(v)))
            out['g6_pcs_split'][f'{name}_{col}'] = dict(before=mp(g6b_csv), after=mp(g6a_csv))
    return out

def fmt_stat(d):
    if not d or d.get('n', 0) == 0:
        return 'n=0'
    return f"{d['median']*100:+.2f}% (转正{d['pos_frac']*100:.1f}%, n={d['n']})"

def main():
    print('=' * 90)
    print('PancakeSwap V3 精确协议抽成（合约 initialize 默认，链上 151 池 100% 一致）')
    for t in ['0.01%', '0.05%', '0.25%', '1%']:
        print(f"  {t:>6} tier (fee={TIER_BPS[t]})  协议抽成 {TIER_PROTOCOL[t]:.2f}%  -> LP 到手 {TIER_LP_SHARE[t]*100:.2f}%")

    ts = 'pcsnet'
    for f in [L4_SRC, f'{DATA}/p3_level6_cost_net_560.csv', f'{DATA}/p3_level7_optimal_delta_560.csv',
              f'{DATA}/p3_level6_cost_net_560_summary.json', f'{DATA}/p3_level7_optimal_delta_560_summary.json']:
        if os.path.exists(f):
            shutil.copy2(f, f + f'.bak_{ts}')
            print(f'[backup] {os.path.basename(f)} -> .bak_{ts}')

    lp_map = load_pool_lpshare()
    make_discounted_l4(lp_map)
    run_g6()
    run_g7()
    cmp = compare()

    print('\n' + '=' * 90)
    print('打折前 vs 打折后 对比（LP 到手费口径）')
    print('=' * 90)
    print('\n--- g6 三口径（net_A=被动持有 / net_B=出界即再平衡）---')
    print(f"{'组':<16} {'口径':<6} {'打折前':<34} {'打折后':<34}")
    for g in ['all', 'main', 'stable', 'stable_filtered']:
        for col in ['net_A', 'net_B']:
            k = f'{g}_{col}'
            print(f"{g:<16} {col:<6} {fmt_stat(cmp['g6'][k]['before']):<34} {fmt_stat(cmp['g6'][k]['after']):<34}")
    print('\n--- g6 PCS vs 非PCS（net_A/net_B 中位）---')
    for name in ['pcs', 'non_pcs']:
        for col in ['net_A', 'net_B']:
            k = f'{name}_{col}'
            print(f"{name:<10} {col:<6} {fmt_stat(cmp['g6_pcs_split'][k]['before']):<34} {fmt_stat(cmp['g6_pcs_split'][k]['after']):<34}")
    print('\n--- g7 主流非假池（最优Δ上）---')
    for col in ['optimal_net', 'net_A', 'net_B']:
        k = f'main_non_anomaly_{col}'
        print(f"{col:<12} {fmt_stat(cmp['g7'][k]['before']):<34} {fmt_stat(cmp['g7'][k]['after']):<34}")

    result = {
        'tier_protocol_pct': TIER_PROTOCOL,
        'tier_lp_share': TIER_LP_SHARE,
        'files': {'l4_discounted': L4_DISCOUNTED, 'l6_new': L6_NEW, 'l7_new': L7_NEW,
                  'l6_json': L6_NEW_JSON, 'l7_json': L7_NEW_JSON},
        'comparison': cmp,
    }
    with open(f'{DATA}/p3_rework12_pcs_protocol_fee_result.json', 'w') as f:
        json.dump(result, f, indent=2,
                  default=lambda o: None if isinstance(o, float) and np.isnan(o) else float(o))
    print(f'\n[result] -> {DATA}/p3_rework12_pcs_protocol_fee_result.json')

if __name__ == '__main__':
    main()
