#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 3 关「IL 无常损失建模」— 560 池全量重跑（2026-08-30）
================================================================
口径（沿用 33 号文档「三、第 3 关」+ 历史 p3_level3_il_modeling.py，只换样本）：
- σ 输入：p3_level2_sigma_560.csv 的 sigma_final（第 2 关年化 σ，560 行全有值）。
  已年化，直接当 m=-σ²t/2、s=σ√t 用（t 用年），不再乘年化因子。
- IL 定义：CLMM 头寸 V(P)=x·P+y，IL=V/H−1，loss=−IL≥0；区间 [1−Δ,1+Δ]（P0=1 归一）。
- GBM 闭式 E[loss](Δ,σ,t) = ∫(1−V/H)(e^r) φ(r;m,s²) dr，128 点 Gauss-Hermite 求积。
- 主 Δ=1%，敏感性 Δ∈{0.5%, 2%}；t∈{1h,1d,7d,30d}。
- 经验尾部：5m→1h 单期 IL 的 p99/max（非重叠窗口，跳针兜底）；1d 经验中心用于 ~0.84 比校验。
- 防未来函数：所有 5m 序列截到 T0=2026-08-21 00:00 UTC。

方案（最多 2 个）：
- 方案 A（主）：method=30m_despike 池（534）→ GBM 闭式 + 5m 经验尾部。
- 方案 B（备）：method=daily 池（26，含 2 跨链 + 24 不足）→ 只 GBM 闭式，不报经验尾部，打标注。

产出：
- CSV：data/p3_level3_il_560.csv（逐池 E[IL] 表）
- CSV：data/p3_level3_il_grid_560.csv（Δ×t×σ 理论网格）
- JSON：data/p3_level3_il_560_summary.json（汇总 + 验收自查数据）

