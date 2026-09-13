#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 7 关「最优 Δ 决策函数」560 池（2026-08-31，σ0 端到端返工 2026-09-02）
================================================================
把区间宽度 Δ 当变量，网格重算全成本链，找出每池净收益最高的 Δ，
归纳决策函数 Δ*(σ, 费率强度, 成交量代理)。

唯一定义见 55 号范围清单，本脚本与之一一对应，不允许第二口径。

成本链（每池每 Δ，全部 fraction 占投入资本，持有期 30 天）：
  fee(Δ)      = fee_sat_days(Δ) × fee_ceil_daily(Δ)      # fee_sat = pin_30d(Δ)×30
  IL(Δ)       = E_gbm_30d(Δ) × calib_factor               # calib 跨 Δ 常数（55 号假设）
  gas(Δ)      = n_exit_30d(Δ) × gas_per_rebal_usd / $10,000
  slippage(Δ) = n_exit_30d(Δ) × 0.5 × 10bps
  net(Δ)      = fee(Δ) − IL(Δ) − gas(Δ) − slippage(Δ)
最优 Δ = argmax net(Δ) over {0.5%,1%,2%,5%}（净收益最大；平局取更窄 Δ（实测无精确平局，仅注释对齐））。

【2026-09-02 返工：σ 口径切换】见 P3返工_IL跳跃_σ口径与κ接回建议.md
  - IL 基线 σ 从 sigma_used（sigma_final，30m/日线 despike）切到 σ0（5m 去跳）。
  - σ0 直接读第 6 关已写 L6 的 sigma0_used（含 spec Step8 低 bar 池 shrinkage），
    保证与 g6 口径逐池一致（单一来源）。
  - 4 档 E_gbm_30d[Δ]（0.5/1/2/5%）全用 σ0 闭式 gbm_e_il 重算（不再读 L3 的 sigma_used 口径）。
  - calib_factor 仍从 L6 读（现已是纯跳跃 κ = clip(kappa_diffusion, 1.0, 3.0)）。

防未来函数：不重取数，只 join 上游 CSV（均 <T0）；5% 档的 IL 用第 3 关
gbm_e_il 闭式补算、5% 档出界频率由 p3_g7_exit_all_deltas_560.py 复用第 5 关
脚本读同一 <T0 数据库生成。gas 沿用第 6 关常数。

产出：
  - data/p3_level7_optimal_delta_560.csv
  - data/p3_level7_optimal_delta_560_summary.json

用法：
  - 冒烟（前 N 池）：python3 scripts/p3_g7_optimal_delta_560.py 25
  - 全量（560 池）： python3 scripts/p3_g7_optimal_delta_560.py
