#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 5 关「出界频率建模」560 池（2026-08-30）
================================================================
用 5m 价格路径实测「价格多久跑出 ±Δ 区间」，把第 4 关口径 A 的
fee 饱和「~2.5 天」拍脑袋估计换成每池实测「固定带占用时间 ×30 天」。
三个量（唯一定义，见 47 号范围清单）：
  1. 首次出界时间 FPT：入场价 P0=close(t0)，首个 close 出界 [P0(1±Δ)] 的耗时（天）。
     滚动：每自然日采样 1 个入场点，全历史 timestamp<=T0；只统计已完成出界，
     右删失单独报 censor_rate。
  2. 区间占用时间占比 p_in_30d：固定 30 天窗口 [T0-30d, T0]，入场价=窗口首 bar close，
     带固定 [P0(1±Δ), P0(1+Δ)] 全程不动（set-and-forget）。p_in = 带内 bar 占比。
     fee 饱和天数 = p_in_30d × 30（替换 F_HI_30=2.5）。
  3. 出界频率 exit_rate：窗口内 close 从带内→带外的穿越次数 / 30 天。

方案边界（最多 2 个）：
  - 方案 1（5m 精确）：method != 'daily' 且最近 30 天 5m bar >= 500。
  - 方案 2（日线降级）：其余（method=daily 或最近 30 天 5m 稀疏）。

防未来函数：所有序列 timestamp<=T0 / date<=T0，T0=1787270400（2026-08-21 00:00 UTC）。

产出：
  - data/p3_level5_exit_freq_560.csv
  - data/p3_level5_exit_freq_560_summary.json
  本脚本 scripts/p3_g5_exit_freq_560.py

用法：
  - 冒烟（前 N 池）：python3 scripts/p3_g5_exit_freq_560.py 25
  - 全量（560 池）： python3 scripts/p3_g5_exit_freq_560.py
