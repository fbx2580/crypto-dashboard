#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 6 关「成本建模」560 池（2026-08-30）
================================================================
把做市全成本链串起来：手续费收入 - 无常损失(逐池经验尾部校准) - gas 费 - 滑点
唯一交付数字：net_30d = fee_income_30d - IL_30d_cal - gas_30d_frac - slippage_30d_frac
（全部折算成"占投入资本的比例"，持有期 30 天）。

唯一定义见 50 号范围清单，本脚本与之一一对应，不允许第二口径。

成本项：
  1. 手续费收入 fee_income_30d = fee_sat_days_d1 * fee_ceil_daily_d1 （实测，第4/5关）
  2. 无常损失   IL_30d_cal = E_il_30d * calib_factor，
     calib_factor = clip(emp_mean_1d / E_gbm_1d, 0.5, 3.0) （第3关逐池经验尾部校准）
  3. gas 费     gas_30d_frac = n_exit_30d * gas_cost_per_rebalance_usd / REF_CAPITAL
  4. 滑点       slippage_30d_frac = n_exit_30d * SWAP_FRACTION * SLIPPAGE_BPS

防未来函数：本关不重取数，只 join 上游字段（timestamp/date <= T0=1787270400 已由
46/49 号验收核验）。本关新输入仅 gas 价/原生币价（成本换算，非交易信号）。

方案：方案 2（链 gas 均值常数 + 标注假设，成本降级为量级估算）。方案 1 无 gas 历史数据不可行。

产出：
  - data/p3_level6_cost_net_560.csv
  - data/p3_level6_cost_net_560_summary.json

用法：
  - 冒烟（前 N 池）：python3 scripts/p3_g6_cost_net_560.py 25
  - 全量（560 池）： python3 scripts/p3_g6_cost_net_560.py
