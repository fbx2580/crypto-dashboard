#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 2 关「σ 建模」— 560 池全量重跑（2026-08-30）
====================================================
口径（沿用 33 号文档「二、第 2 关」+ 历史 p3_level2_sigma_modeling.py，只换样本）：
- 样本：layer2_candidates.csv（chain+address，560 行 / 559 唯一地址）
- 5m 源：pool_5m_birdeye.db.pool_5m（timestamp/close），截到 T0=2026-08-21 00:00 UTC
- 日线源：research.db.pool_daily（date/close），截到 T0
- 防未来函数：所有序列 timestamp/date <= T0
- 哨兵过滤：close ∈ (1e-30, 1e25) 之外剔除 + 非有限剔除
- 主口径 σ_扩散：5m→30m 重采样(取 last) → r_30m → 滚动 1 日稳健 σ(1.4826×MAD, 阈值 |r|>6σ) 剔跳针 → std×√17520
- 交叉验证：5m bipower variation σ = √(BPV/n)×√105120（跳稳健上界）
- 长周期校准：日线全历史 close-to-close σ×√365 作锚；calib_scale = σ_daily_long / σ_30m_despike
- 跳针单独统计：spike_freq、spike_var_share（喂第 3 关尾部）
- GARCH(1,1) 方差目标网格 QMLE：持续度 α+β（可选维度，验证「常数 σ 不成立」）

方案（最多 2 个）：
- 方案 A（主）：5m 有效 bar >= 2000 的池，主口径 σ_30m_despike。
- 方案 B（备）：5m 有效 bar < 2000 的池，σ 直接用日线 close-to-close×√365，打「日线降级」。
- 跨链 V4 池 0xdb4c…（bsc+eth 共用地址，5m 无法按链拆分）→ 5m 类分析剔除，日线照常。

产出：
- CSV：data/p3_level2_sigma_560.csv（逐池 σ 表）
- JSON：data/p3_level2_sigma_560_summary.json（汇总 + 5 条验收自查数据）

用法：
- 全量：python3 scripts/p3_g2_sigma_560.py
- 冒烟：python3 scripts/p3_g2_sigma_560.py 30   （只跑前 30 池）
"""
import csv, json, math, sqlite3, sys
import numpy as np
import pandas as pd

DB5 = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
DBD = '/root/.openclaw/workspace/crypto-dashboard/data/research.db'
CSV_IN = '/root/.openclaw/workspace/crypto-dashboard/data/layer2_candidates.csv'
CSV_OUT = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level2_sigma_560.csv'
JSON_OUT = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level2_sigma_560_summary.json'

T0 = 1787270400          # 2026-08-21 00:00:00 UTC
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
CROSS_CHAIN_ADDR = '0xdb4c4d91f12ce76f5c9ac0eae193cf3b4d6684cd5f09bf35d03dd9ae6d8a43b1'

SQRT_17520 = math.sqrt(365 * 24 * 2)      # 30m bars/年 = √17520
SQRT_105120 = math.sqrt(365 * 24 * 12)    # 5m bars/年  = √105120
SQRT_365 = math.sqrt(365)                 # 日线 bars/年 = √365

BAR_MIN_5M = 2000        # 方案 B 门槛（5m 有效 bar < 2000 → 日线降级）
K = 6.0                  # 跳针阈值（|r| > K×滚动稳健σ）
W5 = 288                 # 5m 滚动窗口（1 日 = 288 bar）
W30 = 48                 # 30m 滚动窗口（1 日 = 48 bar）
DAILY_MIN_DAYS = 100     # 日线长周期校准置信门槛
MIN_30M_RET = 50         # 30m 收益条数下限（低于则降置信）


def sentinel_filter(ts, close):
    ts = np.asarray(ts)
    c = np.asarray(close, dtype=float)
    valid = np.isfinite(c) & (c > LO_SENTINEL) & (c < HI_SENTINEL)
    return ts[valid], c[valid], int((~valid).sum())


def rolling_robust_sigma(r, window, min_periods):
    """滚动 1 日稳健 σ：1.4826 × MAD（滚动中位数实现，与历史口径等价、快 50 倍）。"""
    s = pd.Series(r)
    med = s.rolling(window, min_periods=min_periods).median()
    mad = (s - med).abs().rolling(window, min_periods=min_periods).median()
    return (1.4826 * mad).to_numpy()


def resample_last(ts, close, period):
    """ts 已升序。b=ts//period，每桶取最后一条 close。返回 (b30, c30)。"""
    b = ts // period
    change = np.flatnonzero(np.diff(b)) + 1
    last_idx = np.concatenate([change - 1, [len(close) - 1]])
    return b[last_idx], close[last_idx]


