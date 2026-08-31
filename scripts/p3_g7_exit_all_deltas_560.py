#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 7 关前置「出界频率 4 档 Δ 网格」560 池（2026-08-31）
================================================================
复用第 5 关脚本 p3_g5_exit_freq_560.py 的逻辑，把 DELTAS 从 {0.5%,1%,2%}
扩展为 {0.5%,1%,2%,5%}，并对每一档 Δ 都算：
  - pin_30d_{k}    ：固定 30 天窗口 [T0-30d, T0]，set-and-forget 带 [P0(1±Δ)] 的带内 bar 占比
  - n_exit_30d_{k} ：窗口内 close 从带内→带外的穿越次数（= 需再平衡次数）
  - exit_rate_{k}  ：n_exit / 30
  - fee_sat_days_{k}：pin_30d × 30
（第 5 关只对主 Δ=1% 算了 n_exit/fee_sat/exit_rate，本关对 4 档全算，喂第 7 关 gas/slippage 重算。）

防未来函数：所有序列 timestamp<=T0 / date<=T0，T0=1787270400；读同一 ≤T0 数据库，不重取数。

方案（与第 5 关一致，最多 2 个）：
  - 方案 1（5m 精确）：method != 'daily' 且最近 30 天 5m bar >= 500。
  - 方案 2（日线降级）：其余。

产出：data/p3_level7_exit_all_deltas_560.csv

用法：
  - 冒烟（前 N 池）：python3 scripts/p3_g7_exit_all_deltas_560.py 25
  - 全量（560 池）： python3 scripts/p3_g7_exit_all_deltas_560.py
"""
import csv, sqlite3, sys, time
import numpy as np

T0 = 1787270400            # 2026-08-21 00:00:00 UTC
DAY = 86400
WIN = 30 * DAY
DELTAS = {'d05': 0.005, 'd1': 0.01, 'd2': 0.02, 'd5': 0.05}
MIN_BARS_30D = 500         # 方案 1 门槛：最近 30 天 5m bar >= 500

BASE = '/root/.openclaw/workspace/crypto-dashboard'
SIG_CSV = f'{BASE}/data/p3_level2_sigma_560.csv'
DB_5M = f'{BASE}/data/pool_5m_birdeye.db'
DB_DAILY = f'{BASE}/data/research.db'
OUT_CSV = f'{BASE}/data/p3_level7_exit_all_deltas_560.csv'


def fin(v):
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def load_pools():
    rows = list(csv.DictReader(open(SIG_CSV)))
    out = []
    for r in rows:
        out.append(dict(
            chain=r['chain'], address=r['address'],
            method=r.get('method', ''),
        ))
    return out


def compute(chain, addr, use_5m, c5m, rd):
    """对 4 档 Δ 算 pin_30d / n_exit_30d / exit_rate / fee_sat_days。返回 dict 或 None。"""
    if use_5m:
        rows = c5m.execute(
            'SELECT timestamp, close FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? ORDER BY timestamp',
            (chain, addr, T0)).fetchall()
    else:
        rows = rd.execute(
            'SELECT date, close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<=? ORDER BY date',
            (chain, addr, T0)).fetchall()
        rows = [(d, c) for d, c in rows if c is not None and np.isfinite(c) and c > 0]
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
        pin = float(inb.mean())
        n_exit = int(np.sum(inb[:-1] & ~inb[1:]))
        res[f'pin_30d_{k}'] = pin
        res[f'n_exit_30d_{k}'] = n_exit
        res[f'exit_rate_{k}'] = n_exit / 30.0
        res[f'fee_sat_days_{k}'] = pin * 30.0
    return res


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
        cnt = c5m.execute(
            'SELECT COUNT(*) FROM pool_5m WHERE chain=? AND address=? AND timestamp<=? AND timestamp>=?',
            (chain, addr, T0, T0 - WIN)).fetchone()[0]
        use_5m = (p['method'] != 'daily') and (cnt >= MIN_BARS_30D)
        scheme = '5m' if use_5m else 'daily'
        if use_5m:
            n_5m += 1
        else:
            n_daily += 1
        m = compute(chain, addr, use_5m, c5m, rd)
        if m is None:
            m = {'pin_ok': False, 'distinct_days_30d': np.nan, 'bar_count_30d': np.nan}

        rec = dict(p)
        rec['method_used'] = scheme
        for k in ['distinct_days_30d', 'bar_count_30d']:
            rec[k] = m.get(k, np.nan)
        for dk in DELTAS:
            for col in ['pin_30d', 'n_exit_30d', 'exit_rate', 'fee_sat_days']:
                rec[f'{col}_{dk}'] = m.get(f'{col}_{dk}', np.nan)
        out_rows.append(rec)

        if (idx + 1) % 50 == 0:
            print(f'  ...{idx + 1}/{len(pools)}  (5m={n_5m} daily={n_daily})  {time.time()-t0:.0f}s', flush=True)

    fieldnames = ['chain', 'address', 'method', 'method_used', 'distinct_days_30d', 'bar_count_30d']
    for dk in DELTAS:
        fieldnames += [f'pin_30d_{dk}', f'n_exit_30d_{dk}', f'exit_rate_{dk}', f'fee_sat_days_{dk}']

    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in out_rows:
            row = {k: ('' if (isinstance(r.get(k), float) and np.isnan(r.get(k))) else r.get(k)) for k in fieldnames}
            w.writerow(row)
    print(f'[exit] 逐池表 {len(out_rows)} 行 -> {OUT_CSV}  (5m={n_5m} daily={n_daily}, {time.time()-t0:.0f}s)')


if __name__ == '__main__':
    main()
