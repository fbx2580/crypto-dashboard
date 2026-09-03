#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 1 关「价格过程选型」— 560 池全量重跑（2026-08-30）
============================================================
口径（沿用 33 号文档「一、第 1 关」+ 历史 11 号方法，只换样本）：
- 样本：layer2_candidates.csv（chain+address，560 行 / 559 唯一地址）
- 细粒度源（跳跃/厚尾/ARCH 主判）：pool_5m_birdeye.db.pool_5m（timestamp/open/high/low/close）
- 长周期源（regime 分档）：research.db.pool_daily（date/close/…，canonical_address）
- 防未来函数：所有序列截到 T0 = 1787270400 = 2026-08-21 00:00 UTC（< T0 严格截到 T0 之前，不含 T0 当日 bar，防未来函数）
- 收益：r_t = ln(P_t/P_{t-1})，close 哨兵过滤 (1e-30, 1e25) 之外剔除 + NULL
- 跳跃：Barndorff-Nielsen & Shephard 双幂次变差，jump_ratio=(RV-BV)/RV + Z
- 厚尾：超额峰度 + Jarque-Bera
- 条件波动：平方收益 Ljung-Box Q(10)/Q(20)（ARCH）+ |r| ACF
- regime：日线长周期年化 σ 的截面三分位（低/中/高波动三档）

方案（最多 2 个，本脚本 = A 为主 + B 兜底）：
- 方案 A（主）：5m 有效 bar >= 8640（30 天）的池，跳跃/厚尾/ARCH 用 5m 判。
- 方案 B（备）：5m 有效 bar < 8640 的池，跳跃/ARCH 改日线判，打 degraded_flag「日线降级」。
- 跨链 V4 池 0xdb4c…（bsc+eth 两链共用一地址，5m 无法按链拆分）→ 5m 类分析剔除，日线照常。

