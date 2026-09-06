#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 换仓成本日内重估 · 第 1 步：日内 n_exit 重算（2026-09-06）
================================================================
口径预注册见 memory/quant-research/P4-换仓成本日内重估-口径预注册-2026-09-06.md。

把旧 n_exit（5m close 穿越）升级为 5m high/low 触界，按 2×2=4 个口径组合全部出结果：
  - n_exit_hl_deb : highlow 触界 + 去抖 on   （主口径：触界即算一次 + 相邻 bar 连续触界去重）
  - n_exit_hl_raw : highlow 触界 + 去抖 off  （每根触界 bar 各记 1 次）
  - n_exit_cl_deb : close 触界 + 去抖 on      （对照 = 旧 n_exit，应精确相等）
  - n_exit_cl_raw : close 触界 + 去抖 off     （每根收盘出界 bar 各记 1 次）

窗口与入场价、固定带完全对齐 p3_g5（set-and-forget Δ=1%）：
  - 30 天窗口 [T0-30d, T0)，T0=1787270400（2026-08-21 00:00 UTC）
  - P0 = 窗口首根有效 close；lo=P0×0.99，hi=P0×1.01 全程不动。

数据缺口：1 池无 birdeye 5m + 17 稳定池 5m 稀疏(30d bar<=30)→降级日线，标注。
只读 pool_5m_birdeye.db 与 p3_level5 CSV，不改 p3_g5/p3_g6 原脚本。

产出：
  - data/p4_intraday_n_exit_recalc.csv
  - data/p4_intraday_n_exit_recalc_summary.json

用法：
  - 冒烟（前 N 池）：python3 scripts/p4_intraday_exit_recalc.py 25
  - 全量（560 池）： python3 scripts/p4_intraday_exit_recalc.py