"""
import csv, json, sqlite3, sys, time
import numpy as np

T0 = 1787270400            # 2026-08-21 00:00:00 UTC
DAY = 86400
WIN = 30 * DAY
DELTAS = {'d05': 0.005, 'd1': 0.01, 'd2': 0.02}
MAIN = 0.01                # 主 Δ=1%（预注册冻结值）
MIN_BARS_30D = 500         # 方案 1 门槛：最近 30 天 5m bar >= 500

BASE = '/root/.openclaw/workspace/crypto-dashboard'
SIG_CSV = f'{BASE}/data/p3_level2_sigma_560.csv'
FEE_CSV = f'{BASE}/data/p3_level4_fee_560_v2.csv'
DB_5M = f'{BASE}/data/pool_5m_birdeye.db'
DB_DAILY = f'{BASE}/data/research.db'
OUT_CSV = f'{BASE}/data/p3_level5_exit_freq_560.csv'
OUT_JSON = f'{BASE}/data/p3_level5_exit_freq_560_summary.json'


def fin(v):
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def med(x):
    x = [v for v in x if np.isfinite(v)]
    return float(np.median(x)) if x else np.nan


def load_pools():
    rows = list(csv.DictReader(open(SIG_CSV)))
    fee = {(r['chain'], r['address']): r for r in csv.DictReader(open(FEE_CSV))}
    out = []
    for r in rows:
        key = (r['chain'], r['address'])
        f = fee.get(key, {})
        out.append(dict(
            chain=r['chain'], address=r['address'],
            protocol=r.get('protocol', ''),
            method=r.get('method', ''),
            sigma_final=fin(r.get('sigma_final')),
            fee_ceil_daily_d1=fin(f.get('fee_ceil_daily_d1')),
            E_il_1d=fin(f.get('E_il_1d')),
            E_il_30d=fin(f.get('E_il_30d')),
            is_main=str(f.get('is_main', '')),
            net_A_30d_hi=fin(f.get('net_A_30d_hi')),
            net_A_30d_lo=fin(f.get('net_A_30d_lo')),
        ))
    return out


def s_bucket(s):
    if not np.isfinite(s):
        return ''
    if s < 0.5:
        return '<50%'
    if s < 1.0:
        return '50-100%'
    if s < 2.0:
        return '100-200%'
    return '>=200%'


def compute_5m(chain, addr, c5m):
    """返回 dict 或 None（无数据）。"""
    rows = c5m.execute(
        'SELECT timestamp, close FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? ORDER BY timestamp',
        (chain, addr, T0)).fetchall()
    if not rows:
        return None
    ts = np.array([r[0] for r in rows], dtype=np.int64)
    cl = np.array([r[1] for r in rows], dtype=np.float64)
    valid = np.isfinite(cl) & (cl > 0)
    ts, cl = ts[valid], cl[valid]
    if len(cl) < 2:
        return None

    # 30 天窗口
    wm = ts >= (T0 - WIN)
    ts_w, cl_w = ts[wm], cl[wm]
    res = {
        'bar_count_5m_full': int(len(cl)),
        'distinct_days_30d': int(len(set((t // DAY).item() for t in ts_w))) if len(ts_w) else 0,
        'bar_count_30d': int(len(ts_w)),
    }
    if len(ts_w) < 2:
        res['pin_ok'] = False
        return res
    P0 = float(cl_w[0])
    res['pin_ok'] = True
    for k, d in DELTAS.items():
        lo, hi = P0 * (1 - d), P0 * (1 + d)
        inb = (cl_w >= lo) & (cl_w <= hi)
        res[f'pin_30d_{k}'] = float(inb.mean())
        if abs(d - MAIN) < 1e-9:
            n_exit = int(np.sum(inb[:-1] & ~inb[1:]))
            res['n_exit_30d_d1'] = n_exit
            res['exit_rate_d1'] = n_exit / 30.0
            res['exit_rate_annual_d1'] = n_exit * 365.0 / 30.0
            res['fee_sat_days_d1'] = float(inb.mean()) * 30.0

    # FPT：每自然日一个入场点（全历史）
    day = ts // DAY
    entry_idx = [0]
    for i in range(1, len(ts)):
        if day[i] != day[i - 1]:
            entry_idx.append(i)
    fpts, censored = [], 0
    hi_band = cl * (1 + MAIN)
    lo_band = cl * (1 - MAIN)
    for i in entry_idx:
        P0i = float(cl[i])
        hi, lo = P0i * (1 + MAIN), P0i * (1 - MAIN)
        tail = cl[i + 1:]
        em = (tail > hi) | (tail < lo)
        if em.any():
            j = i + 1 + int(np.argmax(em))
            fpts.append((ts[j] - ts[i]) / DAY)
        else:
            censored += 1
    res['fpt_n_entry'] = len(entry_idx)
    res['fpt_n_completed'] = len(fpts)
    res['fpt_n_censored'] = censored
    res['fpt_censor_rate'] = censored / len(entry_idx) if entry_idx else np.nan
    if fpts:
        a = np.array(fpts)
        res['fpt_median_days'] = float(np.median(a))
        res['fpt_p25_days'] = float(np.percentile(a, 25))
        res['fpt_p75_days'] = float(np.percentile(a, 75))
    else:
        res['fpt_median_days'] = res['fpt_p25_days'] = res['fpt_p75_days'] = np.nan
    return res


def compute_daily(chain, addr, rd):
    """日线降级（方案 2）。date 为 epoch 秒（UTC 午夜）。"""
    rows = rd.execute(
        'SELECT date, close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<=? ORDER BY date',
        (chain, addr, T0)).fetchall()
    rows = [(d, c) for d, c in rows if c is not None and np.isfinite(c) and c > 0]
    if len(rows) < 2:
        return None
    dt = np.array([r[0] for r in rows], dtype=np.int64)
    cl = np.array([r[1] for r in rows], dtype=np.float64)
    # 30 天窗口
    wm = dt >= (T0 - WIN)
    dt_w, cl_w = dt[wm], cl[wm]
    res = {
        'bar_count_5m_full': np.nan,
        'distinct_days_30d': int(len(dt_w)),
        'bar_count_30d': int(len(dt_w)),
    }
    if len(cl_w) < 2:
        res['pin_ok'] = False
        return res
    P0 = float(cl_w[0])
    res['pin_ok'] = True
    for k, d in DELTAS.items():
        lo, hi = P0 * (1 - d), P0 * (1 + d)
        inb = (cl_w >= lo) & (cl_w <= hi)
        res[f'pin_30d_{k}'] = float(inb.mean())
        if abs(d - MAIN) < 1e-9:
            n_exit = int(np.sum(inb[:-1] & ~inb[1:]))
            res['n_exit_30d_d1'] = n_exit
            res['exit_rate_d1'] = n_exit / 30.0
            res['exit_rate_annual_d1'] = n_exit * 365.0 / 30.0
            res['fee_sat_days_d1'] = float(inb.mean()) * 30.0
    # FPT：每日一个入场点
    fpts, censored = [], 0
    for i in range(len(cl)):
        P0i = float(cl[i])
        hi, lo = P0i * (1 + MAIN), P0i * (1 - MAIN)
        tail = cl[i + 1:]
        em = (tail > hi) | (tail < lo)
        if em.any():
            j = i + 1 + int(np.argmax(em))
            fpts.append((dt[j] - dt[i]) / DAY)
        else:
            censored += 1
    res['fpt_n_entry'] = len(cl)
    res['fpt_n_completed'] = len(fpts)
    res['fpt_n_censored'] = censored
    res['fpt_censor_rate'] = censored / len(cl) if len(cl) else np.nan
    if fpts:
        a = np.array(fpts)
        res['fpt_median_days'] = float(np.median(a))
        res['fpt_p25_days'] = float(np.percentile(a, 25))
        res['fpt_p75_days'] = float(np.percentile(a, 75))
    else:
        res['fpt_median_days'] = res['fpt_p25_days'] = res['fpt_p75_days'] = np.nan
    return res


def tvl_median_30d(chain, addr, rd):
    rows = rd.execute(
        'SELECT tvl_usd FROM pool_daily WHERE chain=? AND canonical_address=? AND date>=? AND date<=?',
        (chain, addr, T0 - WIN, T0)).fetchall()
    vals = [r[0] for r in rows if r[0] is not None and np.isfinite(r[0]) and r[0] > 0]
    return float(np.median(vals)) if vals else np.nan


def tvl_latest(chain, addr, rd):
    """最近一次 tvl_usd>0（全历史，兜底过滤薄池用）。"""
    row = rd.execute(
        'SELECT tvl_usd FROM pool_daily WHERE chain=? AND canonical_address=? AND tvl_usd IS NOT NULL AND tvl_usd>0 ORDER BY date DESC LIMIT 1',
        (chain, addr)).fetchone()
    return float(row[0]) if row else np.nan


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    pools = load_pools()
    if limit:
        pools = pools[:limit]

    c5m = sqlite3.connect(DB_5M)
    rd = sqlite3.connect(DB_DAILY)
    t0 = time.time()
    out_rows = []
    n_5m = n_daily = 0
    for idx, p in enumerate(pools):
        chain, addr = p['chain'], p['address']
        # 方案判定：先看 5m 最近 30 天 bar 数
        cnt = c5m.execute(
            'SELECT COUNT(*) FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? AND timestamp>=?',
            (chain, addr, T0, T0 - WIN)).fetchone()[0]
        use_5m = (p['method'] != 'daily') and (cnt >= MIN_BARS_30D)
        if use_5m:
            m = compute_5m(chain, addr, c5m)
            scheme = '5m'
        else:
            m = compute_daily(chain, addr, rd)
            scheme = 'daily'
        if m is None:
            m = {'pin_ok': False, 'distinct_days_30d': np.nan, 'bar_count_30d': np.nan}
        if scheme == '5m':
            n_5m += 1
        else:
            n_daily += 1

        rec = dict(p)
        rec['method_used'] = scheme
        sig = p['sigma_final']
        rec['sigma_pct'] = sig * 100.0 if np.isfinite(sig) else np.nan
        rec['sigma_bucket'] = s_bucket(sig)
        rec['is_stable'] = '1' if (p['is_main'] == '1' and np.isfinite(sig) and sig < 1.0) else '0'
        for k in ['distinct_days_30d', 'bar_count_30d', 'bar_count_5m_full',
                  'pin_30d_d05', 'pin_30d_d1', 'pin_30d_d2',
                  'fee_sat_days_d1', 'n_exit_30d_d1', 'exit_rate_d1', 'exit_rate_annual_d1',
                  'fpt_n_entry', 'fpt_n_completed', 'fpt_n_censored', 'fpt_censor_rate',
                  'fpt_median_days', 'fpt_p25_days', 'fpt_p75_days']:
            rec[k] = m.get(k, np.nan)
        # 回填第 4 关口径 A
        fsd = rec.get('fee_sat_days_d1')
        fc = p['fee_ceil_daily_d1']
        e30 = p['E_il_30d']
        if np.isfinite(fsd) and np.isfinite(fc) and np.isfinite(e30):
            rec['net_A_30d_measured'] = fsd * fc - e30
            rec['net_A_30d_measured_adj'] = fsd * fc - e30 * 1.26
        else:
            rec['net_A_30d_measured'] = rec['net_A_30d_measured_adj'] = np.nan
        rec['tvl_median_30d'] = tvl_median_30d(chain, addr, rd)
        rec['tvl_latest'] = tvl_latest(chain, addr, rd)
        rec['degraded_flag'] = 'daily_degraded' if scheme == 'daily' else ''
        out_rows.append(rec)

        if (idx + 1) % 50 == 0:
            print(f'  ...{idx + 1}/{len(pools)}  (5m={n_5m} daily={n_daily})  {time.time()-t0:.0f}s', flush=True)

    # ---- 写 CSV ----
    fieldnames = ['chain', 'address', 'protocol', 'method', 'method_used', 'degraded_flag',
                  'sigma_final', 'sigma_pct', 'sigma_bucket', 'is_stable',
                  'distinct_days_30d', 'bar_count_30d', 'bar_count_5m_full',
                  'fpt_n_entry', 'fpt_n_completed', 'fpt_n_censored', 'fpt_censor_rate',
                  'fpt_median_days', 'fpt_p25_days', 'fpt_p75_days',
                  'pin_30d_d05', 'pin_30d_d1', 'pin_30d_d2',
                  'fee_sat_days_d1', 'n_exit_30d_d1', 'exit_rate_d1', 'exit_rate_annual_d1',
                  'fee_ceil_daily_d1', 'E_il_1d', 'E_il_30d',
                  'net_A_30d_lo', 'net_A_30d_hi', 'net_A_30d_measured', 'net_A_30d_measured_adj',
                  'tvl_median_30d', 'tvl_latest', 'is_main']
    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in out_rows:
            row = {k: ('' if (isinstance(r.get(k), float) and np.isnan(r.get(k))) else r.get(k)) for k in fieldnames}
            w.writerow(row)
    print(f'[pools] 逐池表 {len(out_rows)} 行 -> {OUT_CSV}  (5m={n_5m} daily={n_daily}, {time.time()-t0:.0f}s)')

    # ---- 汇总 JSON ----
    def stat(col, subset):
        vals = [fin(r.get(col)) for r in subset]
        return dict(median=med(vals), n=int(len([v for v in vals if np.isfinite(v)])))

    stable = [r for r in out_rows if r.get('is_stable') == '1']
    stable_5m = [r for r in stable if r.get('method_used') == '5m']
    summary = {
        'T0': T0, 'WIN_days': 30, 'MAIN_DELTA': MAIN, 'MIN_BARS_30D': MIN_BARS_30D,
        'n_total': len(out_rows), 'n_5m': n_5m, 'n_daily': n_daily,
        'n_stable': len(stable), 'n_stable_5m': len(stable_5m),
        'stable_5m_frac': len(stable_5m) / len(stable) if stable else np.nan,
    }
    for grp, subset in [('all', out_rows), ('stable', stable), ('stable_5m', stable_5m)]:
        summary[f'stats_{grp}'] = dict(
            fpt_median=stat('fpt_median_days', subset),
            pin_30d_d1=stat('pin_30d_d1', subset),
            fee_sat_days=stat('fee_sat_days_d1', subset),
            exit_rate=stat('exit_rate_d1', subset),
            censor_rate=stat('fpt_censor_rate', subset))
    # σ 分档
    sb = {}
    for b in ['<50%', '50-100%', '100-200%', '>=200%']:
        g = [r for r in out_rows if r.get('sigma_bucket') == b]
        sb[b] = dict(
            n=len(g),
            fpt_median=stat('fpt_median_days', g),
            pin_30d_d1=stat('pin_30d_d1', g),
            fee_sat_days=stat('fee_sat_days_d1', g),
            exit_rate=stat('exit_rate_d1', g))
    summary['sigma_buckets'] = sb
    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    # ---- 控制台自检 ----
    print('\n' + '=' * 90)
    print('自检')
    print('=' * 90)
    print(f"  总 {summary['n_total']} 池 | 5m精确 {n_5m} | 日线降级 {n_daily} | 稳池(σ<100%&main) {len(stable)} (5m {len(stable_5m)}={summary['stable_5m_frac']*100:.1f}%)")
    for grp in ['all', 'stable']:
        s = summary[f'stats_{grp}']
        print(f"  [{grp}] FPT中位={s['fpt_median']['median']:.3f}天  p_in_30d(1%)中位={s['pin_30d_d1']['median']*100:.2f}%  "
              f"fee饱和={s['fee_sat_days']['median']:.2f}天  exit_rate={s['exit_rate']['median']:.3f}次/天")
    print('  σ 分档（全量）：')
    for b, v in sb.items():
        print(f"    σ{b:<10} n={v['n']:>3}  FPT中位={v['fpt_median']['median']:.3f}天  p_in(1%)中位={v['pin_30d_d1']['median']*100:.2f}%  fee饱和={v['fee_sat_days']['median']:.2f}天")
    print(f"\nsaved -> {OUT_CSV}\n         {OUT_JSON}")


if __name__ == '__main__':
    main()
