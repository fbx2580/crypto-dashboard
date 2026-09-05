#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 批次2 · 样本外 walk-forward 主循环（后台长跑）
================================================================
滚动窗口：切窗 → point-in-time 重算 → 冻结规则选池 → 冻结仓位 → 测下一 30 天实现收益
→ 汇总分布 + 判定（判定在 p4_oos_summary.py）。

窗口调度（非重叠 30 天，从 cut_point 向前回溯）：
  S_k = cut_point - (N - k) * 30d   （selection origin，k=0..N-1）
  特征用 < S_k 数据；实现收益测 [S_k, S_k+30d]。
  最后窗口 S_{N-1} = cut_point - 30d，测收益 [cut_point-30d, cut_point]，严格早于调参段起点。

用法：
  全量 24 窗口：  python3 p4_oos_walkforward.py
  44 窗口：       python3 p4_oos_walkforward.py --windows 44
  冒烟（1 窗×前 N 池）： python3 p4_oos_walkforward.py --windows 1 --max-pools 20
"""
import argparse
import csv
import json
import math
import sys
import time
from datetime import datetime, timezone

import numpy as np

from p4_oos_point_in_time_features import (
    CUT_POINT_TS, DAY, WINDOW_DAYS, BAR_MIN_5M, CROSS_CHAIN_ADDR,
    load_5m, load_daily, sigma_30m_despike, sigma_daily_long, sigma_bucket_of,
    y_full_pit, tvl_latest_pit, daily_health_pit, is_main_pit,
    pin_exit_30d, optimal_net_pit, realized_return, position_upper_bound, DELTAS,
    CAPITAL,
)

BASE = '/root/.openclaw/workspace/crypto-dashboard'
FREEZE_JSON = f'{BASE}/scripts/p4_oos_freeze_rule.json'
CAND_CSV = f'{BASE}/data/layer2_candidates.csv'
DEFI_DB = f'{BASE}/data/defi.db'
OUT_CSV = f'{BASE}/data/p4_oos_walkforward_results.csv'
OUT_WINDOWS_JSON = f'{BASE}/data/p4_oos_walkforward_windows.json'
OUT_SUMMARY_JSON = f'{BASE}/data/p4_oos_walkforward_summary.json'

# 筛选阈值（冻结，从 JSON 读；此处仅作 fallback 常量，实际以 JSON 为准）
RETAIL_MIN = 30
SMALL_POOL_TVL_MIN = 200_000.0
SIG_SCORE = {'<50%': 1.0, '50-100%': 0.75, '100-200%': 0.5, '>=200%': 0.25}


def utc_str(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime('%Y-%m-%d')


def fin(v):
    if v is None:
        return np.nan
    if isinstance(v, str):
        v = v.strip()
        if v == '':
            return np.nan
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def log(msg):
    print(msg, flush=True)


# ---- 打分（对齐 g9 的 screen_score） ----
def tvl_score(tvl):
    if not np.isfinite(tvl):
        return 0.0
    if tvl >= 1e7:
        return 1.0
    if tvl >= 1e6:
        return 0.7
    if tvl >= SMALL_POOL_TVL_MIN:
        return 0.4
    return 0.2


def retail_score(ua):
    if ua is None or not np.isfinite(ua):
        return 0.0
    if ua >= 1000:
        return 1.0
    if ua >= 300:
        return 0.7
    if ua >= 100:
        return 0.5
    if ua >= RETAIL_MIN:
        return 0.3
    return 0.0


def net_score(optimal_net):
    if not np.isfinite(optimal_net):
        return 0.5
    if optimal_net >= 0.05:
        return 1.0
    if optimal_net >= 0.0:
        return 0.7
    if optimal_net >= -0.1:
        return 0.4
    return 0.1


def screen_score_calc(sigma_bucket, tvl, ua, optimal_net):
    return (0.25 * SIG_SCORE.get(sigma_bucket, 0.5)
            + 0.25 * tvl_score(tvl)
            + 0.25 * retail_score(ua)
            + 0.25 * net_score(optimal_net)) * 100.0


def load_defi_pools():
    import sqlite3
    con = sqlite3.connect(f'file:{DEFI_DB}?mode=ro', uri=True)
    cur = con.cursor()
    cur.execute('''
        SELECT pool_address, network, unique_addresses FROM (
          SELECT pool_address, network, unique_addresses, snapshot_ts,
                 ROW_NUMBER() OVER (PARTITION BY pool_address ORDER BY snapshot_ts DESC) rn
          FROM defi_pools
        ) WHERE rn=1
    ''')
    netmap = {'ethereum': 'eth', 'bsc': 'bsc'}
    out = {}
    for pa, net, ua in cur.fetchall():
        ch = netmap.get(net)
        if ch is None:
            continue
        out[(ch, pa.lower())] = ua
    con.close()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--windows', type=int, default=None)
    ap.add_argument('--max-pools', type=int, default=None)
    args = ap.parse_args()

    rule = json.load(open(FREEZE_JSON))
    N = args.windows or rule['schedule']['num_windows_default']
    N = max(1, min(N, rule['schedule']['num_windows_max']))
    sel = rule['selection_rule']
    tvl_min = sel['tvl_used_min_usd']
    on_abs_max = sel['optimal_net_abs_max']
    on_min = sel['optimal_net_min']
    ss_min = sel['screen_score_min']
    sigma_buckets = set(sel['sigma_buckets_allowed'])

    candidates = list(csv.DictReader(open(CAND_CSV)))
    if args.max_pools:
        candidates = candidates[:args.max_pools]
        log(f"== SMOKE MODE: windows={N} max_pools={len(candidates)} ==")

    dp_ua = load_defi_pools()
    log(f"P4-OOS-WALKFORWARD START | N_windows={N} | N_candidates={len(candidates)} | "
        f"cut_point={utc_str(CUT_POINT_TS)} | capital=${CAPITAL:.0f}")
    log(f"  frozen: sigma_buckets={sorted(sigma_buckets)} tvl_min=${tvl_min:,.0f} "
        f"|on|<={on_abs_max} on>{on_min} screen_score>={ss_min} is_stable=1")

    # 窗口调度
    win_start = [CUT_POINT_TS - (N - k) * WINDOW_DAYS * DAY for k in range(N)]

    # 结果缓冲（逐窗写盘）
    fieldnames = ['window_idx', 'selection_ts', 'chain', 'address', 'protocol',
                  'sigma_pct', 'sigma_bucket', 'is_main', 'is_stable', 'tvl_used',
                  'y_full_daily', 'optimal_net', 'optimal_delta_pct', 'screen_score',
                  'position_frac', 'realized_net', 'fee_frac', 'il_frac', 'gas_frac',
                  'slippage_frac', 'n_exit', 'k_end', 'n_days']
    csvf = open(OUT_CSV, 'w', newline='')
    writer = csv.DictWriter(csvf, fieldnames=fieldnames)
    writer.writeheader()
    csvf.flush()

    windows_out = []
    all_selected = []

    t0 = time.time()
    for k in range(N):
        S_k = win_start[k]
        log(f"[WINDOW {k+1}/{N}] selection_ts={utc_str(S_k)} ({S_k}) scan start")
        selected = []
        n_scanned = 0
        for i, r in enumerate(candidates):
            chain = r['chain']
            addr = r['address'].lower()
            proto = r.get('protocol', '')
            cross = (addr == CROSS_CHAIN_ADDR)

            ts5, c5 = load_5m(chain, addr)
            dates, close, fees, tvl = load_daily(chain, addr)

            # ---- σ point-in-time ----
            sig30, bar5m = (np.nan, 0)
            if not cross and ts5 is not None:
                sig30, bar5m = sigma_30m_despike(ts5, c5, S_k)
            sigdl = sigma_daily_long(dates, close, S_k)
            method = 'daily' if (cross or bar5m < BAR_MIN_5M) else '30m_despike'
            sigma = sig30 if (method == '30m_despike' and np.isfinite(sig30)) else sigdl
            sigma_pct = sigma * 100.0 if np.isfinite(sigma) else np.nan
            bucket = sigma_bucket_of(sigma)

            # ---- fee / tvl / health point-in-time ----
            yf, n_fee = y_full_pit(dates, fees, tvl, S_k)
            tvl_u = tvl_latest_pit(dates, tvl, S_k)
            tvl_null_rate, n_fee_tvl = daily_health_pit(dates, fees, tvl, S_k)
            is_main = is_main_pit(method, tvl_null_rate, n_fee_tvl)
            is_stable = 1 if (is_main == 1 and np.isfinite(sigma) and sigma < 1.0) else 0

            # ---- pin / n_exit point-in-time ----
            pin = {}; nx = {}
            if not cross and ts5 is not None:
                for kk, dd in DELTAS:
                    p, n = pin_exit_30d(ts5, c5, S_k, dd)
                    pin[kk] = p; nx[kk] = n

            # ---- optimal_net point-in-time（σ0 用 sigma 近似） ----
            on, odp, nets = optimal_net_pit(yf, sigma, bucket, pin, nx, chain)

            # ---- 冻结选池规则 ----
            ua = dp_ua.get((chain, addr))
            ss = screen_score_calc(bucket, tvl_u, ua, on) if bucket in sigma_buckets else np.nan
            net_anomaly = bool(np.isfinite(on) and abs(on) > on_abs_max)

            pass_rule = (
                bucket in sigma_buckets
                and is_stable == 1
                and np.isfinite(tvl_u) and tvl_u >= tvl_min
                and np.isfinite(on) and abs(on) <= on_abs_max and on > on_min
                and np.isfinite(ss) and ss >= ss_min
            )

            n_scanned += 1
            if (i + 1) % 25 == 0:
                log(f"[WINDOW {k+1}/{N}] scanned {i+1}/{len(candidates)} pools "
                    f"(selected so far: {len(selected)})")

            if not pass_rule:
                continue

            # ---- 冻结仓位 ----
            pos_frac = position_upper_bound(on, sigma_pct, net_anomaly=net_anomaly)

            # ---- 实现收益（下一 30 天） ----
            rr = realized_return(dates, close, fees, tvl, S_k, odp / 100.0 if np.isfinite(odp) else 0.01,
                                 bucket, chain)

            rec = dict(window_idx=k, selection_ts=S_k, chain=chain, address=addr,
                       protocol=proto, sigma_pct=sigma_pct, sigma_bucket=bucket,
                       is_main=is_main, is_stable=is_stable, tvl_used=tvl_u,
                       y_full_daily=yf, optimal_net=on, optimal_delta_pct=odp,
                       screen_score=ss, position_frac=pos_frac,
                       realized_net=rr['realized_net'], fee_frac=rr['fee_frac'],
                       il_frac=rr['il_frac'], gas_frac=rr['gas_frac'],
                       slippage_frac=rr['slippage_frac'], n_exit=rr['n_exit'],
                       k_end=rr['k_end'], n_days=rr['n_days'])
            writer.writerow({k: ('' if (isinstance(v, float) and not np.isfinite(v)) else v)
                             for k, v in rec.items()})
            csvf.flush()
            selected.append(rec)
            all_selected.append(rec)

        # ---- 窗口汇总 ----
        eq = np.nan
        pw = np.nan
        reals = [x['realized_net'] for x in selected if np.isfinite(x['realized_net'])]
        if reals:
            eq = float(np.mean(reals))
        posr = [(x['position_frac'], x['realized_net']) for x in selected
                if np.isfinite(x['position_frac']) and np.isfinite(x['realized_net'])]
        if posr and sum(p for p, _ in posr) > 0:
            pw = float(sum(p * r for p, r in posr) / sum(p for p, _ in posr))
        wsum = dict(window_idx=k, selection_ts=S_k, selection_date=utc_str(S_k),
                    n_scanned=n_scanned, n_selected=len(selected),
                    equal_weight_return=eq, position_weighted_return=pw,
                    selected_pools=[dict(chain=x['chain'], address=x['address'],
                                         sigma_bucket=x['sigma_bucket'],
                                         optimal_net=x['optimal_net'],
                                         position_frac=x['position_frac'],
                                         realized_net=x['realized_net']) for x in selected])
        windows_out.append(wsum)
        with open(OUT_WINDOWS_JSON, 'w') as f:
            json.dump(windows_out, f, ensure_ascii=False, indent=1, default=str)
        log(f"[WINDOW {k+1}/{N}] DONE n_scanned={n_scanned} n_selected={len(selected)} "
            f"eq_ret={eq*100:+.2f}% pw_ret={pw*100:+.2f}% "
            f"(elapsed {time.time()-t0:.0f}s)")

    # ---- 最终汇总（判定细节由 p4_oos_summary.py 产出） ----
    eqs = [w['equal_weight_return'] for w in windows_out if np.isfinite(w['equal_weight_return'])]
    pws = [w['position_weighted_return'] for w in windows_out if np.isfinite(w['position_weighted_return'])]
    summary = dict(
        title='P4 批次2 walk-forward 原始结果',
        N_windows=N, N_candidates=len(candidates),
        cut_point_ts=CUT_POINT_TS, cut_point_utc=utc_str(CUT_POINT_TS),
        windows=windows_out,
        n_windows_with_selection=int(sum(1 for w in windows_out if w['n_selected'] > 0)),
        equal_weight_returns=eqs,
        position_weighted_returns=pws,
    )
    with open(OUT_SUMMARY_JSON, 'w') as f:
        json.dump(summary, f, ensure_ascii=False, indent=1, default=str)

    csvf.close()
    log(f"P4-OOS-WALKFORWARD DONE | total_pool_selections={len(all_selected)} | "
        f"n_windows_with_selection={summary['n_windows_with_selection']}/{N} | "
        f"elapsed {time.time()-t0:.0f}s")
    log(f"  results_csv={OUT_CSV}")
    log(f"  windows_json={OUT_WINDOWS_JSON}")
    log(f"  summary_json={OUT_SUMMARY_JSON}")
    log("  下一步：python3 scripts/p4_oos_summary.py 生成判定报告")


if __name__ == '__main__':
    main()