产出：
- CSV：/root/.openclaw/workspace/crypto-dashboard/data/p3_level1_process_560.csv
- JSON 汇总：同目录 p3_level1_process_560_summary.json
"""
import csv, json, math, sqlite3
import numpy as np

DB5 = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
DBD = '/root/.openclaw/workspace/crypto-dashboard/data/research.db'
CSV_IN = '/root/.openclaw/workspace/crypto-dashboard/data/layer2_candidates.csv'
CSV_OUT = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level1_process_560.csv'
JSON_OUT = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level1_process_560_summary.json'

T0 = 1787270400          # 2026-08-21 00:00:00 UTC
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
BAR_MIN_5M = 8640        # 30 天（方案 A 门槛）
CROSS_CHAIN_ADDR = '0xdb4c4d91f12ce76f5c9ac0eae193cf3b4d6684cd5f09bf35d03dd9ae6d8a43b1'

# ---------------- 数值工具（与历史 p3_g1_price_process_selection.py 完全一致） ----------------
def gammp(a, x):
    if x <= 0 or a <= 0:
        return 0.0
    if x < a + 1.0:
        return _gser(a, x)
    return 1.0 - _gcf(a, x)

def _gser(a, x, itmax=300, eps=3e-11):
    gln = math.lgamma(a); ap = a; s = 1.0 / a; delta = s
    for _ in range(itmax):
        ap += 1.0; delta *= x / ap; s += delta
        if abs(delta) < abs(s) * eps:
            break
    return s * math.exp(-x + a * math.log(x) - gln)

def _gcf(a, x, itmax=300, eps=3e-11):
    gln = math.lgamma(a); b = x + 1.0 - a; c = 1.0 / 1e-30; d = 1.0 / b; h = d
    for i in range(1, itmax + 1):
        an = -i * (i - a); b += 2.0
        d = an * d + b
        if abs(d) < 1e-30: d = 1e-30
        c = b + an / c
        if abs(c) < 1e-30: c = 1e-30
        d = 1.0 / d; delta = d * c; h *= delta
        if abs(delta - 1.0) < eps: break
    return math.exp(-x + a * math.log(x) - gln) * h

def chi2_sf(x, df):
    return 1.0 - gammp(df / 2.0, x / 2.0)

def norm_sf(z):
    return math.erfc(abs(z) / math.sqrt(2.0))

def ljung_box(x, lags=(10, 20)):
    n = len(x); out = {}
    if n < 4:
        return {m: (np.nan, np.nan) for m in lags}
    xc = x - x.mean(); var = (xc ** 2).sum()
    if var == 0:
        return {m: (np.nan, 1.0) for m in lags}
    for m in lags:
        q = 0.0
        for k in range(1, m + 1):
            if k >= n: break
            rk = (xc[k:] * xc[:-k]).sum() / var
            q += (rk ** 2) / (n - k)
        q *= n * (n + 2)
        out[m] = (q, chi2_sf(q, m))
    return out

def acf(x, lags):
    n = len(x); xc = x - x.mean(); var = (xc ** 2).sum(); out = {}
    if var == 0:
        return {k: 0.0 for k in lags}
    for k in lags:
        if k >= n:
            out[k] = np.nan; continue
        out[k] = (xc[k:] * xc[:-k]).sum() / var
    return out

def bn_s_jump_test(r):
    M = len(r)
    if M < 4:
        return dict(RV=np.nan, BV=np.nan, jump_ratio=np.nan, Z=np.nan)
    rv = float((r ** 2).sum())
    bv = (math.pi / 2.0) * (M / (M - 1.0)) * float((np.abs(r[1:]) * np.abs(r[:-1])).sum())
    if bv <= 0 or rv <= 0:
        return dict(RV=rv, BV=bv, jump_ratio=np.nan, Z=np.nan)
    mu43 = (2 ** (2.0 / 3.0)) * math.gamma(7.0 / 6.0) / math.gamma(0.5)
    tq = M * (mu43 ** -3) * (M / (M - 2.0)) * float(
        (np.abs(r[2:]) ** (4.0 / 3.0) * np.abs(r[1:-1]) ** (4.0 / 3.0) * np.abs(r[:-2]) ** (4.0 / 3.0)).sum()
    )
    jr = (rv - bv) / rv
    if jr < 0: jr = 0.0
    theta = (math.pi ** 2 / 4.0) + math.pi - 5.0
    z = (rv - bv) / math.sqrt(theta * (1.0 / M) * max(1.0, tq / (bv ** 2)))
    return dict(RV=rv, BV=bv, TQ=tq, jump_ratio=jr, Z=z)

def moments(r):
    n = len(r)
    if n < 4:
        return dict(n=n, std=np.nan, skew=np.nan, exc_kurt=np.nan, jb=np.nan, jb_p=np.nan)
    m = r.mean(); s = r.std(ddof=0)
    if s == 0:
        return dict(n=n, std=0.0, skew=np.nan, exc_kurt=np.nan, jb=np.nan, jb_p=np.nan)
    skew = float(np.sum((r - m) ** 3) / (n * s ** 3))
    kurt = float(np.sum((r - m) ** 4) / (n * s ** 4))
    exc = kurt - 3.0
    jb = n / 6.0 * (skew ** 2 + (exc ** 2) / 4.0)
    jb_p = chi2_sf(jb, 2)
    return dict(n=n, std=float(s), skew=skew, exc_kurt=exc, jb=float(jb), jb_p=jb_p)

def diagnose(closes, ann_factor):
    """closes: np.array sorted ascending（已截到 T0、已哨兵过滤前的原始 close 序列）。
    返回：诊断 dict + 有效收益序列（供 regime 用）。"""
    cls = np.array(closes, dtype=float)
    valid = np.isfinite(cls) & (cls > LO_SENTINEL) & (cls < HI_SENTINEL)
    n_bad = int((~valid).sum())
    c = cls[valid]
    if len(c) < 2:
        return None, None, n_bad
    lr = np.diff(np.log(c))
    lr = lr[np.isfinite(lr)]
    n = len(lr)
    if n < 4:
        return None, None, n_bad
    mm = moments(lr)
    jt = bn_s_jump_test(lr)
    sq = lr ** 2
    lb = ljung_box(sq, (10, 20))
    a_abs = acf(np.abs(lr), (1, 2, 5, 10, 20))
    return dict(
        n=n, n_bad=n_bad,
        sigma_ann=float(lr.std(ddof=0) * math.sqrt(ann_factor)),
        skew=mm['skew'], exc_kurt=mm['exc_kurt'], jb=mm['jb'], jb_p=mm['jb_p'],
        jump_ratio=jt['jump_ratio'], Z=jt['Z'],
        lb10=lb[10][0], lb10_p=lb[10][1], lb20=lb[20][0], lb20_p=lb[20][1],
        acf_abs_1=a_abs[1], acf_abs_5=a_abs[5], acf_abs_10=a_abs[10],
        acf_sq_1=acf(sq, (1,))[1],
    ), lr, n_bad

def classify(v, arch_p_thresh=1e-6):
    if v is None:
        return 'NO_DATA'
    jump = (v['jump_ratio'] is not None and v['jump_ratio'] > 0.05)
    arch = (v['lb10_p'] is not None and v['lb10_p'] < arch_p_thresh)
    if jump and arch:
        return 'GARCH+JUMP'
    if jump and not arch:
        return 'JUMP_DIFF'
    if arch and not jump:
        return 'GARCH'
    return 'GBM'

def main():
    rows = list(csv.DictReader(open(CSV_IN)))
    assert len(rows) == 560, f"CSV rows={len(rows)} != 560"
    db5 = sqlite3.connect(f'file:{DB5}?mode=ro', uri=True)
    dbd = sqlite3.connect(f'file:{DBD}?mode=ro', uri=True)

    results = []
    for r in rows:
        chain = r['chain']; addr = r['address'].lower(); proto = r['protocol']
        # ---------- 日线（560 全量，regime 主源 + 交叉验证跳跃） ----------
        drows = dbd.execute(
            'SELECT date,close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<? ORDER BY date ASC',
            (chain, addr, T0)).fetchall()
        d_closes = [x[1] for x in drows]
        dd, d_lr, d_nbad = diagnose(d_closes, 365)
        valid_days_daily = (len(d_lr) + 1) if d_lr is not None else 0  # bar 数（收益数）+1 ≈ 有效日
        if d_lr is not None and len(d_lr) >= 1:
            sigma_daily_long = float(np.std(d_lr, ddof=0) * math.sqrt(365))
            # 滚动 30d/90d 已实现 σ（年化），作 regime 描述
            r30 = _rolling_vol(d_lr, 30)
            r90 = _rolling_vol(d_lr, 90)
        else:
            sigma_daily_long = np.nan
            r30 = [np.nan]; r90 = [np.nan]

        # ---------- 5m（559，跨链池剔除） ----------
        cross = (addr == CROSS_CHAIN_ADDR)
        v5 = None; bar_count_5m = 0; n_bad_5m = 0
        if not cross:
            hrows = db5.execute(
                'SELECT timestamp,close FROM pool_5m WHERE chain=? AND address=? AND timestamp<? ORDER BY timestamp ASC',
                (chain, addr, T0)).fetchall()
            h_closes = [x[1] for x in hrows]
            bar_count_5m = len(h_closes)
            v5, h_lr, n_bad_5m = diagnose(h_closes, 105120)  # 5m 年化 √105120

        # ---------- 选型：A（5m 主判）/ B（日线降级） ----------
        degraded = []
        if cross:
            src = 'daily'; degraded.append('cross_chain_5m_excluded')
        elif bar_count_5m >= BAR_MIN_5M:
            src = '5m'
        else:
            src = 'daily'; degraded.append('5m_insufficient')
        if valid_days_daily < 100:
            degraded.append('daily_short')

        v_label = v5 if src == '5m' else dd
        process_label = classify(v_label)

        # ---------- regime（截面三分位，最后统一算） ----------
        results.append(dict(
            chain=chain, address=addr, protocol=proto, process_label=process_label,
            regime=None, sigma_daily_long=sigma_daily_long,
            roll30_med=float(np.nanmedian(r30)), roll90_med=float(np.nanmedian(r90)),
            jump_ratio_5m=(v5['jump_ratio'] if v5 else None),
            jump_ratio_daily=(dd['jump_ratio'] if dd else None),
            excess_kurtosis_5m=(v5['exc_kurt'] if v5 else None),
            excess_kurtosis_daily=(dd['exc_kurt'] if dd else None),
            ARCH_p_5m=(v5['lb10_p'] if v5 else None),
            ARCH_p_daily=(dd['lb10_p'] if dd else None),
            excess_kurtosis=(v_label['exc_kurt'] if v_label else None),   # 选型用序列的峰度
            ARCH_p=(v_label['lb10_p'] if v_label else None),               # 选型用序列的 ARCH p
            bar_count_5m=bar_count_5m, valid_days_daily=valid_days_daily,
            n_bad_5m=n_bad_5m, n_bad_daily=d_nbad,
            label_source=src, degraded_flag=','.join(degraded),
        ))

    # ---------- regime 三分位（按 sigma_daily_long 截面） ----------
    sigs = np.array([r['sigma_daily_long'] for r in results], dtype=float)
    lo = np.nanpercentile(sigs, 100 / 3.0)
    hi = np.nanpercentile(sigs, 200 / 3.0)
    for r in results:
        s = r['sigma_daily_long']
        if s is None or (isinstance(s, float) and math.isnan(s)):
            r['regime'] = 'NA'
        elif s < lo:
            r['regime'] = 'low'
        elif s < hi:
            r['regime'] = 'mid'
        else:
            r['regime'] = 'high'

    # ---------- 落盘 CSV ----------
    cols = ['chain', 'address', 'protocol', 'process_label', 'regime',
            'jump_ratio_5m', 'jump_ratio_daily', 'excess_kurtosis', 'excess_kurtosis_5m',
            'excess_kurtosis_daily', 'ARCH_p', 'ARCH_p_5m', 'ARCH_p_daily',
            'sigma_daily_long', 'roll30_med', 'roll90_med',
            'bar_count_5m', 'valid_days_daily', 'n_bad_5m', 'n_bad_daily',
            'label_source', 'degraded_flag']
    with open(CSV_OUT, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        for r in results:
            w.writerow({k: ('' if r.get(k) is None else r.get(k)) for k in cols})
    print(f"wrote {CSV_OUT}  ({len(results)} rows)")

    # ---------- 汇总 ----------
    from collections import Counter
    cnt = Counter(r['process_label'] for r in results)
    reg = Counter(r['regime'] for r in results)
    jr5 = [r['jump_ratio_5m'] for r in results if r['jump_ratio_5m'] is not None]
    jrd = [r['jump_ratio_daily'] for r in results if r['jump_ratio_daily'] is not None]
    ek5 = [r['excess_kurtosis_5m'] for r in results if r['excess_kurtosis_5m'] is not None]
    arch5 = [r['ARCH_p_5m'] for r in results if r['ARCH_p_5m'] is not None]

    def q(a, p):
        return float(np.nanpercentile(a, p)) if len(a) else np.nan
    summary = dict(
        T0=T0, n_rows=len(results),
        label_counts={k: v for k, v in cnt.most_common()},
        regime_counts={k: v for k, v in sorted(reg.items())},
        n_5m_source=sum(1 for r in results if r['label_source'] == '5m'),
        n_daily_source=sum(1 for r in results if r['label_source'] == 'daily'),
        n_degraded=sum(1 for r in results if r['degraded_flag']),
        n_cross_chain_excl=sum(1 for r in results if 'cross_chain_5m_excluded' in r['degraded_flag']),
        jump_ratio_5m=dict(median=q(jr5, 50), mean=float(np.mean(jr5)) if jr5 else np.nan,
                           p25=q(jr5, 25), p75=q(jr5, 75),
                           gt05=sum(1 for x in jr5 if x > 0.05), gt05_frac=(sum(1 for x in jr5 if x > 0.05) / len(jr5)) if jr5 else np.nan),
        jump_ratio_daily=dict(median=q(jrd, 50), mean=float(np.mean(jrd)) if jrd else np.nan),
        exc_kurt_5m=dict(median=q(ek5, 50), mean=float(np.mean(ek5)) if ek5 else np.nan),
        arch5_lt_1e6_frac=(sum(1 for x in arch5 if x < 1e-6) / len(arch5)) if arch5 else np.nan,
        arch5_lt_001_frac=(sum(1 for x in arch5 if x < 0.01) / len(arch5)) if arch5 else np.nan,
        bar_count_5m=dict(min=float(np.min([r['bar_count_5m'] for r in results])),
                          median=float(np.median([r['bar_count_5m'] for r in results])),
                          ge8640=sum(1 for r in results if r['bar_count_5m'] >= 8640)),
        valid_days_daily=dict(min=float(np.min([r['valid_days_daily'] for r in results])),
                              median=float(np.median([r['valid_days_daily'] for r in results])),
                              lt100=sum(1 for r in results if r['valid_days_daily'] < 100)),
        total_n_bad_5m=sum(r['n_bad_5m'] for r in results),
        total_bars_5m=sum(r['bar_count_5m'] for r in results),
        regime_thresholds=dict(low_hi=float(lo), mid_hi=float(hi)),
    )
    with open(JSON_OUT, 'w') as f:
        json.dump(summary, f, ensure_ascii=False, indent=1, default=str)
    print(f"wrote {JSON_OUT}")

    # ---------- 控制台汇总 ----------
    print("\n=== 选型分布（560 池） ===")
    for k, v in cnt.most_common():
        print(f"  {k:>12}: {v:4d}  ({v/len(results)*100:.1f}%)")
    print("\n=== regime 分档 ===")
    for k, v in sorted(reg.items()):
        print(f"  {k:>6}: {v:4d}  ({v/len(results)*100:.1f}%)")
    print("\n=== 关键量级 ===")
    print(f"  jump_ratio_5m   median={summary['jump_ratio_5m']['median']:.3f} mean={summary['jump_ratio_5m']['mean']:.3f} (>0.05: {summary['jump_ratio_5m']['gt05']})")
    print(f"  jump_ratio_daily median={summary['jump_ratio_daily']['median']:.3f}")
    print(f"  exc_kurt_5m     median={summary['exc_kurt_5m']['median']:.1f} mean={summary['exc_kurt_5m']['mean']:.1f}")
    print(f"  ARCH p<1e-6 占比: {summary['arch5_lt_1e6_frac']*100:.0f}%   p<0.01: {summary['arch5_lt_001_frac']*100:.0f}%")
    print(f"  5m 主判池: {summary['n_5m_source']}   日线降级池: {summary['n_daily_source']}   降级标注池: {summary['n_degraded']}")
    print(f"  5m bar_count: min={summary['bar_count_5m']['min']:.0f} median={summary['bar_count_5m']['median']:.0f} >=8640: {summary['bar_count_5m']['ge8640']}")
    print(f"  daily valid days: min={summary['valid_days_daily']['min']:.0f} median={summary['valid_days_daily']['median']:.0f} <100: {summary['valid_days_daily']['lt100']}")
    print(f"  哨兵剔除(5m): 共 {summary['total_n_bad_5m']} 条 / {summary['total_bars_5m']} bar = {summary['total_n_bad_5m']/summary['total_bars_5m']*100:.3f}%")

    return results, summary

def _rolling_vol(lr, win):
    lr = np.asarray(lr, dtype=float)
    if len(lr) < win + 1:
        return [np.nan]
    out = []
    for i in range(win, len(lr) + 1):
        w = lr[i - win:i]
        out.append(np.std(w, ddof=0) * math.sqrt(365))
    return out

if __name__ == '__main__':
    main()