"""
import csv, json, sys
import numpy as np

T0 = 1787270400  # 2026-08-21 00:00:00 UTC

# ---- 成本参数（逐项标注 实测/假设，与 50 号范围清单一致）----
GAS_UNITS = 300_000            # 假设：gas 消耗量/次再平衡（swap~150k + mint~168k ≈ 320k，取 300k）
GAS_PRICE_GWEI = {'bsc': 3.0, 'eth': 10.0}   # 假设：链 gas 均值常数（方案 2）
NATIVE_USD = {'bsc': 694.92, 'eth': 2506.0}  # 实测：ETH/BNB 市价 2026-08-30（仅折 USD）
SLIPPAGE_BPS = 0.001           # 假设：滑点 10 bps
SWAP_FRACTION = 0.5            # 假设：再平衡 swap 名义 = 50% 仓位
REF_CAPITAL = 10_000.0         # 假设：参考投入资本（gas 折算成分数用）
TVL_MIN = 50_000.0             # 假设：绝对 TVL 过滤阈值（46 号建议③）
IL_FALLBACK = 1.26             # 兜底：无 emp 的池用全局 26%（46 号旧口径，仅 26 个日线降级池）
CALIB_CLIP = (0.5, 3.0)        # 稳健性：校准因子裁剪区间

BASE = '/root/.openclaw/workspace/crypto-dashboard'
L5_CSV = f'{BASE}/data/p3_level5_exit_freq_560.csv'
L3_CSV = f'{BASE}/data/p3_level3_il_560.csv'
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


def load():
    l5 = list(csv.DictReader(open(L5_CSV)))
    l3 = {(r['chain'], r['address']): r for r in csv.DictReader(open(L3_CSV))}
    return l5, l3


def compute_row(r, l3row):
    chain = r['chain']
    fee_ceil = fin(r.get('fee_ceil_daily_d1'))
    fee_sat = fin(r.get('fee_sat_days_d1'))
    e_il_1d = fin(r.get('E_il_1d'))
    e_il_30d = fin(r.get('E_il_30d'))
    n_exit = fin(r.get('n_exit_30d_d1'))
    exit_rate = fin(r.get('exit_rate_d1'))
    tvl_med = fin(r.get('tvl_median_30d'))
    tvl_latest = fin(r.get('tvl_latest'))

    # IL 逐池校准因子
    emp1d = fin(l3row.get('emp_mean_1d')) if l3row else np.nan
    egbm1d = fin(l3row.get('E_gbm_1d')) if l3row else np.nan
    calib_raw = emp1d / egbm1d if (np.isfinite(emp1d) and np.isfinite(egbm1d) and egbm1d > 1e-12) else np.nan
    calib_factor = clip(calib_raw, CALIB_CLIP[0], CALIB_CLIP[1])
    il_fallback = 0 if np.isfinite(calib_factor) else 1
    il_cal_mult = calib_factor if np.isfinite(calib_factor) else IL_FALLBACK

    # 各项成本（fraction）
    fee_income_30d = fee_sat * fee_ceil if (np.isfinite(fee_sat) and np.isfinite(fee_ceil)) else np.nan
    il_30d_cal = e_il_30d * il_cal_mult if np.isfinite(e_il_30d) else np.nan

    gpg = gas_price_gwei(chain)
    nusd = native_usd(chain)
    gas_per_rebal_usd = GAS_UNITS * gpg * 1e-9 * nusd if (np.isfinite(gpg) and np.isfinite(nusd)) else np.nan
    gas_30d_usd = n_exit * gas_per_rebal_usd if (np.isfinite(n_exit) and np.isfinite(gas_per_rebal_usd)) else np.nan
    gas_30d_frac = gas_30d_usd / REF_CAPITAL if np.isfinite(gas_30d_usd) else np.nan
    slippage_30d_frac = n_exit * SWAP_FRACTION * SLIPPAGE_BPS if np.isfinite(n_exit) else np.nan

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
        il_fallback=il_fallback, il_30d_cal=il_30d_cal,
        gas_price_gwei=gpg, gas_per_rebal_usd=gas_per_rebal_usd,
        gas_30d_usd=gas_30d_usd, gas_30d_frac=gas_30d_frac,
        slippage_30d_frac=slippage_30d_frac,
        net_30d=net_30d, net_30d_gbm=net_30d_gbm, net_30d_no_gas=net_30d_no_gas,
        gas_share_of_fee=gas_share_of_fee, breakeven_capital=breakeven_capital,
        tvl_used=tvl_used, tvl_src=tvl_src, tvl_filter_pass=tvl_filter_pass,
        cost_chain_ok=cost_chain_ok,
    )


FIELDNAMES = [
    'chain', 'address', 'protocol', 'method', 'method_used', 'degraded_flag',
    'sigma_final', 'sigma_pct', 'sigma_bucket', 'is_stable', 'is_main',
    'tvl_median_30d', 'tvl_latest', 'tvl_used', 'tvl_src', 'tvl_filter_pass',
    'fee_ceil_daily_d1', 'fee_sat_days_d1', 'fee_income_30d',
    'E_il_1d', 'E_il_30d', 'emp_mean_1d', 'calib_raw', 'calib_factor', 'il_fallback', 'il_30d_cal',
    'n_exit_30d_d1', 'exit_rate_d1',
    'gas_price_gwei', 'gas_per_rebal_usd', 'gas_30d_usd', 'gas_30d_frac',
    'slippage_30d_frac', 'net_30d', 'net_30d_gbm', 'net_30d_no_gas',
    'gas_share_of_fee', 'breakeven_capital', 'cost_chain_ok',
]


def fmt(v):
    return '' if (isinstance(v, float) and np.isnan(v)) else v


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    l5, l3map = load()
    if limit:
        l5 = l5[:limit]

    out = []
    for r in l5:
        key = (r['chain'], r['address'])
        c = compute_row(r, l3map.get(key))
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
            'slippage_bps': SLIPPAGE_BPS, 'swap_fraction': SWAP_FRACTION,
            'reference_capital_usd': REF_CAPITAL, 'tvl_min_usd': TVL_MIN,
            'il_fallback': IL_FALLBACK, 'calib_clip': list(CALIB_CLIP),
            'scheme': '方案2（链gas均值常数+标注假设，量级估算）',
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

    # σ 分档
    buckets = ['<50%', '50-100%', '100-200%', '>=200%']
    s['by_sigma'] = {}
    for b in buckets:
        g = [r for r in out if r.get('sigma_bucket') == b]
        gf = [r for r in g if r.get('tvl_filter_pass') == 1]
        s['by_sigma'][b] = dict(
            n=len(g), n_filtered=len(gf),
            net=_med_frac(g, 'net_30d'), net_filtered=_med_frac(gf, 'net_30d'))
    # σ<50% 口径补丁（49 号）：纯5m vs 含日线降级
    s50 = [r for r in out if r.get('sigma_bucket') == '<50%']
    s['sigma_lt50_split'] = {
        'all': _med_frac(s50, 'net_30d'),
        'pure_5m': _med_frac([r for r in s50 if r.get('method_used') == '5m'], 'net_30d'),
        'daily_degraded': _med_frac([r for r in s50 if r.get('method_used') == 'daily'], 'net_30d'),
    }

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
    for name in ['all', 'main', 'stable', 'stable_filtered']:
        n = s['net'][name]
        if n and n['median'] is not None:
            print(f"  [{name:>16}] net_30d 中位={n['median']*100:+.2f}%  转正={n['pos_frac']*100:.1f}%  (n={n['n']})")
    print('  σ 分档（全量 / 过滤后 TVL≥$50k）:')
    for b, v in s['by_sigma'].items():
        net = v['net']; netf = v['net_filtered']
        a = f"net中位={net['median']*100:+.2f}% 转正{net['pos_frac']*100:.0f}%" if net and net['median'] is not None else "net=NA"
        af = f"net_f中位={netf['median']*100:+.2f}% 转正{netf['pos_frac']*100:.0f}%" if netf and netf['median'] is not None else "net_f=NA"
        print(f"    σ{b:<10} n={v['n']:>3}  {a}  |  {af}  (过滤n={v['n_filtered']})")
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