def bipower_sigma(r, ann):
    """Barndorff-Nielsen & Shephard 双幂次变差：σ = √(BPV/n) × ann。"""
    n = len(r)
    if n < 3:
        return np.nan
    bpv = (math.pi / 2.0) * (n / (n - 1.0)) * float((np.abs(r[1:]) * np.abs(r[:-1])).sum())
    if bpv <= 0:
        return np.nan
    return math.sqrt(bpv / n) * ann


def fit_garch_persistence(r):
    """方差目标 GARCH(1,1) 网格 QMLE，返回持续度 α+β（NaN 表示不可估）。"""
    n = len(r)
    if n < 60:
        return np.nan
    if n > 2500:
        r = r[-2500:]
        n = len(r)
    rc = r - r.mean()
    v_jr = float(np.var(rc, ddof=0))
    if v_jr <= 0 or not np.isfinite(v_jr):
        return np.nan
    r2 = rc ** 2
    alphas = np.arange(0.02, 0.32, 0.03)
    betas = np.arange(0.50, 0.99, 0.03)
    AA, BB = np.meshgrid(alphas, betas, indexing='ij')
    AA = AA.ravel(); BB = BB.ravel()
    ok = (AA + BB) < 0.995
    AA = AA[ok]; BB = BB[ok]
    omega = v_jr * (1.0 - AA - BB)
    s2 = np.full_like(omega, v_jr)
    logL = np.zeros_like(omega)
    for t in range(n):
        rp = rc[t - 1] if t >= 1 else 0.0
        s2 = omega + AA * (rp ** 2) + BB * s2
        s2 = np.where(s2 <= 1e-20, 1e-20, s2)
        logL += -0.5 * (math.log(2 * math.pi) + np.log(s2) + r2[t] / s2)
    if not np.any(np.isfinite(logL)):
        return np.nan
    i = int(np.argmax(logL))
    return float(AA[i] + BB[i])