"""
import csv, json, sqlite3, sys, time
import numpy as np

T0 = 1787270400            # 2026-08-21 00:00:00 UTC
DAY = 86400
WIN = 30 * DAY
MAIN = 0.01                # Δ=1%
MIN_BARS_30D = 500         # 5m 方案门槛（对齐 p3_g5）

BASE = '/root/.openclaw/workspace/crypto-dashboard'
L5_CSV = f'{BASE}/data/p3_level5_exit_freq_560.csv'
DB_5M = f'{BASE}/data/pool_5m_birdeye.db'
OUT_CSV = f'{BASE}/data/p4_intraday_n_exit_recalc.csv'
OUT_JSON = f'{BASE}/data/p4_intraday_n_exit_recalc_summary.json'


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


def count_runs(b):
    """最大连续 True 段数（去抖 on：相邻 bar 连续触界算 1 次）。"""
    b = np.asarray(b, dtype=bool)
    if b.size == 0:
        return 0
    runs = int(b[0])
    if b.size >= 2:
        runs += int(np.sum((~b[:-1]) & b[1:]))
    return runs


def compute_intraday(chain, addr, c5m):
    """读 30 天窗口 5m OHLC，重算 4 个口径 n_exit。返回 dict 或 None。"""
    rows = c5m.execute(
        'SELECT timestamp, high, low, close FROM pool_5m '
        'WHERE chain=? AND address=? AND timestamp>=? AND timestamp<? ORDER BY timestamp',
        (chain, addr, T0 - WIN, T0)).fetchall()
    if not rows:
        return None
    ts = np.array([r[0] for r in rows], dtype=np.int64)
    hi_arr = np.array([r[1] for r in rows], dtype=np.float64)
    lo_arr = np.array([r[2] for r in rows], dtype=np.float64)
    cl = np.array([r[3] for r in rows], dtype=np.float64)
    # 有效性过滤：high/low/close 有限且 >0，且 high>=low
    valid = (np.isfinite(hi_arr) & np.isfinite(lo_arr) & np.isfinite(cl)
             & (hi_arr > 0) & (lo_arr > 0) & (cl > 0) & (hi_arr >= lo_arr))
    ts, hi_arr, lo_arr, cl = ts[valid], hi_arr[valid], lo_arr[valid], cl[valid]
    if len(cl) < 2:
        return {'bar_count_30d': int(len(cl)), 'pin_ok': False}

    P0 = float(cl[0])
    lo_band = P0 * (1 - MAIN)
    hi_band = P0 * (1 + MAIN)

    touch_hl = (hi_arr >= hi_band) | (lo_arr <= lo_band)   # highlow 触界
    out_cl = (cl > hi_band) | (cl < lo_band)               # close 出界

    return {
        'bar_count_30d': int(len(cl)),
        'distinct_days_30d': int(len(set((t // DAY).item() for t in ts))),
        'pin_ok': True,
        'n_exit_hl_deb': int(count_runs(touch_hl)),
        'n_exit_hl_raw': int(np.sum(touch_hl)),
        'n_exit_cl_deb': int(count_runs(out_cl)),
        'n_exit_cl_raw': int(np.sum(out_cl)),
    }


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    pools = list(csv.DictReader(open(L5_CSV)))
    if limit:
        pools = pools[:limit]

    c5m = sqlite3.connect(DB_5M)
    t0 = time.time()
    out_rows = []
    n_5m = n_daily = 0
    max_cl_diff = 0.0
    n_cl_checked = 0

    for idx, p in enumerate(pools):
        chain, addr = p['chain'], p['address']
        old_n_exit = fin(p.get('n_exit_30d_d1'))
        # 方案判定：对齐 p3_g5（method != daily 且 30d 5m bar >= 500）
        cnt = c5m.execute(
            'SELECT COUNT(*) FROM pool_5m WHERE chain=? AND address=? AND timestamp<? AND timestamp>=?',
            (chain, addr, T0, T0 - WIN)).fetchone()[0]
        use_5m = (p['method'] != 'daily') and (cnt >= MIN_BARS_30D)

        rec = dict(
            chain=chain, address=addr,
            method_used='5m' if use_5m else 'daily',
            is_stable=p.get('is_stable', ''),
            sigma_bucket=p.get('sigma_bucket', ''),
            bar_count_30d=np.nan,
            n_exit_old=old_n_exit,
            n_exit_hl_deb=np.nan, n_exit_hl_raw=np.nan,
            n_exit_cl_deb=np.nan, n_exit_cl_raw=np.nan,
            degraded_flag='',
        )

        if use_5m:
            m = compute_intraday(chain, addr, c5m)
            if m is not None and m.get('pin_ok'):
                rec['bar_count_30d'] = m['bar_count_30d']
                rec['n_exit_hl_deb'] = m['n_exit_hl_deb']
                rec['n_exit_hl_raw'] = m['n_exit_hl_raw']
                rec['n_exit_cl_deb'] = m['n_exit_cl_deb']
                rec['n_exit_cl_raw'] = m['n_exit_cl_raw']
                # 自检：close+去抖 on 应 = 旧 n_exit（同逻辑重算）
                if np.isfinite(old_n_exit):
                    d = abs(rec['n_exit_cl_deb'] - old_n_exit)
                    max_cl_diff = max(max_cl_diff, d)
                    n_cl_checked += 1
            n_5m += 1
        else:
            # 日线降级：highlow 无法重算（无日内 high/low），close+去抖 沿用旧值
            rec['degraded_flag'] = 'daily_degraded'
            if np.isfinite(old_n_exit):
                rec['n_exit_cl_deb'] = old_n_exit
            n_daily += 1

        out_rows.append(rec)
        if (idx + 1) % 50 == 0:
            print(f'  ...{idx + 1}/{len(pools)}  (5m={n_5m} daily={n_daily})  {time.time()-t0:.0f}s', flush=True)

    fieldnames = ['chain', 'address', 'method_used', 'is_stable', 'sigma_bucket',
                  'bar_count_30d', 'n_exit_old', 'n_exit_hl_deb', 'n_exit_hl_raw',
                  'n_exit_cl_deb', 'n_exit_cl_raw', 'degraded_flag']
    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in out_rows:
            w.writerow({k: ('' if (isinstance(r.get(k), float) and np.isnan(r.get(k))) else r.get(k))
                        for k in fieldnames})
    print(f'[recalc] 逐池表 {len(out_rows)} 行 -> {OUT_CSV}  (5m={n_5m} daily={n_daily}, {time.time()-t0:.0f}s)')
    print(f'[selfcheck] close+去抖 vs 旧 n_exit：checked={n_cl_checked} 最大差异={max_cl_diff:.6f}（应=0）')

    # ---- 汇总 JSON ----
    def stat(col, subset):
        vals = [fin(r.get(col)) for r in subset]
        vals = [v for v in vals if np.isfinite(v)]
        return dict(median=med(vals), mean=float(np.mean(vals)) if vals else np.nan, n=len(vals))

    stable = [r for r in out_rows if r.get('is_stable') == '1']
    stable_5m = [r for r in stable if r.get('method_used') == '5m']
    summary = {
        'T0': T0, 'WIN_days': 30, 'MAIN_DELTA': MAIN, 'MIN_BARS_30D': MIN_BARS_30D,
        'n_total': len(out_rows), 'n_5m': n_5m, 'n_daily': n_daily,
        'n_stable': len(stable), 'n_stable_5m': len(stable_5m),
    }
    for grp, subset in [('all', out_rows), ('stable', stable), ('stable_5m', stable_5m)]:
        summary[f'stats_{grp}'] = dict(
            n_exit_old=stat('n_exit_old', subset),
            n_exit_hl_deb=stat('n_exit_hl_deb', subset),
            n_exit_hl_raw=stat('n_exit_hl_raw', subset),
            n_exit_cl_deb=stat('n_exit_cl_deb', subset),
            n_exit_cl_raw=stat('n_exit_cl_raw', subset))
    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    # ---- 控制台自检 ----
    print('\n' + '=' * 90)
    print('自检（stable 组 n_exit 中位，旧 vs 4 口径）')
    print('=' * 90)
    for grp in ['stable', 'stable_5m', 'all']:
        s = summary[f'stats_{grp}']
        print(f'  [{grp}] n={s["n_exit_old"]["n"]}  旧close={s["n_exit_old"]["median"]:.1f}  '
              f'hl_deb={s["n_exit_hl_deb"]["median"]:.1f}  hl_raw={s["n_exit_hl_raw"]["median"]:.1f}  '
              f'cl_deb={s["n_exit_cl_deb"]["median"]:.1f}  cl_raw={s["n_exit_cl_raw"]["median"]:.1f}')
    print(f'\nsaved -> {OUT_CSV}\n         {OUT_JSON}')


if __name__ == '__main__':
    main()
