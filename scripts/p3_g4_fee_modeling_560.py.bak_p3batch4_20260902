#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 4 关「fee 建模」— 560 池全量重跑（2026-08-30）
================================================================
口径（照 42 号报告第七节 quant 推荐默认，日线统一）：
- 主口径 fees_usd（实际手续费），不补 fee_tier；交叉校验用有效费率 fees_usd/volume_usd。
- y_full = 池实测日费率 = median(fees_usd/tvl_usd)（日频，fees>0 且 tvl>0，且 fee/tvl<=1 剔除>100%/日极值）。
- ε(Δ) = 2/(2 − 1/√(1+Δ) − √(1−Δ))（V3 精确；Δ=1% → ≈200.5）。
- p_in(Δ) = 固定 30 天窗口 [T0-30d, T0]，入场价=窗口首 bar close，带 [P0(1±Δ)] set-and-forget
  的带内 bar 占比（5m bar，与第 5/7 关 pin_30d 完全一致；5m 稀疏/日线池降级为日线固定带）。
  【2026-09-02 返工清单第 7 项（第 2 批第 3 步）：p_in 从日线滚动口径统一到固定带口径】
- fee_ceil = y_full × ε(Δ) × p_in(Δ)（资本效率修正，主看）；fee_floor = y_full × p_in(Δ)（保守下界）。
- 净收益(t) = 手续费收入(t) − E[IL](t)，均为「每 $ 本金」比例。
    * 主口径（照报告公式，fee 为日费率常数）：net_ceil_t = fee_ceil_daily − E[IL]_t   (t∈1d/7d/30d)
    * 经济口径（fee 随时间线性累计）：        net_acc_ceil_t = t × fee_ceil_daily − E[IL]_t
- E[IL] 来自第 3 关 data/p3_level3_il_560.csv（E_gbm_1d/7d/30d，Δ=1%；d05/d2 为 Δ=0.5%/2%）。
  Δ=5% 无第 3 关列 → 用与第 3 关完全一致的 GBM 闭式现算。
- 防未来函数：日线 date <= T0 = 1787270400（2026-08-21 00:00 UTC，用 ≤ 该日）；
  5m 固定带同样 timestamp <= T0。

方案（最多 2 个）：
- 方案 A（主）：fees_usd 实际手续费 → y_full = median(fees/tvl)。
- 方案 B（备，仅 A 缺数据时）：volume_usd × 有效费率中位（本跑未触发，A 覆盖 560/560）。

降级隔离：
- method='daily' 的 26 池 → degraded_flag，不并入主流结论。
- fee 数据 tvl 缺失率>50% 的池 → 从主流剔除并计数。

产出：
- CSV：data/p3_level4_fee_560.csv（逐池净收益表）
- JSON：data/p3_level4_fee_560_summary.json（汇总 + 验收自查数据）