def compute_5m(ts, close):
    """对单池 5m 序列计算所有 5m/30m 口径 σ。返回 dict 或 None（数据不足）。"""
    ts, c, n_bad = sentinel_filter(ts, close)
    if len(c) < 4:
        return None, n_bad, len(c)
    bar_count = len(c)
    r = np.diff(np.log(c))
    r = r[np.isfinite(r)]
    if len(r) < 4:
        return None, n_bad, bar_count
    n = len(r)

    # ---- 5m 口径 ----
    sigma_5m_all = float(r.std(ddof=0)) * SQRT_105120
    sig5 = rolling_robust_sigma(r, W5, W5 // 2)
    spike5 = (np.abs(r) > K * sig5) & np.isfinite(sig5)
    r_clean5 = r[~spike5]
    sigma_5m_despike = float(r_clean5.std(ddof=0)) * SQRT_105120 if len(r_clean5) >= 2 else np.nan
    sigma_5m_bpv = bipower_sigma(r, SQRT_105120)
    spike_freq_5m = float(spike5.mean()) if len(spike5) else np.nan
    rv = float((r ** 2).sum())
    spike_var_share_5m = float((r[spike5] ** 2).sum() / rv) if rv > 0 else np.nan
    spike_ratio_5m = sigma_5m_all / sigma_5m_despike if (sigma_5m_despike and sigma_5m_despike > 0) else np.nan

    # ---- 30m 稀疏采样口径（主口径）----
    b30, c30 = resample_last(ts, c, 1800)
    r30 = np.diff(np.log(c30))
    r30 = r30[np.isfinite(r30)]
    n30 = len(r30)
    sigma_30m_all = float(r30.std(ddof=0)) * SQRT_17520 if n30 >= 2 else np.nan
    sigma_30m_despike = np.nan
    spike_freq = np.nan
    spike_var_share = np.nan
    spike_ratio_30m = np.nan
    spike_ret_abs = np.array([])
    if n30 >= 2:
        sig30 = rolling_robust_sigma(r30, W30, W30 // 2)
        spike30 = (np.abs(r30) > K * sig30) & np.isfinite(sig30)
        r_clean30 = r30[~spike30]
        if len(r_clean30) >= 2:
            sigma_30m_despike = float(r_clean30.std(ddof=0)) * SQRT_17520
        spike_freq = float(spike30.mean()) if len(spike30) else np.nan
        rv30 = float((r30 ** 2).sum())
        spike_var_share = float((r30[spike30] ** 2).sum() / rv30) if rv30 > 0 else np.nan
        spike_ratio_30m = sigma_30m_all / sigma_30m_despike if (sigma_30m_despike and sigma_30m_despike > 0) else np.nan
        spike_ret_abs = np.abs(r30[spike30])

    # ---- 噪声签名：5m→30m σ 下降比 ----
    noise_ratio = sigma_5m_despike / sigma_30m_despike if (sigma_30m_despike and sigma_30m_despike > 0 and np.isfinite(sigma_5m_despike)) else np.nan

    # ---- GARCH 持续度（30m 剔跳针序列）----
    garch_persist = fit_garch_persistence(r30[~spike30]) if (n30 >= 2 and sigma_30m_despike > 0) else np.nan

    return dict(
        n_bad=n_bad, bar_count=bar_count, n_ret=n, n30=n30,
        sigma_5m_all=sigma_5m_all, sigma_5m_despike=sigma_5m_despike,
        sigma_5m_bpv=sigma_5m_bpv, sigma_30m_all=sigma_30m_all,
        sigma_30m_despike=sigma_30m_despike,
        spike_freq_5m=spike_freq_5m, spike_var_share_5m=spike_var_share_5m,
        spike_ratio_5m=spike_ratio_5m, spike_ratio_30m=spike_ratio_30m,
        spike_freq=spike_freq, spike_var_share=spike_var_share,
        noise_ratio=noise_ratio, garch_persist=garch_persist,
        spike_ret_abs=spike_ret_abs,
    ), n_bad, bar_count


def compute_daily(dbd, chain, addr):
    drows = dbd.execute(
        'SELECT date,close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<=? ORDER BY date ASC',
        (chain, addr, T0)).fetchall()
    ts = [x[0] for x in drows]
    close = [x[1] for x in drows]
    ts, c, n_bad = sentinel_filter(ts, close)
    valid_days = len(c)
    if len(c) >= 2:
        r = np.diff(np.log(c))
        r = r[np.isfinite(r)]
        if len(r) >= 1:
            sigma_daily_long = float(r.std(ddof=0)) * SQRT_365
        else:
            sigma_daily_long = np.nan
    else:
        sigma_daily_long = np.nan
    return sigma_daily_long, valid_days, n_bad


def fmt(v):
    if v is None:
        return ''
    if isinstance(v, float):
        if not np.isfinite(v):
            return ''
        return f"{v:.8f}"
    return str(v)


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    rows = list(csv.DictReader(open(CSV_IN)))
    assert len(rows) == 560, f"CSV rows={len(rows)} != 560"
    if limit is not None:
        rows = rows[:limit]
        print(f"== SMOKE MODE: only {len(rows)} pools ==")

    db5 = sqlite3.connect(f'file:{DB5}?mode=ro', uri=True)
    dbd = sqlite3.connect(f'file:{DBD}?mode=ro', uri=True)

    results = []
    all_spike_abs = []
    for r in rows:
        chain = r['chain']; addr = r['address'].lower(); proto = r['protocol']
        cross = (addr == CROSS_CHAIN_ADDR)

        # ---------- 日线（560 全量，长周期锚 + 方案 B 主口径） ----------
        sigma_daily_long, valid_days, n_bad_daily = compute_daily(dbd, chain, addr)

        # ---------- 5m（559，跨链剔除） ----------
        v5 = None; n_bad_5m = 0; bar_count_5m = 0
        if not cross:
            hrows = db5.execute(
                'SELECT timestamp,close FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? ORDER BY timestamp ASC',
                (chain, addr, T0)).fetchall()
            ts5 = [x[0] for x in hrows]
            cl5 = [x[1] for x in hrows]
            v5, n_bad_5m, bar_count_5m = compute_5m(ts5, cl5)
            if v5 is not None and len(v5.get('spike_ret_abs', [])):
                all_spike_abs.extend(v5['spike_ret_abs'].tolist())

        # ---------- 方案 A / B ----------
        degraded = []
        method = None
        sigma_final = np.nan
        sigma_30m_despike = np.nan
        sigma_5m_bpv = np.nan
        calib_scale = np.nan
        spike_freq = np.nan
        spike_var_share = np.nan
        garch_persist = np.nan

        if cross:
            method = 'daily'; degraded.append('cross_chain_5m_excluded')
        elif v5 is None or bar_count_5m < BAR_MIN_5M:
            method = 'daily'; degraded.append('5m_insufficient')
        else:
            method = '30m_despike'
            sigma_30m_despike = v5['sigma_30m_despike']
            sigma_5m_bpv = v5['sigma_5m_bpv']
            spike_freq = v5['spike_freq']
            spike_var_share = v5['spike_var_share']
            garch_persist = v5['garch_persist']
            if v5['n30'] < MIN_30M_RET:
                degraded.append('30m_low_n')
            if sigma_30m_despike and sigma_30m_despike > 0 and np.isfinite(sigma_daily_long) and sigma_daily_long > 0:
                calib_scale = sigma_daily_long / sigma_30m_despike

        if valid_days < DAILY_MIN_DAYS:
            degraded.append('daily_short')

        # σ_final：方案 A=30m剔跳针，方案 B/跨链=日线长周期
        if method == '30m_despike' and np.isfinite(sigma_30m_despike):
            sigma_final = sigma_30m_despike
        elif np.isfinite(sigma_daily_long):
            sigma_final = sigma_daily_long

        results.append(dict(
            chain=chain, address=addr, protocol=proto, method=method,
            sigma_final=sigma_final,
            sigma_30m_despike=sigma_30m_despike,
            sigma_5m_bpv=sigma_5m_bpv,
            sigma_daily_long=sigma_daily_long,
            calib_scale=calib_scale,
            sigma_5m_all=(v5['sigma_5m_all'] if v5 else np.nan),
            sigma_5m_despike=(v5['sigma_5m_despike'] if v5 else np.nan),
            sigma_30m_all=(v5['sigma_30m_all'] if v5 else np.nan),
            spike_freq=spike_freq, spike_var_share=spike_var_share,
            spike_freq_5m=(v5['spike_freq_5m'] if v5 else np.nan),
            spike_var_share_5m=(v5['spike_var_share_5m'] if v5 else np.nan),
            spike_ratio_5m=(v5['spike_ratio_5m'] if v5 else np.nan),
            spike_ratio_30m=(v5['spike_ratio_30m'] if v5 else np.nan),
            noise_ratio=(v5['noise_ratio'] if v5 else np.nan),
            garch_persist=garch_persist,
            bar_count_5m=bar_count_5m, n30=(v5['n30'] if v5 else 0),
            valid_days_daily=valid_days, n_bad_5m=n_bad_5m, n_bad_daily=n_bad_daily,
            degraded_flag=','.join(degraded),
        ))

    # ---------- 落盘 CSV ----------
    cols = ['chain', 'address', 'protocol', 'method', 'sigma_final',
            'sigma_30m_despike', 'sigma_5m_bpv', 'sigma_daily_long', 'calib_scale',
            'sigma_5m_all', 'sigma_5m_despike', 'sigma_30m_all',
            'spike_freq', 'spike_var_share', 'spike_freq_5m', 'spike_var_share_5m',
            'spike_ratio_5m', 'spike_ratio_30m', 'noise_ratio',
            'garch_persist', 'bar_count_5m', 'n30', 'valid_days_daily',
            'n_bad_5m', 'n_bad_daily', 'degraded_flag']
    with open(CSV_OUT, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        for r in results:
            w.writerow({k: fmt(r.get(k)) for k in cols})
    print(f"wrote {CSV_OUT}  ({len(results)} rows)")

    # ---------- 汇总 + 验收自查 ----------
    def arr(key):
        return np.array([r[key] for r in results if r.get(key) is not None and np.isfinite(r[key])], dtype=float)

    def med(a):
        return float(np.nanmedian(a)) if len(a) else np.nan
    def mean(a):
        return float(np.nanmean(a)) if len(a) else np.nan
    def pct(a, p):
        return float(np.nanpercentile(a, p)) if len(a) else np.nan

    s30 = arr('sigma_30m_despike')
    sbpv = arr('sigma_5m_bpv')
    s5d = arr('sigma_5m_despike')
    s5a = arr('sigma_5m_all')
    sdl = arr('sigma_daily_long')
    sf = arr('sigma_final')
    calib = arr('calib_scale')
    sr5 = arr('spike_ratio_5m')
    noise = arr('noise_ratio')
    garch = arr('garch_persist')
    spf = arr('spike_freq')
    spvs = arr('spike_var_share')

    # 双口径交叉验证：5m 剔跳 vs 5m BPV（同为 5m 频、跳稳健）
    bpv_vs_5m_despike = arr('sigma_5m_bpv')  # 用对齐计算
    # 逐池 5m剔跳/5mBPV 比
    ratio_5d_bpv = []
    for r in results:
        a = r['sigma_5m_despike']; b = r['sigma_5m_bpv']
        if a and b and np.isfinite(a) and np.isfinite(b) and b > 0:
            ratio_5d_bpv.append(a / b)
    ratio_5d_bpv = np.array(ratio_5d_bpv, dtype=float)
    # 30m剔跳 vs 5mBPV（口径 #1 字面，实际为噪声签名，见报告）
    ratio_30_bpv = []
    for r in results:
        a = r['sigma_30m_despike']; b = r['sigma_5m_bpv']
        if a and b and np.isfinite(a) and np.isfinite(b) and b > 0:
            ratio_30_bpv.append(a / b)
    ratio_30_bpv = np.array(ratio_30_bpv, dtype=float)

    # 校准系数 vs 30m/daily 截面相关
    corr_calib = np.nan
    s30v = [r['sigma_30m_despike'] for r in results if np.isfinite(r.get('sigma_30m_despike', np.nan)) and np.isfinite(r.get('sigma_daily_long', np.nan))]
    sdlv = [r['sigma_daily_long'] for r in results if np.isfinite(r.get('sigma_30m_despike', np.nan)) and np.isfinite(r.get('sigma_daily_long', np.nan))]
    if len(s30v) > 5:
        corr_calib = float(np.corrcoef(s30v, sdlv)[0, 1])

    spike_all = np.array(all_spike_abs, dtype=float)

    summary = dict(
        T0=T0, n_rows=len(results),
        method_counts=dict(
            method_30m_despike=int(sum(1 for r in results if r['method'] == '30m_despike')),
            method_daily=int(sum(1 for r in results if r['method'] == 'daily')),
        ),
        n_degraded=int(sum(1 for r in results if r['degraded_flag'])),
        n_cross_chain=int(sum(1 for r in results if 'cross_chain_5m_excluded' in r['degraded_flag'])),
        n_5m_insufficient=int(sum(1 for r in results if '5m_insufficient' in r['degraded_flag'])),
        n_daily_short=int(sum(1 for r in results if 'daily_short' in r['degraded_flag'])),
        # 口径 #4 年化因子
        ann_factors=dict(sqrt_17520=float(SQRT_17520), sqrt_105120=float(SQRT_105120), sqrt_365=float(SQRT_365)),
        # 主口径 σ_30m_despike
        sigma_30m_despike=dict(n=len(s30), median=med(s30), mean=mean(s30), p25=pct(s30, 25), p75=pct(s30, 75),
                               min=float(s30.min()) if len(s30) else np.nan, max=float(s30.max()) if len(s30) else np.nan),
        sigma_5m_bpv=dict(n=len(sbpv), median=med(sbpv), mean=mean(sbpv)),
        sigma_daily_long=dict(n=len(sdl), median=med(sdl), mean=mean(sdl)),
        sigma_final=dict(n=len(sf), median=med(sf), mean=mean(sf), p25=pct(sf, 25), p75=pct(sf, 75)),
        # 口径 #1 双口径一致（5m剔跳 vs 5mBPV；另附 30m剔跳 vs 5mBPV）
        verify1_5m_despike_vs_bpv=dict(n=len(ratio_5d_bpv),
                                       median=med(ratio_5d_bpv), mean=mean(ratio_5d_bpv),
                                       median_abs_pct_diff=float(np.nanmedian(np.abs(ratio_5d_bpv - 1) * 100)) if len(ratio_5d_bpv) else np.nan),
        verify1_30m_despike_vs_bpv=dict(n=len(ratio_30_bpv),
                                        median=med(ratio_30_bpv), mean=mean(ratio_30_bpv),
                                        median_abs_pct_diff=float(np.nanmedian(np.abs(ratio_30_bpv - 1) * 100)) if len(ratio_30_bpv) else np.nan),
        # 口径 #2 跳针效应（5m 剔跳前后比）
        verify2_spike_ratio_5m=dict(n=len(sr5), median=med(sr5), mean=mean(sr5), p25=pct(sr5, 25), p75=pct(sr5, 75),
                                    n_in_13_34=float(np.sum((sr5 >= 1.3) & (sr5 <= 3.4))) if len(sr5) else 0,
                                    max=float(sr5.max()) if len(sr5) else np.nan),
        # 口径 #3 噪声签名（5m→30m）
        verify3_noise_ratio=dict(n=len(noise), median=med(noise), mean=mean(noise), p25=pct(noise, 25), p75=pct(noise, 75)),
        # 口径 #5 长周期校准
        verify5_calib=dict(n=len(calib), median=med(calib), mean=mean(calib), p25=pct(calib, 25), p75=pct(calib, 75),
                           min=float(calib.min()) if len(calib) else np.nan, max=float(calib.max()) if len(calib) else np.nan,
                           corr_30m_vs_daily=corr_calib),
        # 跳针单独统计（喂第 3 关尾部）
        spike_stats=dict(spike_freq_median=med(spf), spike_freq_mean=mean(spf),
                         spike_var_share_median=med(spvs), spike_var_share_mean=mean(spvs),
                         spike_abs_return=dict(n=len(spike_all),
                                               p50=float(np.median(spike_all)) if len(spike_all) else np.nan,
                                               p90=float(np.percentile(spike_all, 90)) if len(spike_all) else np.nan,
                                               p99=float(np.percentile(spike_all, 99)) if len(spike_all) else np.nan,
                                               max=float(spike_all.max()) if len(spike_all) else np.nan)),
        garch_persist=dict(n=len(garch), median=med(garch), mean=mean(garch)),
    )
    with open(JSON_OUT, 'w') as f:
        json.dump(summary, f, ensure_ascii=False, indent=1, default=float)
    print(f"wrote {JSON_OUT}")

    # ---------- 控制台汇总 ----------
    print("\n" + "=" * 78)
    print("P3 第 2 关 σ 建模：汇总（年化 σ，小数=倍率）")
    print("=" * 78)
    print(f"方案分布: 30m剔跳针(方案A)={summary['method_counts']['method_30m_despike']}  日线降级(方案B/跨链)={summary['method_counts']['method_daily']}")
    print(f"降级标注池: {summary['n_degraded']}  (跨链={summary['n_cross_chain']}, 5m不足={summary['n_5m_insufficient']}, 日线短={summary['n_daily_short']})")
    print(f"\nσ_30m_despike(主口径): n={len(s30)} median={med(s30)*100:.1f}% mean={mean(s30)*100:.1f}% p25={pct(s30,25)*100:.1f}% p75={pct(s30,75)*100:.1f}%")
    print(f"σ_5m_bpv(交叉验证):     n={len(sbpv)} median={med(sbpv)*100:.1f}% mean={mean(sbpv)*100:.1f}%")
    print(f"σ_daily_long(长周期锚): n={len(sdl)} median={med(sdl)*100:.1f}% mean={mean(sdl)*100:.1f}%")
    print(f"σ_final(喂第3关):       n={len(sf)} median={med(sf)*100:.1f}% mean={mean(sf)*100:.1f}%")
    print(f"\n[验收1] 双口径一致 5m剔跳/5mBPV: median={med(ratio_5d_bpv):.3f} 中位|差|={np.nanmedian(np.abs(ratio_5d_bpv-1)*100):.2f}%")
    print(f"[验收1'] 30m剔跳/5mBPV(噪声签名体现): median={med(ratio_30_bpv):.3f} 中位|差|={np.nanmedian(np.abs(ratio_30_bpv-1)*100):.2f}%")
    print(f"[验收2] 剔跳前后比(5m): median={med(sr5):.3f} mean={mean(sr5):.3f}  p25={pct(sr5,25):.3f} p75={pct(sr5,75):.3f}  1.3~3.4区间池数={np.sum((sr5>=1.3)&(sr5<=3.4)):.0f}")
    print(f"[验收3] 噪声签名 5m→30m 下降比: median={med(noise):.3f} mean={mean(noise):.3f} p25={pct(noise,25):.3f} p75={pct(noise,75):.3f}")
    print(f"[验收4] 年化因子: √17520={SQRT_17520:.3f} √105120={SQRT_105120:.3f} √365={SQRT_365:.3f}  σ_min(30m剔跳)={float(s30.min()) if len(s30) else np.nan:.4f} (非负)")
    print(f"[验收5] calib_scale=σ_daily_long/σ_30m_despike: median={med(calib):.3f} mean={mean(calib):.3f} p25={pct(calib,25):.3f} p75={pct(calib,75):.3f} corr(30m,daily)={corr_calib:.3f}")
    print(f"\n跳针统计: spike_freq中位={med(spf)*100:.2f}%  方差占比中位={med(spvs)*100:.1f}%  跳幅(|r30|) p50={np.median(spike_all)*100:.2f}% p99={np.percentile(spike_all,99)*100:.2f}% max={spike_all.max()*100:.2f}%")
    print(f"GARCH 持续度 α+β: n={len(garch)} median={med(garch):.3f} mean={mean(garch):.3f}")

    return results, summary


if __name__ == '__main__':
    main()