"""
import csv, json, math, sys
import numpy as np

T0 = 1787270400

# ---- 成本参数（沿用第 6 关，与 51/53 号一致）----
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
# 滑点按池波动率分档（2026-09-02 返工清单第14项，与 g6 一致）
SWAP_FRACTION = 0.5
REF_CAPITAL = 100.0
IL_FALLBACK = 1.13
CALIB_CLIP = (1.0, 3.0)

DELTAS = [('d05', 0.005), ('d1', 0.01), ('d2', 0.02), ('d5', 0.05)]
DELTA_LABEL = {k: v for k, v in DELTAS}
SQRT_PI = math.sqrt(math.pi)

# ε(Δ) 资本效率（任务书公式，= 第 4 关 epsilon_v3）
def epsilon(d):
    pa, pb = 1.0 - d, 1.0 + d
    denom = 2.0 - 1.0 / math.sqrt(pb) - math.sqrt(pa)
    return 2.0 / denom if denom > 0 else np.nan

EPS = {k: epsilon(d) for k, d in DELTAS}

# ε 捕获率折扣（返工第 1 批第 2 条：fee 按 Δ 档打折，模拟实际捕获不足）
CAPTURE = {0.005: 0.18, 0.01: 0.45, 0.02: 0.63, 0.05: 1.00}

BASE = '/root/.openclaw/workspace/crypto-dashboard'
L6_CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'
L4_CSV = f'{BASE}/data/p3_level4_fee_560_v2.csv'
EXIT_CSV = f'{BASE}/data/p3_level7_exit_all_deltas_560.csv'
OUT_CSV = f'{BASE}/data/p3_level7_optimal_delta_560.csv'
OUT_JSON = f'{BASE}/data/p3_level7_optimal_delta_560_summary.json'


def fin(v):
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan


# ---- 第 3 关 IL 闭式（复制自 p3_g3_il_560.py，已核验 diff=0）----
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


def gas_price_gwei(chain):
    return GAS_PRICE_GWEI.get(chain, np.nan)


def native_usd(chain):
    return NATIVE_USD.get(chain, np.nan)

def slippage_bps(sigma_bucket):
    return SLIPPAGE_BPS_BUCKET.get(sigma_bucket, SLIPPAGE_BPS_FALLBACK)


def load():
    l6 = list(csv.DictReader(open(L6_CSV)))
    l4 = {(r['chain'], r['address']): r for r in csv.DictReader(open(L4_CSV))}
    exit_ = {(r['chain'], r['address']): r for r in csv.DictReader(open(EXIT_CSV))}
    return l6, l4, exit_


def compute_row(r6, r4, rx):
    chain = r6['chain']
    key = (chain, r6['address'])

    # IL 校准因子（沿用第 6 关，跨 Δ 常数；现已是纯跳跃 κ）
    calib = fin(r6.get('calib_factor'))
    il_fallback = 1 if (r6.get('il_fallback') in ('1', '1.0')) else 0
    il_cal_mult = calib if np.isfinite(calib) else IL_FALLBACK

    # σ0（含 spec Step8 低 bar 池 shrinkage），g6 已写 L6，单一来源保证逐池一致
    sigma0 = fin(r6.get('sigma0_used'))

    # E_gbm_30d 各档：全用 σ0 闭式重算（0.5/1/2/5%）
    e30 = {}
    for k, d in DELTAS:
        e30[k] = gbm_e_il(sigma0, 30.0 / 365.0, d) if np.isfinite(sigma0) else np.nan

    # gas 单次成本（沿用第 6 关）
    gpg = gas_price_gwei(chain)
    nusd = native_usd(chain)
    gas_per_rebal_usd = GAS_UNITS * gpg * 1e-9 * nusd if (np.isfinite(gpg) and np.isfinite(nusd)) else np.nan

    # 滑点分档：沿用 g6 的 sigma_bucket（L6 单一来源）
    sigma_bucket = r6.get('sigma_bucket', '')
    slip_bps = slippage_bps(sigma_bucket)

    # y_full（第 4 关全区间日费率）+ pin_30d（第 5 关 set-and-forget 占用，本关扩展 4 档）
    y_full = fin(r4.get('y_full_daily')) if r4 else np.nan

    rec = {}
    nets = []
    for k, d in DELTAS:
        pin = fin(rx.get(f'pin_30d_{k}')) if rx else np.nan
        nx = fin(rx.get(f'n_exit_30d_{k}')) if rx else np.nan
        e = e30[k]

        # fee(Δ) = y_full × ε(Δ) × pin_30d(Δ) × 30  （任务书唯一定义，单一占用，30 天）
        fee = EPS[k] * CAPTURE[d] * y_full * pin * 30.0 if (np.isfinite(y_full) and np.isfinite(pin)) else np.nan
        il = e * il_cal_mult if np.isfinite(e) else np.nan
        gas = nx * gas_per_rebal_usd / REF_CAPITAL if (np.isfinite(nx) and np.isfinite(gas_per_rebal_usd)) else np.nan
        slp = nx * SWAP_FRACTION * slip_bps if np.isfinite(nx) else np.nan

        rec[f'fee_{k}'] = fee
        rec[f'il_{k}'] = il
        rec[f'gas_{k}'] = gas
        rec[f'slippage_{k}'] = slp
        rec[f'n_exit_{k}'] = nx
        if all(np.isfinite(x) for x in (fee, il, gas, slp)):
            net = fee - il - gas - slp
            rec[f'net_{k}'] = net
            nets.append((net, k, d))
        else:
            rec[f'net_{k}'] = np.nan
    rec['n_delta_ok'] = len(nets)
    rec['chain_ok'] = 1 if len(nets) == len(DELTAS) else 0
    if nets:
        nets.sort(key=lambda t: (t[0], -t[2]))  # net 最大优先，平局取更窄 Δ（实测无精确平局，仅注释对齐）
        rec['optimal_delta'] = nets[-1][1]
        rec['optimal_delta_pct'] = nets[-1][2] * 100.0
        rec['optimal_net'] = nets[-1][0]
    else:
        rec['optimal_delta'] = ''
        rec['optimal_delta_pct'] = np.nan
        rec['optimal_net'] = np.nan

    # ---- 2026-09-02 返工第2批第4步：自洽口径净收益 A/B（在最优 Δ 上各出一版）----
    rec['net_A'] = np.nan
    rec['fee_B'] = np.nan
    rec['il_B'] = np.nan
    rec['net_B'] = np.nan
    if rec.get('optimal_delta') in DELTA_LABEL:
        k = rec['optimal_delta']
        d = DELTA_LABEL[k]
        fee_opt = rec.get(f'fee_{k}'); il_opt = rec.get(f'il_{k}')
        gas_opt = rec.get(f'gas_{k}'); slp_opt = rec.get(f'slippage_{k}')
        nx_opt = rec.get(f'n_exit_{k}')
        # 口径 A 被动持有：fee - IL（去 gas/滑点）
        rec['net_A'] = (fee_opt - il_opt) if (np.isfinite(fee_opt) and np.isfinite(il_opt)) else np.nan
        # 口径 B 出界即再平衡：满 30 天 fee + 每次换仓结算持有期 IL
        fee_B = y_full * EPS[k] * CAPTURE[d] * 30.0 if np.isfinite(y_full) else np.nan
        il_B = np.nan
        if np.isfinite(sigma0) and np.isfinite(nx_opt) and nx_opt > 0 and np.isfinite(il_cal_mult):
            il_B = nx_opt * gbm_e_il(sigma0, (30.0 / nx_opt) / 365.0, d) * il_cal_mult
        rec['fee_B'] = fee_B
        rec['il_B'] = il_B
        rec['net_B'] = (fee_B - il_B - gas_opt - slp_opt) if all(np.isfinite(x) for x in (fee_B, il_B, gas_opt, slp_opt)) else np.nan

    # 决策函数特征列
    rec['y_full_daily'] = fin(r4.get('y_full_daily')) if r4 else np.nan
    rec['sigma0_used'] = sigma0
    rec['calib_factor'] = calib
    rec['il_fallback'] = il_fallback
    rec['gas_per_rebal_usd'] = gas_per_rebal_usd
    rec['slippage_bps_used'] = slip_bps
    return rec


FIELDNAMES = ['chain', 'address', 'protocol', 'method_used', 'degraded_flag',
              'sigma_final', 'sigma_pct', 'sigma_bucket', 'is_main', 'is_stable',
              'tvl_anomaly_flag', 'y_full_daily', 'calib_factor', 'il_fallback',
              'gas_per_rebal_usd', 'n_delta_ok', 'chain_ok',
              'optimal_delta', 'optimal_delta_pct', 'optimal_net', 'slippage_bps_used',
              'net_A', 'fee_B', 'il_B', 'net_B']


def fmt(v):
    return '' if (isinstance(v, float) and np.isnan(v)) else v


def _med(subset, col):
    vals = [fin(r.get(col)) for r in subset]
    vals = [v for v in vals if np.isfinite(v)]
    if not vals:
        return None
    a = np.array(vals)
    return dict(median=float(np.median(a)), mean=float(a.mean()), n=len(vals),
                pos_frac=float((a > 0).mean()))


def _delta_dist(subset):
    dist = {}
    for k, d in DELTAS:
        dist[k] = sum(1 for r in subset if r.get('optimal_delta') == k)
    dist['n_opt'] = sum(1 for r in subset if r.get('optimal_delta') in DELTA_LABEL)
    return dist


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    l6, l4, exit_ = load()
    if limit:
        l6 = l6[:limit]

    out = []
    for r6 in l6:
        key = (r6['chain'], r6['address'])
        base = {k: r6.get(k, '') for k in ['chain', 'address', 'protocol', 'method_used',
                                           'degraded_flag', 'sigma_final', 'sigma_pct', 'sigma_bucket',
                                           'is_main', 'is_stable', 'tvl_anomaly_flag']}
        for k in ['sigma_final', 'sigma_pct']:
            base[k] = fin(r6.get(k))
        c = compute_row(r6, l4.get(key, {}), exit_.get(key, {}))
        base.update(c)
        out.append(base)

    # ---- 写 CSV（宽表：每 Δ 的 fee/il/gas/slippage/net + 最优 Δ）----
    fieldnames = list(FIELDNAMES)
    for k, _ in DELTAS:
        fieldnames += [f'fee_{k}', f'il_{k}', f'gas_{k}', f'slippage_{k}', f'net_{k}']
    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in out:
            w.writerow({k: fmt(r.get(k)) for k in fieldnames})
    print(f'[level7] 逐池表 {len(out)} 行 -> {OUT_CSV}')

    # ---- 自洽核验（验收标准 4）：独立重算 net = fee - IL - gas - slippage ----
    maxdiff = 0.0
    n_checked = 0
    for r in out:
        for k, _ in DELTAS:
            nv = r.get(f'net_{k}')
            if isinstance(nv, float) and np.isfinite(nv):
                recompute = (fin(r.get(f'fee_{k}')) - fin(r.get(f'il_{k}'))
                             - fin(r.get(f'gas_{k}')) - fin(r.get(f'slippage_{k}')))
                maxdiff = max(maxdiff, abs(recompute - nv))
                n_checked += 1
    print(f'[selfcheck] 成本链自洽：{n_checked} 个 (池×Δ) diff 最大 = {maxdiff:.2e}（应=0）')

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


def _summary(out):
    non_anom = [r for r in out if r.get('tvl_anomaly_flag') != '1']
    main = [r for r in out if r.get('is_main') == '1']
    main_non_anom = [r for r in main if r.get('tvl_anomaly_flag') != '1']
    main_full = [r for r in main_non_anom if r.get('chain_ok') == 1]

    s = {
        'level': 7, 'title': '最优Δ决策函数', 'T0': T0, 'hold_days': 30,
        'deltas': [dict(label=k, value=d) for k, d in DELTAS],
        'params': {
            'gas_units_per_rebalance': GAS_UNITS, 'gas_price_gwei': GAS_PRICE_GWEI,
            'native_usd': NATIVE_USD, 'slippage_bps_bucket': SLIPPAGE_BPS_BUCKET,
            'slippage_bps_fallback': SLIPPAGE_BPS_FALLBACK,
            'slippage_assumption': '按 sigma_bucket 分档：σ<50%→10bps、50-100%→20bps、100-200%→35bps、≥200%→50bps（与 g6 一致，返工清单第14项）',
            'swap_fraction': SWAP_FRACTION, 'reference_capital_usd': REF_CAPITAL,
            'il_fallback': IL_FALLBACK, 'calib_clip': list(CALIB_CLIP),
            'il_calib_assumption': 'calib_factor = 纯跳跃 κ（Δ=1% 口径，σ0 口径），跨 Δ 常数外推（55 号假设）',
            'sigma_caliber': 'sigma0_used（5m 去跳，含 spec Step8 低 bar shrinkage），读自 L6 单一来源',
            'fee_formula': 'fee(Δ) = y_full × ε(Δ) × CAPTURE[Δ] × pin_30d(Δ) × 30（任务书唯一定义，单一占用；修正第6关 fee_sat_days×fee_ceil_daily 的双重占用）',
            'epsilon': {k: EPS[k] for k, _ in DELTAS},
            'capture_discount': {k: CAPTURE[d] for k, d in DELTAS},
            'net_A_formula': '被动持有口径A（最优Δ上）：net_A = fee(Δ) - il(Δ)，去 gas/滑点',
            'net_B_formula': '出界即再平衡口径B（最优Δ上）：fee_B = y_full × ε(Δ) × CAPTURE[Δ] × 30（满30天）；IL_B = n_exit(Δ) × gbm_e_il(σ0, (30/n_exit)/365, Δ) × calib_factor；gas_B=gas(Δ)；slippage_B=slippage(Δ)；net_B = fee_B - IL_B - gas_B - slippage_B',
            'net_30d_note': 'net(Δ)=fee(Δ)-il(Δ)-gas(Δ)-slippage(Δ) 为旧混搭口径，仅用于选最优 Δ、作对照；A/B 为自洽口径',
        },
        'n_total': len(out),
        'n_non_anomaly': len(non_anom),
        'n_main': len(main),
        'n_main_non_anomaly': len(main_non_anom),
        'n_main_full_chain': len(main_full),
        'main_full_chain_frac': (len(main_full) / len(main_non_anom)) if main_non_anom else None,
    }

    # 最优 Δ 分布（主流池，剔假 TVL）
    s['optimal_delta_dist'] = {
        'all_non_anomaly': _delta_dist(non_anom),
        'main_non_anomaly': _delta_dist(main_non_anom),
    }
    s['net_by_caliber'] = {
        'main_non_anomaly': {
            'optimal_net': _med(main_non_anom, 'optimal_net'),
            'net_A': _med(main_non_anom, 'net_A'),
            'net_B': _med(main_non_anom, 'net_B'),
        },
    }

    # 按 σ 分档：最优 Δ 分布 + 最优 net 中位
    buckets = ['<50%', '50-100%', '100-200%', '>=200%']
    s['by_sigma'] = {}
    for b in buckets:
        g = [r for r in main_non_anom if r.get('sigma_bucket') == b]
        gf = [r for r in g if r.get('chain_ok') == 1]
        s['by_sigma'][b] = dict(
            n=len(g), n_full=len(gf),
            delta_dist=_delta_dist(g),
            optimal_net=_med(g, 'optimal_net'),
            net_A=_med(g, 'net_A'),
            net_B=_med(g, 'net_B'))
    # σ<50% 口径补丁（49 号）：纯 5m vs 含日线降级
    s50 = [r for r in main_non_anom if r.get('sigma_bucket') == '<50%']
    s['sigma_lt50_split'] = {
        'all': dict(delta_dist=_delta_dist(s50), optimal_net=_med(s50, 'optimal_net')),
        'pure_5m': dict(delta_dist=_delta_dist([r for r in s50 if r.get('method_used') == '5m']),
                        optimal_net=_med([r for r in s50 if r.get('method_used') == '5m'], 'optimal_net')),
        'daily_degraded': dict(delta_dist=_delta_dist([r for r in s50 if r.get('method_used') == 'daily']),
                               optimal_net=_med([r for r in s50 if r.get('method_used') == 'daily'], 'optimal_net')),
    }

    # 费率强度分档（y_full_daily 四分位，主流非假池）
    yf = [fin(r.get('y_full_daily')) for r in main_non_anom if np.isfinite(fin(r.get('y_full_daily')))]
    s['fee_intensity'] = {}
    if yf:
        q = [np.percentile(yf, 0), np.percentile(yf, 25), np.percentile(yf, 50), np.percentile(yf, 75), np.percentile(yf, 100)]
        labels = ['q1_低', 'q2_中低', 'q3_中高', 'q4_高']
        for i in range(4):
            lo, hi = q[i], q[i + 1]
            g = [r for r in main_non_anom if lo <= fin(r.get('y_full_daily')) <= hi]
            s['fee_intensity'][labels[i]] = dict(
                y_full_range=[lo, hi], n=len(g),
                delta_dist=_delta_dist(g), optimal_net=_med(g, 'optimal_net'))
    return s


def _print_summary(s):
    print('\n' + '=' * 90)
    print('P3 第 7 关最优 Δ 决策汇总（主流池剔假 TVL，持有 30 天）')
    print('=' * 90)
    print(f"总 {s['n_total']} 池 | 非假池 {s['n_non_anomaly']} | 主流 {s['n_main']} "
          f"| 主流非假 {s['n_main_non_anomaly']} | 主流非假完整链 {s['n_main_full_chain']} "
          f"({(s['main_full_chain_frac'] or 0)*100:.1f}%)")
    d = s['optimal_delta_dist']['main_non_anomaly']
    tot = max(d['n_opt'], 1)
    print('  主流非假池最优 Δ 分布：' + '  '.join(
        f"{k}={d[k]}({d[k]*100/tot:.0f}%)" for k, _ in DELTAS))
    print('  σ 分档（主流非假池）：')
    for b, v in s['by_sigma'].items():
        dd = v['delta_dist']; totb = max(dd['n_opt'], 1)
        dist = '  '.join(f"{k}={dd[k]}({dd[k]*100/totb:.0f}%)" for k, _ in DELTAS)
        on = v['optimal_net']
        onstr = f"net中位={on['median']*100:+.2f}%" if on and on['median'] is not None else 'net=NA'
        print(f"    σ{b:<10} n={v['n']:>3}  {onstr}  [{dist}]")
        na = v.get('net_A'); nb = v.get('net_B')
        sa = f"A中位={na['median']*100:+.2f}%" if na and na['median'] is not None else 'A=NA'
        sb = f"B中位={nb['median']*100:+.2f}%" if nb and nb['median'] is not None else 'B=NA'
        print(f"            A/B口径(最优Δ)  {sa}  |  {sb}")
    sp = s['sigma_lt50_split']
    for kk in ['all', 'pure_5m', 'daily_degraded']:
        m = sp[kk]
        dd = m['delta_dist']; totb = max(dd['n_opt'], 1)
        dist = '  '.join(f"{x}={dd[x]}({dd[x]*100/totb:.0f}%)" for x, _ in DELTAS)
        on = m['optimal_net']
        onstr = f"net中位={on['median']*100:+.2f}%" if on and on['median'] is not None else 'net=NA'
        print(f"    σ<50%[{kk:>14}] {onstr}  [{dist}]")
    print('  费率强度分档（y_full_daily 四分位，主流非假池）：')
    for lab, v in s['fee_intensity'].items():
        dd = v['delta_dist']; totb = max(dd['n_opt'], 1)
        dist = '  '.join(f"{k}={dd[k]}({dd[k]*100/totb:.0f}%)" for k, _ in DELTAS)
        on = v['optimal_net']
        onstr = f"net中位={on['median']*100:+.2f}%" if on and on['median'] is not None else 'net=NA'
        print(f"    {lab:<8} n={v['n']:>3} y_full[{v['y_full_range'][0]:.2e},{v['y_full_range'][1]:.2e}]  {onstr}  [{dist}]")


if __name__ == '__main__':
    main()