用法：
- 全量：python3 scripts/p3_g4_fee_modeling_560.py
- 冒烟：python3 scripts/p3_g4_fee_modeling_560.py 30
"""
import json, math, sqlite3, sys, time
import numpy as np
import pandas as pd

DB = '/root/.openclaw/workspace/crypto-dashboard/data/research.db'
DB_5M = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
SIG_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level2_sigma_560.csv'
IL_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3_il_560.csv'
OUT_POOLS = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level4_fee_560.csv'
OUT_JSON = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level4_fee_560_summary.json'

T0 = 1787270400              # 2026-08-21 00:00:00 UTC（防未来函数，date <= 该日）
DAY = 86400
WIN = 30 * DAY               # 固定带窗口（与第 5/7 关 pin_30d 一致）
MIN_BARS_30D = 500           # 5m 精确门槛（与第 5/7 关一致）
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
SQRT_PI = math.sqrt(math.pi)
GH_N = 128

DELTAS = [0.005, 0.01, 0.02, 0.05]   # ±0.5% / ±1% / ±2% / ±5%
DELTAS_MAP = {'d05': 0.005, 'd1': 0.01, 'd2': 0.02, 'd5': 0.05}
DELTA_MAIN = 0.01
T_DAYS = {'1d': 1.0, '7d': 7.0, '30d': 30.0}
T_YEARS = {'1d': 1.0/365.0, '7d': 7.0/365.0, '30d': 30.0/365.0}
FEE_TVL_CAP = 1.0           # fee/tvl > 100%/日 剔除（极值截尾）


# ---------------- ε(Δ) 资本效率（V3 精确） ----------------
def epsilon_v3(delta):
    pa, pb = 1.0 - delta, 1.0 + delta
    denom = 2.0 - 1.0 / math.sqrt(pb) - math.sqrt(pa)
    if denom <= 0:
        return np.nan
    return 2.0 / denom


# ---------------- E[IL] GBM 闭式（与第 3 关 p3_g3_il_560.py 完全一致，用于 Δ=5% 补充） ----------------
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


def gbm_e_il(sigma_ann, t_years, Delta, n=GH_N):
    s = sigma_ann * math.sqrt(t_years)
    m = -0.5 * sigma_ann ** 2 * t_years
    x, w = np.polynomial.hermite.hermgauss(n)
    z = math.sqrt(2.0) * x
    k = np.exp(m + s * z)
    loss = il_loss_vec(k, Delta)
    return float(w @ loss) / SQRT_PI


def compute_pin_fixed(chain, addr, method, c5m, rd):
    """固定带 p_in（与第 5/7 关 pin_30d 完全一致）。
    30 天窗口 [T0-30d, T0]，入场价=窗口首 bar close，带 [P0(1±Δ)] set-and-forget，
    带内 bar 占比。5m 精确（method!='daily' 且最近 30 天 5m bar>=500），否则日线降级。
    返回 dict：pin_method_used / pin_ok / pin_bar_count_30d / pin_30d_{d05,d1,d2,d5}。"""
    cnt = c5m.execute(
        'SELECT COUNT(*) FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? AND timestamp>=?',
        (chain, addr, T0, T0 - WIN)).fetchone()[0]
    use_5m = (method != 'daily') and (cnt >= MIN_BARS_30D)
    if use_5m:
        rows = c5m.execute(
            'SELECT timestamp, close FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? ORDER BY timestamp',
            (chain, addr, T0)).fetchall()
    else:
        rows = rd.execute(
            'SELECT date, close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<=? ORDER BY date',
            (chain, addr, T0)).fetchall()
        rows = [(d, c) for d, c in rows if c is not None and np.isfinite(c) and c > 0]
    res = {'pin_method_used': ('5m' if use_5m else ('daily' if rows else 'none')),
           'pin_ok': False, 'pin_bar_count_30d': np.nan}
    if not rows:
        return res
    ts = np.array([r[0] for r in rows], dtype=np.int64)
    cl = np.array([r[1] for r in rows], dtype=np.float64)
    valid = np.isfinite(cl) & (cl > 0)
    ts, cl = ts[valid], cl[valid]
    if len(cl) < 2:
        return res
    wm = ts >= (T0 - WIN)
    ts_w, cl_w = ts[wm], cl[wm]
    res['pin_bar_count_30d'] = int(len(ts_w))
    if len(ts_w) < 2:
        return res
    P0 = float(cl_w[0])
    res['pin_ok'] = True
    for k, d in DELTAS_MAP.items():
        lo, hi = P0 * (1 - d), P0 * (1 + d)
        inb = (cl_w >= lo) & (cl_w <= hi)
        res[f'pin_30d_{k}'] = float(inb.mean())
    return res


def med(x):
    x = [v for v in x if v is not None and np.isfinite(v)]
    if not x:
        return np.nan
    return float(np.median(x))


def load_daily(con, chain, addr):
    """拉单池日线（date<=T0），升序。返回 DataFrame。"""
    df = pd.read_sql_query(
        'SELECT date, volume_usd, fees_usd, tvl_usd, close FROM pool_daily '
        'WHERE chain=? AND canonical_address=? AND date<=? ORDER BY date ASC',
        con, params=(chain, addr, T0))
    return df


def compute_pool(df, r_il, sigma_used, pin_res):
    """单池全套计算。r_il: dict with E_il columns. pin_res: 固定带 p_in dict。返回 rec dict。"""
    rec = {}
    n_rows = len(df)
    rec['n_days'] = n_rows
    rec['n_days_tvl_null'] = int(df['tvl_usd'].isna().sum()) if n_rows else 0
    rec['n_days_fee_null'] = int(df['fees_usd'].isna().sum()) if n_rows else 0
    rec['tvl_null_rate'] = float(df['tvl_usd'].isna().mean()) if n_rows else np.nan
    rec['fee_null_rate'] = float(df['fees_usd'].isna().mean()) if n_rows else np.nan
    rec['pin_method_used'] = pin_res.get('pin_method_used', 'none')
    rec['pin_bar_count_30d'] = pin_res.get('pin_bar_count_30d', np.nan)

    # ---- y_full = median(fees/tvl)，fee>0 & tvl>0 & fee/tvl<=1 ----
    fees = df['fees_usd'].to_numpy(dtype=float)
    tvl = df['tvl_usd'].to_numpy(dtype=float)
    vol = df['volume_usd'].to_numpy(dtype=float)
    ok = (np.isfinite(fees) & np.isfinite(tvl) & (fees > 0) & (tvl > 0))
    fee_tvl = np.full_like(fees, np.nan)
    fee_tvl[ok] = fees[ok] / tvl[ok]
    y_sel = fee_tvl[(~np.isnan(fee_tvl)) & (fee_tvl <= FEE_TVL_CAP)]
    rec['n_fee_tvl_days'] = int(len(y_sel))
    rec['y_full_daily'] = float(np.median(y_sel)) if len(y_sel) else np.nan
    # 极值截尾后也报一个 p99 佐证
    rec['y_full_daily_p90'] = float(np.percentile(y_sel, 90)) if len(y_sel) else np.nan
    rec['fee_tvl_gt_cap_frac'] = float((fee_tvl[~np.isnan(fee_tvl)] > FEE_TVL_CAP).mean()) if (~np.isnan(fee_tvl)).any() else np.nan

    # ---- fees/volume 有效费率（交叉校验） ----
    fv_ok = (np.isfinite(fees) & np.isfinite(vol) & (fees > 0) & (vol > 0))
    f_over_v = np.full_like(fees, np.nan)
    f_over_v[fv_ok] = fees[fv_ok] / vol[fv_ok]
    fv_sel = f_over_v[~np.isnan(f_over_v)]
    rec['fees_over_vol_med'] = float(np.median(fv_sel)) if len(fv_sel) else np.nan
    rec['fees_gt_vol_frac'] = float((fv_sel > 1.0).mean()) if len(fv_sel) else np.nan

    # ---- 各 Δ 的 p_in（固定带 pin_30d） / ε / fee_ceil / fee_floor ----
    yf = rec['y_full_daily']
    for delta in DELTAS:
        tag = 'd1' if abs(delta - 0.01) < 1e-9 else ('d05' if abs(delta - 0.005) < 1e-9 else ('d2' if abs(delta - 0.02) < 1e-9 else 'd5'))
        pin = pin_res.get(f'pin_30d_{tag}', np.nan)
        eps = epsilon_v3(delta)
        rec[f'pin_30d_{tag}'] = pin
        rec[f'eps_{tag}'] = eps
        if np.isfinite(yf) and np.isfinite(pin):
            rec[f'fee_ceil_daily_{tag}'] = yf * eps * pin
            rec[f'fee_floor_daily_{tag}'] = yf * pin
        else:
            rec[f'fee_ceil_daily_{tag}'] = np.nan
            rec[f'fee_floor_daily_{tag}'] = np.nan

    # ---- 净收益（Δ=1% 主口径） ----
    fc = rec.get('fee_ceil_daily_d1', np.nan)
    ff = rec.get('fee_floor_daily_d1', np.nan)
    for t in ['1d', '7d', '30d']:
        eil = r_il.get(f'E_gbm_{t}')
        rec[f'E_il_{t}'] = eil
        # 主口径（照报告公式：日费率 − 该 horizon IL）
        rec[f'net_ceil_{t}'] = (fc - eil) if (np.isfinite(fc) and np.isfinite(eil)) else np.nan
        rec[f'net_floor_{t}'] = (ff - eil) if (np.isfinite(ff) and np.isfinite(eil)) else np.nan
        # 经济口径（fee 累计 ×t）
        td = T_DAYS[t]
        rec[f'net_acc_ceil_{t}'] = (td * fc - eil) if (np.isfinite(fc) and np.isfinite(eil)) else np.nan
        rec[f'net_acc_floor_{t}'] = (td * ff - eil) if (np.isfinite(ff) and np.isfinite(eil)) else np.nan

    # ---- 敏感性 Δ 的净收益（1d/7d/30d，用各自 E[IL]） ----
    for delta, ekey in [(0.005, 'd05'), (0.02, 'd2'), (0.05, 'd5')]:
        tag = ekey
        fc_d = rec.get(f'fee_ceil_daily_{tag}', np.nan)
        for t in ['1d', '7d', '30d']:
            # Δ=0.5%/2% 用第 3 关列；Δ=5% 现算
            if delta < 0.05:
                eil = r_il.get(f'E_gbm_{t}_{tag}')
            else:
                eil = gbm_e_il(sigma_used, T_YEARS[t], delta) if np.isfinite(sigma_used) else np.nan
            rec[f'net_ceil_{t}_{tag}'] = (fc_d - eil) if (np.isfinite(fc_d) and np.isfinite(eil)) else np.nan
    return rec


def main():
    t0 = time.time()
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None

    sig = pd.read_csv(SIG_CSV)
    il = pd.read_csv(IL_CSV)
    il = il[['chain', 'address', 'E_gbm_1d', 'E_gbm_7d', 'E_gbm_30d',
             'E_gbm_1d_d05', 'E_gbm_1d_d2', 'E_gbm_7d_d05', 'E_gbm_7d_d2',
             'E_gbm_30d_d05', 'E_gbm_30d_d2']]
    sig = sig.merge(il, on=['chain', 'address'], how='inner')
    if limit:
        sig = sig.head(limit)
    n_pools = len(sig)

    con = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
    c5m = sqlite3.connect(f'file:{DB_5M}?mode=ro', uri=True)

    print("=" * 100)
    print(f"P3 第4关 fee 建模 — 560 池（本次跑 {n_pools} 池，日线+5m固定带 p_in，date<=T0={T0}）")
    print("=" * 100)
    print("ε(Δ): " + ", ".join(f"±{d*100:.1f}%→{epsilon_v3(d):.1f}" for d in DELTAS))

    # ---------- 缩放自洽预检（验收4） ----------
    eps_half = epsilon_v3(0.005)
    eps_1 = epsilon_v3(0.01)
    print(f"\n[scaling] ε(0.5%)/ε(1%) = {eps_half/eps_1:.4f}（应≈2，Δ减半→ε翻倍，误差<1%）")
    print(f"[scaling] ε(2%)/ε(1%) = {epsilon_v3(0.02)/eps_1:.4f}（应≈0.5）")

    pool_rows = []
    for _, r in sig.iterrows():
        chain, addr = r['chain'], r['address']
        sigma_used = float(r['sigma_final']) if pd.notna(r['sigma_final']) else np.nan
        rec = dict(chain=chain, address=addr, protocol=r.get('protocol'),
                   method=r.get('method'), sigma_used=sigma_used,
                   degraded_flag=(r['degraded_flag'] if pd.notna(r.get('degraded_flag')) else ''))
        r_il = {k: (float(r[k]) if pd.notna(r.get(k)) else np.nan)
                for k in ['E_gbm_1d', 'E_gbm_7d', 'E_gbm_30d',
                          'E_gbm_1d_d05', 'E_gbm_1d_d2', 'E_gbm_7d_d05', 'E_gbm_7d_d2',
                          'E_gbm_30d_d05', 'E_gbm_30d_d2']}
        try:
            df = load_daily(con, chain, addr)
        except Exception as e:
            rec['note'] = f'LOAD_ERR:{e}'
            pool_rows.append(rec)
            continue
        if len(df) == 0:
            rec['note'] = 'NO_DATA'
            pool_rows.append(rec)
            continue
        pin_res = compute_pin_fixed(chain, addr, rec.get('method'), c5m, con)
        rec.update(compute_pool(df, r_il, sigma_used, pin_res))
        pool_rows.append(rec)
        if len(pool_rows) % 100 == 0:
            print(f"  ... {len(pool_rows)}/{n_pools} 池完成  ({time.time()-t0:.0f}s)", flush=True)

    pools = pd.DataFrame(pool_rows)

    # ---------- 降级隔离标记 ----------
    pools['is_daily_degraded'] = (pools['method'] == 'daily').astype(int)
    pools['tvl_missing_gt50'] = (pools['tvl_null_rate'] > 0.5).astype(int)
    pools['fee_tvl_pos'] = (pools['n_fee_tvl_days'] > 0).astype(int)
    # 主流 = 非日线降级 & tvl缺失率<=50% & 有 fee+tvl 双正值日
    pools['is_main'] = ((pools['is_daily_degraded'] == 0) &
                        (pools['tvl_missing_gt50'] == 0) &
                        (pools['fee_tvl_pos'] == 1)).astype(int)

    cols = ['chain', 'address', 'protocol', 'method', 'sigma_used', 'degraded_flag',
            'n_days', 'n_days_tvl_null', 'n_days_fee_null', 'tvl_null_rate', 'fee_null_rate',
            'pin_method_used', 'pin_bar_count_30d',
            'n_fee_tvl_days', 'y_full_daily', 'y_full_daily_p90', 'fee_tvl_gt_cap_frac',
            'fees_over_vol_med', 'fees_gt_vol_frac',
            'eps_d1', 'pin_30d_d1', 'fee_ceil_daily_d1', 'fee_floor_daily_d1',
            'eps_d05', 'pin_30d_d05', 'fee_ceil_daily_d05',
            'eps_d2', 'pin_30d_d2', 'fee_ceil_daily_d2',
            'eps_d5', 'pin_30d_d5', 'fee_ceil_daily_d5',
            'E_il_1d', 'E_il_7d', 'E_il_30d',
            'net_ceil_1d', 'net_ceil_7d', 'net_ceil_30d',
            'net_floor_1d', 'net_floor_7d', 'net_floor_30d',
            'net_acc_ceil_1d', 'net_acc_ceil_7d', 'net_acc_ceil_30d',
            'net_acc_floor_1d', 'net_acc_floor_7d', 'net_acc_floor_30d',
            'is_daily_degraded', 'tvl_missing_gt50', 'fee_tvl_pos', 'is_main']
    # 保证列存在（冒烟/异常时）
    for c in cols:
        if c not in pools.columns:
            pools[c] = np.nan
    pools = pools[cols]
    pools.to_csv(OUT_POOLS, index=False)
    print(f"\n[pools] 逐池净收益表 {len(pools)} 行 -> {OUT_POOLS}")

    # ---------- 汇总 ----------
    main = pools[pools['is_main'] == 1]
    n_main = int(len(main))
    n_daily_deg = int(pools['is_daily_degraded'].sum())
    n_tvl_miss = int(pools['tvl_missing_gt50'].sum())
    n_fee_tvl_pos = int(pools['fee_tvl_pos'].sum())
    n_pin_5m = int((pools['pin_method_used'] == '5m').sum())
    n_pin_daily = int((pools['pin_method_used'] == 'daily').sum())
    n_pin_none = int((pools['pin_method_used'] == 'none').sum())

    def stat(df, col):
        s = df[col].dropna()
        return dict(median=float(s.median()) if len(s) else np.nan,
                    mean=float(s.mean()) if len(s) else np.nan,
                    pos_frac=float((s > 0).mean()) if len(s) else np.nan,
                    n=int(len(s)))

    # 净收益中位/均值/转正占比（主口径 vs 经济口径）
    net_summary = {}
    for prefix in ['net_ceil', 'net_floor', 'net_acc_ceil', 'net_acc_floor']:
        net_summary[prefix] = {t: stat(main, f'{prefix}_{t}') for t in ['1d', '7d', '30d']}

    # 按 Δ 的 fee_ceil 中位 + 转正（经济口径 30d）
    delta_summary = {}
    for d, tag in [(0.005, 'd05'), (0.01, 'd1'), (0.02, 'd2'), (0.05, 'd5')]:
        delta_summary[tag] = dict(
            eps=float(main[f'eps_{tag}'].median()),
            pin=float(main[f'pin_30d_{tag}'].median()),
            fee_ceil_daily_med=float(main[f'fee_ceil_daily_{tag}'].median()),
            net_acc_ceil_30d_pos_frac=float((main[f'net_acc_ceil_30d_{tag}'] > 0).mean()) if f'net_acc_ceil_30d_{tag}' in main else np.nan,
        )

    # 按 protocol
    proto_summary = {}
    for p, g in main.groupby('protocol'):
        proto_summary[str(p)] = dict(
            n=int(len(g)), y_full_med=float(g['y_full_daily'].median()),
            net_acc_ceil_1d_med=float(g['net_acc_ceil_1d'].median()),
            net_acc_ceil_30d_med=float(g['net_acc_ceil_30d'].median()),
            net_acc_ceil_30d_pos=float((g['net_acc_ceil_30d'] > 0).mean()))

    # 按 σ 分档（年化 σ）
    def s_bucket(s):
        if s < 0.5:
            return '<50%'
        if s < 1.0:
            return '50-100%'
        if s < 2.0:
            return '100-200%'
        return '>=200%'
    main2 = main.copy()
    main2['s_bucket'] = main2['sigma_used'].apply(s_bucket)
    sigma_summary = {}
    for b, g in main2.groupby('s_bucket'):
        sigma_summary[b] = dict(
            n=int(len(g)), y_full_med=float(g['y_full_daily'].median()),
            net_acc_ceil_1d_med=float(g['net_acc_ceil_1d'].median()),
            net_acc_ceil_30d_med=float(g['net_acc_ceil_30d'].median()),
            net_acc_ceil_30d_pos=float((g['net_acc_ceil_30d'] > 0).mean()))

    # 交叉校验
    fov = main['fees_over_vol_med'].dropna()
    fgt = main['fees_gt_vol_frac'].dropna()

    # 缩放自洽（验收4）
    fee_ceil_ge_floor_all = bool((main['fee_ceil_daily_d1'].dropna() >= main['fee_floor_daily_d1'].dropna()).all())
    fee_ceil_ge_floor_frac = float((main['fee_ceil_daily_d1'] >= main['fee_floor_daily_d1']).dropna().mean())
    corr_fee_yfull = float(main[['fee_ceil_daily_d1', 'y_full_daily']].corr().iloc[0, 1])

    summary = dict(
        T0=T0, n_pools=int(len(pools)),
        n_main=n_main, n_daily_degraded=n_daily_deg, n_tvl_missing_gt50=n_tvl_miss,
        n_fee_tvl_pos=n_fee_tvl_pos,
        p_in_caliber='fixed_band_30d_5m（与第5/7关 pin_30d 一致；2026-09-02 返工清单第7项）',
        n_pin_5m=n_pin_5m, n_pin_daily=n_pin_daily, n_pin_none=n_pin_none,
        y_full_daily_median=float(main['y_full_daily'].median()),
        y_full_daily_mean=float(main['y_full_daily'].mean()),
        y_full_daily_p90=float(main['y_full_daily'].quantile(0.9)),
        fees_over_vol_median=float(fov.median()) if len(fov) else np.nan,
        fees_over_vol_mean=float(fov.mean()) if len(fov) else np.nan,
        fees_gt_vol_frac_median=float(fgt.median()) if len(fgt) else np.nan,
        eps_d1=epsilon_v3(0.01),
        eps_half_over_1=float(eps_half / eps_1),
        eps_d2_over_1=float(epsilon_v3(0.02) / eps_1),
        fee_ceil_ge_floor_all=fee_ceil_ge_floor_all,
        fee_ceil_ge_floor_frac=fee_ceil_ge_floor_frac,
        corr_fee_ceil_yfull=corr_fee_yfull,
        net_summary=net_summary,
        delta_summary=delta_summary,
        protocol_summary=proto_summary,
        sigma_summary=sigma_summary,
    )
    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    # ---------- 控制台 ----------
    print("\n" + "=" * 100)
    print("汇总（主流池）")
    print("=" * 100)
    print(f"  池数 {len(pools)}；主流 {n_main}；日线降级 {n_daily_deg}；tvl缺失>50% {n_tvl_miss}；fee+tvl双正值 {n_fee_tvl_pos}")
    print(f"  p_in 口径=固定带30d：5m精确 {n_pin_5m} / 日线降级 {n_pin_daily} / 无数据 {n_pin_none}")
    print(f"  y_full 日费率 中位={summary['y_full_daily_median']*100:.4f}%/d  均值={summary['y_full_daily_mean']*100:.4f}%/d  p90={summary['y_full_daily_p90']*100:.4f}%/d")
    print(f"  有效费率 fees/vol 中位={summary['fees_over_vol_median']*100:.3f}%  均值={summary['fees_over_vol_mean']*100:.3f}%  fees>vol日占比中位={summary['fees_gt_vol_frac_median']*100:.3f}%")
    print(f"  ε(1%)={summary['eps_d1']:.1f}  ε(0.5%)/ε(1%)={summary['eps_half_over_1']:.4f}  ε(2%)/ε(1%)={summary['eps_d2_over_1']:.4f}")
    print(f"  fee_ceil>=fee_floor 恒成立={fee_ceil_ge_floor_all}（占比{fee_ceil_ge_floor_frac:.4f}）  corr(fee_ceil,y_full)={corr_fee_yfull:.4f}")
    print("\n  净收益中位（主口径=日费率−horizon IL / 经济口径=累计fee−IL）：")
    for prefix in ['net_ceil', 'net_floor', 'net_acc_ceil', 'net_acc_floor']:
        row = net_summary[prefix]
        print(f"    {prefix:>14}: " + "  ".join(f"{t}={row[t]['median']*100:+.3f}% (转正{row[t]['pos_frac']*100:.1f}%)" for t in ['1d','7d','30d']))
    print("\n  按 Δ 的 p_in(固定带) 中位 + fee_ceil 中位：")
    for d, tag in [(0.005, 'd05'), (0.01, 'd1'), (0.02, 'd2'), (0.05, 'd5')]:
        v = delta_summary[tag]
        print(f"    ±{d*100:.1f}% ({tag}): p_in中位={v['pin']*100:.2f}%  fee_ceil中位={v['fee_ceil_daily_med']*100:.4f}%/d")
    print("\n  按 protocol（经济口径 net_acc_ceil）：")
    for p, v in proto_summary.items():
        print(f"    {p:<16} n={v['n']:>3}  y_full={v['y_full_med']*100:.4f}%/d  1d净={v['net_acc_ceil_1d_med']*100:+.3f}%  30d净={v['net_acc_ceil_30d_med']*100:+.3f}%  30d转正{v['net_acc_ceil_30d_pos']*100:.1f}%")
    print("\n  按 σ 分档（经济口径 net_acc_ceil）：")
    for b, v in sigma_summary.items():
        print(f"    σ{b:<10} n={v['n']:>3}  y_full={v['y_full_med']*100:.4f}%/d  1d净={v['net_acc_ceil_1d_med']*100:+.3f}%  30d净={v['net_acc_ceil_30d_med']*100:+.3f}%  30d转正{v['net_acc_ceil_30d_pos']*100:.1f}%")

    print(f"\nsaved -> {OUT_POOLS}\n         {OUT_JSON}")
    print(f"耗时 {time.time()-t0:.1f}s")


if __name__ == '__main__':
    main()