用法：
- 全量：python3 scripts/p3_g3_il_560.py
- 冒烟：python3 scripts/p3_g3_il_560.py 30   （只跑前 30 池）
"""
import json, math, sqlite3, sys, time
import numpy as np
import pandas as pd

DB5 = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
SIG_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level2_sigma_560.csv'
CAND_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/layer2_candidates.csv'
OUT_POOLS = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3_il_560.csv'
OUT_GRID = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3_il_grid_560.csv'
OUT_JSON = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3_il_560_summary.json'

T0 = 1787270400              # 2026-08-21 00:00:00 UTC（防未来函数截断）
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
SQRT_PI = math.sqrt(math.pi)

DELTAS_MAIN = 0.01           # 主 Δ（预注册冻结值）
DELTAS_SENS = [0.005, 0.02]  # 敏感性 Δ
T_DAYS = {'1h': 1.0/24.0, '1d': 1.0, '7d': 7.0, '30d': 30.0}
T_YEARS = {'1h': 1.0/(24.0*365.0), '1d': 1.0/365.0, '7d': 7.0/365.0, '30d': 30.0/365.0}
BARS_1H = 12                 # 5m bar / 1h
BARS_1D = 288                # 5m bar / 1d
GH_N = 128                   # Gauss-Hermite 点数
MC_N = 400_000               # GBM 单步 MC 验证样本（40 万次）
MC_SEED = 20260830

# ---------------- 第 1 步：V(P) 头寸价值闭式 + loss ----------------
def il_loss_vec(k, Delta):
    """loss = 1 - V/H ≥ 0（正=跑输 HODL）。k=P/P0，对称区间 [1-Δ,1+Δ]，P0=1。"""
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

def il_small(sigma_ann, t_years, Delta):
    """小时间闭式：E[loss] ≈ σ²t/(4Δ)（仅 σ√t≪Δ 成立，作方向校验）。"""
    return (sigma_ann ** 2) * t_years / (4.0 * Delta)

def gbm_e_il(sigma_ann, t_years, Delta, n=GH_N):
    """E[loss] = ∫(1-V/H)(e^r) φ(r;m,s²) dr，Gauss-Hermite 精确求积。m=-σ²t/2, s=σ√t。"""
    s = sigma_ann * math.sqrt(t_years)
    m = -0.5 * sigma_ann ** 2 * t_years
    x, w = np.polynomial.hermite.hermgauss(n)
    z = math.sqrt(2.0) * x
    k = np.exp(m + s * z)
    loss = il_loss_vec(k, Delta)
    return float(w @ loss) / SQRT_PI

def gbm_exit_probs(sigma_ann, t_years, Delta):
    """出界概率（单边）。返回 dict。"""
    s = sigma_ann * math.sqrt(t_years)
    m = -0.5 * sigma_ann ** 2 * t_years
    pa, pb = 1.0 - Delta, 1.0 + Delta
    p_below = 0.5 * math.erfc(-(math.log(pa) - m) / (s * math.sqrt(2.0)))
    p_above = 1.0 - 0.5 * math.erfc(-(math.log(pb) - m) / (s * math.sqrt(2.0)))
    return dict(p_exit=p_below + p_above, p_below=p_below, p_above=p_above)

# ---------------- 数值验证：quadrature vs MC ----------------
def verify_quadrature():
    """Gauss-Hermite 128 点 vs 40 万次 MC。diff_pp=(q-mc)*100，应 <0.01pp。"""
    rng = np.random.default_rng(MC_SEED)
    # (σ, Δ, t_years)：覆盖主 σ、小 σ、大 σ，t 覆盖 1h/1d/7d
    combos = [
        (0.5,    0.01, 1.0/(24*365.0)),   # 1h
        (0.5,    0.01, 1.0/365.0),        # 1d
        (1.244,  0.01, 1.0/(24*365.0)),   # 1h
        (1.244,  0.01, 1.0/365.0),        # 1d
        (1.244,  0.01, 7.0/365.0),        # 7d
        (3.0,    0.005, 1.0/365.0),       # 1d
        (3.0,    0.01, 1.0/365.0),        # 1d
        (13.258, 0.01, 1.0/365.0),        # 1d（极端 σ，MC SE 较大）
    ]
    rows = []
    for sig, dl, ty in combos:
        q = gbm_e_il(sig, ty, dl)
        s = sig * math.sqrt(ty)
        m = -0.5 * sig ** 2 * ty
        Z = rng.standard_normal(MC_N)
        loss = il_loss_vec(np.exp(m + s * Z), dl)
        mc = float(loss.mean())
        se = float(loss.std() / math.sqrt(MC_N))
        diff_pp = (q - mc) * 100.0
        rows.append((sig, dl, ty, q, mc, se, diff_pp))
    return rows

# ---------------- 经验尾部（5m→1h / 1d 非重叠窗口） ----------------
def empirical_horizon_il(close, h_bars, Delta):
    """非重叠窗口：每 h_bars 铸 ±Δ，价走 h_bars，算 loss 均值/p99/max。"""
    n = len(close)
    if n < h_bars + 1:
        return np.nan, np.nan, np.nan, 0
    m = (n - 1) // h_bars          # 完整窗口数（保证 idx+h_bars <= n-1）
    idx = np.arange(m) * h_bars
    P0 = close[idx]
    Pt = close[idx + h_bars]
    k = Pt / P0
    loss = il_loss_vec(k, Delta)
    return float(loss.mean()), float(np.percentile(loss, 99)), float(loss.max()), m

def load_5m_close(con, address):
    """按 address 拉 5m close（截到 T0），升序。返回 numpy close（pandas 读，C 优化）。"""
    df = pd.read_sql_query(
        'SELECT close FROM pool_5m WHERE address=? AND timestamp<=? ORDER BY timestamp ASC',
        con, params=(address, T0))
    if len(df) == 0:
        return np.array([], dtype=float)
    c = df['close'].to_numpy(dtype=float)
    valid = np.isfinite(c) & (c > LO_SENTINEL) & (c < HI_SENTINEL)
    return c[valid]

# ---------------- 主流程 ----------------
def main():
    t0 = time.time()
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None

    sig = pd.read_csv(SIG_CSV)
    if limit:
        sig = sig.head(limit)
    n_pools = len(sig)

    con = sqlite3.connect(DB5)

    print("=" * 100)
    print(f"P3 第3关 IL 建模 — 560 池（本次跑 {n_pools} 池）")
    print("=" * 100)

    # ---------- 数值验证 ----------
    print("\n[verify] Gauss-Hermite 128 点 vs 40 万次 MC（diff_pp=(Q-MC)*100，应 <0.01pp）")
    vr = verify_quadrature()
    for sig_, dl_, ty_, q, mc, se, dpp in vr:
        flag = "OK" if abs(dpp) < 0.01 else ("MC噪声内" if abs(dpp) < 3*se*100 else "FAIL")
        print(f"  σ={sig_:7.4f} Δ={dl_:.3f} t={ty_*365:5.1f}d  Q={q*100:.5f}%  MC={mc*100:.5f}%  "
              f"se={se*100:.4f}pp  diff={dpp:+.4f}pp  [{flag}]")

    # ---------- 理论网格 Δ×t×σ ----------
    sig_all = pd.read_csv(SIG_CSV)['sigma_final'].astype(float)
    q25, q50, q75 = np.percentile(sig_all, [25, 50, 75])
    sigma_grid = [0.05, 0.1, 0.25, 0.5, 0.692, 0.75, 1.0, 1.244, 1.5, 2.0, 2.252,
                  3.0, 4.0, 6.0, 8.0, 10.0, 13.258]
    grid_rows = []
    for sg in sigma_grid:
        for dl in [0.005, 0.01, 0.02]:
            for tname in ['1h', '1d', '7d', '30d']:
                ty = T_YEARS[tname]
                e = gbm_e_il(sg, ty, dl)
                e_small = il_small(sg, ty, dl)
                ep = gbm_exit_probs(sg, ty, dl)
                grid_rows.append(dict(
                    sigma_ann=round(sg, 6), Delta=dl, t_days=round(T_DAYS[tname], 6),
                    t_label=tname, E_loss=e, E_loss_small=e_small,
                    p_exit=ep['p_exit'], p_below=ep['p_below'], p_above=ep['p_above']))
    pd.DataFrame(grid_rows).to_csv(OUT_GRID, index=False)
    print(f"\n[grid] Δ×t×σ 理论网格 {len(grid_rows)} 行 -> {OUT_GRID}")

    # ---------- 逐池 E[IL] ----------
    pool_rows = []
    for _, r in sig.iterrows():
        chain = r['chain']
        addr = r['address']
        method = r['method']
        sigma_used = float(r['sigma_final'])
        deg = (r['degraded_flag'] if isinstance(r['degraded_flag'], str) else '')

        rec = dict(chain=chain, address=addr, method=method, sigma_used=sigma_used,
                   bar_count_5m=np.nan, spike_freq=np.nan, spike_var_share=np.nan,
                   degraded_flag=deg)

        # 主 Δ=1% 闭式
        for tname in ['1h', '1d', '7d', '30d']:
            rec[f'E_gbm_{tname}'] = gbm_e_il(sigma_used, T_YEARS[tname], DELTAS_MAIN)
        rec['exit_prob_1h'] = gbm_exit_probs(sigma_used, T_YEARS['1h'], DELTAS_MAIN)['p_exit']
        rec['exit_prob_1d'] = gbm_exit_probs(sigma_used, T_YEARS['1d'], DELTAS_MAIN)['p_exit']

        # 敏感性 Δ
        for dl in DELTAS_SENS:
            tag = 'd05' if abs(dl - 0.005) < 1e-9 else 'd2'
            for tname in ['1d', '7d', '30d']:
                rec[f'E_gbm_{tname}_{tag}'] = gbm_e_il(sigma_used, T_YEARS[tname], dl)

        # 经验尾部：仅 method=30m_despike 池
        if method == '30m_despike':
            rec['bar_count_5m'] = int(r['bar_count_5m']) if pd.notna(r.get('bar_count_5m')) else np.nan
            rec['spike_freq'] = float(r['spike_freq']) if pd.notna(r.get('spike_freq')) else np.nan
            rec['spike_var_share'] = float(r['spike_var_share']) if pd.notna(r.get('spike_var_share')) else np.nan
            c = load_5m_close(con, addr)
            rec['emp_mean_1h'], rec['emp_p99_1h'], rec['emp_max_1h'], rec['nwin_1h'] = \
                empirical_horizon_il(c, BARS_1H, DELTAS_MAIN)
            rec['emp_mean_1d'], rec['emp_p99_1d'], rec['emp_max_1d'], rec['nwin_1d'] = \
                empirical_horizon_il(c, BARS_1D, DELTAS_MAIN)
        else:
            rec.update(emp_mean_1h=np.nan, emp_p99_1h=np.nan, emp_max_1h=np.nan, nwin_1h=0,
                       emp_mean_1d=np.nan, emp_p99_1d=np.nan, emp_max_1d=np.nan, nwin_1d=0)

        pool_rows.append(rec)
        if len(pool_rows) % 50 == 0:
            print(f"  ... {len(pool_rows)}/{n_pools} 池完成  ({time.time()-t0:.0f}s)", flush=True)

    pools = pd.DataFrame(pool_rows)

    cols = ['chain', 'address', 'method', 'sigma_used',
            'E_gbm_1h', 'E_gbm_1d', 'E_gbm_7d', 'E_gbm_30d',
            'exit_prob_1h', 'exit_prob_1d',
            'E_gbm_1d_d05', 'E_gbm_1d_d2', 'E_gbm_7d_d05', 'E_gbm_7d_d2',
            'E_gbm_30d_d05', 'E_gbm_30d_d2',
            'emp_mean_1h', 'emp_p99_1h', 'emp_max_1h', 'nwin_1h',
            'emp_mean_1d', 'emp_p99_1d', 'emp_max_1d', 'nwin_1d',
            'bar_count_5m', 'spike_freq', 'spike_var_share', 'degraded_flag']
    pools = pools[cols]
    pools.to_csv(OUT_POOLS, index=False)
    print(f"[pools] 逐池 E[IL] 表 {len(pools)} 行 -> {OUT_POOLS}")

    # ---------- 汇总 ----------
    gbm = pools[['E_gbm_1h', 'E_gbm_1d', 'E_gbm_7d', 'E_gbm_30d']]
    emp1h = pools['emp_mean_1h'].dropna()
    emp1d = pools['emp_mean_1d'].dropna()
    both = pools.dropna(subset=['E_gbm_1d', 'emp_mean_1d'])
    ratio_1d_medians = float(both['E_gbm_1d'].median() / both['emp_mean_1d'].median()) if len(both) else np.nan
    ratio_1d_poolwise = float((both['E_gbm_1d'] / both['emp_mean_1d']).median()) if len(both) else np.nan

    n_daily = int((pools['method'] == 'daily').sum())
    n_emp = int(pools['emp_mean_1h'].notna().sum())
    hi = pools[pools['sigma_used'] >= q75]['exit_prob_1d']
    dg = pools[pools['method'] == 'daily']['sigma_used']

    # 缩放自洽（验收4）：小时间 regime（σ√t≪Δ）下 σ 翻倍→×4、Δ 收窄→×2
    sc_sigma = gbm_e_il(0.2, T_YEARS['1h'], DELTAS_MAIN) / gbm_e_il(0.1, T_YEARS['1h'], DELTAS_MAIN)
    sc_delta = gbm_e_il(0.1, T_YEARS['1h'], 0.005) / gbm_e_il(0.1, T_YEARS['1h'], 0.01)

    summary = dict(
        n_pools=int(len(pools)), n_method_30m=int(n_pools - n_daily), n_method_daily=n_daily,
        n_empirical_1h=n_emp,
        sigma_median=float(pools['sigma_used'].median()),
        sigma_mean=float(pools['sigma_used'].mean()),
        sigma_p25=float(q25), sigma_p75=float(q75),
        E_gbm_1h_median=float(gbm['E_gbm_1h'].median()),
        E_gbm_1d_median=float(gbm['E_gbm_1d'].median()),
        E_gbm_7d_median=float(gbm['E_gbm_7d'].median()),
        E_gbm_30d_median=float(gbm['E_gbm_30d'].median()),
        E_gbm_1d_mean=float(gbm['E_gbm_1d'].mean()),
        E_gbm_7d_mean=float(gbm['E_gbm_7d'].mean()),
        exit_prob_1d_median=float(pools['exit_prob_1d'].median()),
        exit_prob_1d_high_sigma_median=float(hi.median()) if len(hi) else np.nan,
        exit_prob_1d_max=float(pools['exit_prob_1d'].max()),
        emp_mean_1h_median=float(emp1h.median()) if len(emp1h) else np.nan,
        emp_p99_1h_median=float(pools['emp_p99_1h'].median()),
        emp_max_1h_median=float(pools['emp_max_1h'].median()),
        emp_max_1h_max=float(pools['emp_max_1h'].max()),
        emp_mean_1d_median=float(emp1d.median()) if len(emp1d) else np.nan,
        emp_p99_1d_median=float(pools['emp_p99_1d'].median()),
        ratio_gbm_over_emp_1d=ratio_1d_medians,
        ratio_gbm_over_emp_1d_poolwise=ratio_1d_poolwise,
        scale_sigma_check_1h=float(sc_sigma),     # 应≈4
        scale_delta_check_1h=float(sc_delta),     # 应≈2
        # 小时间式方向（验收2）：用 σ=0.5（1h 时 σ√t=0.53%<Δ，近似应接近；1d 时 σ√t=2.6%>Δ，近似应高估）
        small_1h_exact=float(gbm_e_il(0.5, T_YEARS['1h'], DELTAS_MAIN)),
        small_1h_approx=float(il_small(0.5, T_YEARS['1h'], DELTAS_MAIN)),
        small_1d_exact=float(gbm_e_il(0.5, T_YEARS['1d'], DELTAS_MAIN)),
        small_1d_approx=float(il_small(0.5, T_YEARS['1d'], DELTAS_MAIN)),
        sigma_daily_median=float(dg.median()) if len(dg) else np.nan,
    )
    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    print("\n" + "=" * 100)
    print("汇总")
    print("=" * 100)
    print(f"  池数 {len(pools)}（30m 主口径 {n_pools-n_daily} / 日线降级 {n_daily}），有经验尾部 {n_emp} 池")
    print(f"  σ_final 中位={summary['sigma_median']:.1%} 均值={summary['sigma_mean']:.1%} (p25={q25:.1%} p75={q75:.1%})")
    print(f"  GBM E[loss]（Δ=1%） 1h={summary['E_gbm_1h_median']*100:.3f}%  1d={summary['E_gbm_1d_median']*100:.3f}%  7d={summary['E_gbm_7d_median']*100:.3f}%  30d={summary['E_gbm_30d_median']*100:.3f}%")
    print(f"  1d 出界概率 中位={summary['exit_prob_1d_median']*100:.1f}%  高σ池(p≥p75)中位={summary['exit_prob_1d_high_sigma_median']*100:.1f}%  max={summary['exit_prob_1d_max']*100:.1f}%")
    print(f"  经验 1h 中心中位={summary['emp_mean_1h_median']*100:.4f}%  p99中位={summary['emp_p99_1h_median']*100:.3f}%  max中位={summary['emp_max_1h_median']*100:.3f}%  max最大={summary['emp_max_1h_max']*100:.3f}%")
    print(f"  经验 1d 中心中位={summary['emp_mean_1d_median']*100:.3f}%")
    print(f"  GBM中心/经验中心(1d) 中位比={ratio_1d_medians:.3f}（poolwise 中位={ratio_1d_poolwise:.3f}）  (<1=GBM 低估真实中心，因真实含跳针)")
    print(f"  缩放自洽 σ翻倍→中心×{sc_sigma:.3f}（应≈4）  Δ收窄→中心×{sc_delta:.3f}（应≈2）")
    print(f"  小时间式(σ=0.5) 1h 精确={summary['small_1h_exact']*100:.5f}% vs 近似={summary['small_1h_approx']*100:.5f}%；"
          f"1d 精确={summary['small_1d_exact']*100:.4f}% vs 近似={summary['small_1d_approx']*100:.4f}%")
    print(f"\nsaved -> {OUT_POOLS}\n         {OUT_GRID}\n         {OUT_JSON}")
    print(f"耗时 {time.time()-t0:.1f}s")

if __name__ == '__main__':
    main()
