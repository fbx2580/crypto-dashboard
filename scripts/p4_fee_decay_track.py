#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 · 费率衰减 · 落地重算（三重风险补计提第 3 项，最后一项）
================================================================
预注册规则（写死在脚本头，跑之前定死，跑完不改）：
  1. 有效费率定义：单池「日级有效费率(fee tier)」= fees_usd / volume_usd；
     单池「日级费用收益率(yield)」= fees_usd / tvl_usd；单池「日级换手(turnover)」= volume_usd / tvl_usd。
     三者同时算，用恒等式 yield = fee_tier × turnover 分解衰减来源。
  2. 腰斩判定阈值：persistence_ratio = Σ(fees/tvl over 30d窗口) / (y_full_daily × 30)。
     Σ(fees/tvl) = fee_frac / (ε(Δ)×CAPTURE(Δ))（与 realized_return 严格同式）；
     y_full_daily = 选池时点 in-sample 中位日费用收益率。
     「腰斩池」= fee_frac>0（窗口内有正 fee 且 TVL 非 NULL）且 ratio ≤ 0.5。
     —— 复现口径：fee-positive 窗口内 ratio 中位应≈0.82、均值≈1.14、ratio≤0.5 占比≈28%。
  3. 衰减后 fee_frac：腰斩池 fee_frac_decayed = fee_frac × decay_factor，其余池不变。
     decay_factor 三档：乐观=0.75 / 中性=0.50（Claude 终审 CAPTURE 折半字面）/ 悲观=0.25。
     另加一档「极端悲观」：对所有 ratio<1.0 的池（≈半数）统一折半，测衰减扩散的上限。
  4. 收益口径（与 p4_oos_correction.py 完全一致）：
     corrected_net = fee_frac×pin − il_frac/κ − gas_frac − slippage_frac，
     pin=实现窗口内日线 close 落在 [P0(1−Δ),P0(1+Δ)] 占比，κ=1.13。
     等权中位 = 23 个真 OOS 窗口（剔除窗口 23）各自 mean(corrected_net) 的中位数。
  5. 三档净收益区间：以 +23.50%（参考基准）为起点，套 decay_factor∈{0.75,0.5,0.25}
     重算等权中位，输出乐观/中性/悲观三档，禁单点。
     同时报「无衰减反事实」（fee-positive 池用持续费率 y_full×30、TVL-null 池保持 0）
     以标定已实现衰减的量级。

数据源（只读，不写生产 p4_oos_correction.py）：
  - data/p4_oos_walkforward_results.csv（321 行 pool-window 组件）
  - data/research.db pool_daily（fees_usd / volume_usd / tvl_usd / close，算 pin 与有效费率）
  - scripts/p4_oos_freeze_rule.json（κ 冻结常数）

产出：
  - /root/.openclaw/workspace-quant/memory/quant-research/P4-费率衰减-落地重算-2026-09-06.md（主报告）
  - data/p4_fee_decay_track.json（机器可读）
"""
import csv
import json
import math
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'
FREEZE_JSON = f'{BASE}/scripts/p4_oos_freeze_rule.json'
RESULTS_CSV = f'{BASE}/data/p4_oos_walkforward_results.csv'
DB = f'{BASE}/data/research.db'
OUT_JSON = f'{BASE}/data/p4_fee_decay_track.json'
OUT_REPORT = '/root/.openclaw/workspace-quant/memory/quant-research/P4-费率衰减-落地重算-2026-09-06.md'

DAY = 86400
WINDOW_DAYS = 30
EXCLUDED_WINDOWS = {23}
CAPTURE = {0.005: 0.18, 0.01: 0.45, 0.02: 0.63, 0.05: 1.00}
KAPPA = 1.13


def fin(v):
    if v is None or v == '':
        return np.nan
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def epsilon(d):
    pa, pb = 1.0 - d, 1.0 + d
    denom = 2.0 - 1.0 / math.sqrt(pb) - math.sqrt(pa)
    return 2.0 / denom if denom > 0 else np.nan


def utc_str(ts):
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime('%Y-%m-%d')


def pct(v):
    return f"{v*100:+.2f}%" if np.isfinite(v) else 'NA'


def med(a):
    a = [x for x in a if np.isfinite(x)]
    return float(np.median(a)) if a else np.nan


class DailyClose:
    def __init__(self, con, cut):
        self.con = con
        self.cut = cut
        self.cache = {}

    def get(self, chain, addr):
        key = (chain, addr)
        if key in self.cache:
            return self.cache[key]
        cur = self.con.execute(
            'SELECT date, close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<? ORDER BY date ASC',
            (chain, addr, self.cut))
        recs = cur.fetchall()
        d = np.array([x[0] for x in recs], dtype=np.int64)
        c = np.array([x[1] for x in recs], dtype=float)
        self.cache[key] = (d, c)
        return d, c


def pin_realized(dates, close, sel_ts, delta, window_days=30):
    m = (dates >= sel_ts) & (dates < sel_ts + window_days * DAY)
    cw = close[m]
    cw = cw[np.isfinite(cw) & (cw > 0)]
    if len(cw) < 2:
        return np.nan
    P0 = cw[0]
    lo, hi = P0 * (1.0 - delta), P0 * (1.0 + delta)
    return float(((cw >= lo) & (cw <= hi)).mean())


def stats(a):
    a = np.asarray([x for x in a if np.isfinite(x)], dtype=float)
    if len(a) == 0:
        return dict(n=0)
    return dict(n=int(len(a)), median=float(np.median(a)), mean=float(np.mean(a)),
                min=float(a.min()), max=float(a.max()),
                pos_frac=float((a > 0).mean()),
                p25=float(np.percentile(a, 25)), p75=float(np.percentile(a, 75)))


def main():
    rule = json.load(open(FREEZE_JSON))
    kappa = float(rule['cost_model_frozen'].get('il_calib_kappa_frozen', KAPPA))
    cut = int(rule['_meta']['cut_point_ts'])
    con = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
    dclose = DailyClose(con, cut)

    rows = list(csv.DictReader(open(RESULTS_CSV)))

    win_ref = defaultdict(list)        # 参考基准
    win_nodecay = defaultdict(list)    # 无衰减反事实
    win_decay = {f: defaultdict(list) for f in (0.75, 0.5, 0.25)}
    win_pess = defaultdict(list)       # 极端悲观

    halved_idx = []
    ratio_recs = []

    for i, r in enumerate(rows):
        wi = int(r['window_idx'])
        fee = fin(r['fee_frac'])
        il = fin(r['il_frac'])
        gas = fin(r['gas_frac'])
        slp = fin(r['slippage_frac'])
        rn = fin(r['realized_net'])
        yf = fin(r['y_full_daily'])
        odp = fin(r['optimal_delta_pct'])
        if not np.isfinite(rn):
            continue

        delta = odp / 100.0
        if not np.isfinite(delta):
            delta = 0.01
        d = round(delta, 3)
        if d not in CAPTURE:
            d = 0.01
        eps = epsilon(d)
        cap = CAPTURE[d]

        dates, close = dclose.get(r['chain'], r['address'])
        pin = pin_realized(dates, close, int(r['selection_ts']), delta)
        if not np.isfinite(pin):
            continue

        il_c = il / kappa
        rn_c = fee * pin - il_c - gas - slp
        win_ref[wi].append(rn_c)

        fee_pos = np.isfinite(fee) and fee > 0
        if np.isfinite(yf) and yf > 0 and np.isfinite(eps) and np.isfinite(cap):
            if fee_pos:
                sum_ftvl = fee / (eps * cap)
                ratio = sum_ftvl / (yf * 30.0)
                ratio_recs.append(dict(ratio=ratio, wi=wi, idx=i))
                if ratio <= 0.5:
                    halved_idx.append(i)
                # 无衰减反事实：fee-positive 用持续费率
                rn_nd = (eps * cap * yf * 30.0) * pin - il_c - gas - slp
                win_nodecay[wi].append(rn_nd)
            else:
                # TVL-null 池：无衰减反事实仍按 0（无 TVL 可度量）
                win_nodecay[wi].append(0.0 - il_c - gas - slp)

        # 衰减平行轨道（腰斩池 fee 打折）
        halved = i in halved_idx
        for f, dct in win_decay.items():
            fee_d = fee * f if halved else fee
            dct[wi].append(fee_d * pin - il_c - gas - slp)

        # 极端悲观：ratio<1.0 池统一折半
        if fee_pos and np.isfinite(yf) and yf > 0:
            ratio = (fee / (eps * cap)) / (yf * 30.0)
            f_mult = 0.5 if ratio < 1.0 else 1.0
            win_pess[wi].append(fee * f_mult * pin - il_c - gas - slp)
        else:
            win_pess[wi].append(rn_c)

    # ---- 复现 28% 口径 ----
    ratios = np.array([x['ratio'] for x in ratio_recs])
    n_fee_pos = len(ratios)
    frac_le05 = float((ratios <= 0.5).mean()) if n_fee_pos else np.nan
    n_halved = int((ratios <= 0.5).sum())
    n_zero_fee = int(sum(1 for r in rows if fin(r['fee_frac']) == 0.0 and np.isfinite(fin(r['realized_net']))))
    n_nan = int(sum(1 for r in rows if not np.isfinite(fin(r['realized_net']))))

    # ---- 有效费率反推（fee_tier / turnover 分解） ----
    def pool_profiles(row_idxs):
        rows_sel = [rows[i] for i in row_idxs]
        out = []
        for r in rows_sel:
            chain, addr, ts = r['chain'], r['address'], int(r['selection_ts'])
            cur = con.execute(
                'SELECT fees_usd, volume_usd, tvl_usd FROM pool_daily '
                'WHERE chain=? AND canonical_address=? AND date<?',
                (chain, addr, ts))
            ins = cur.fetchall()
            cur = con.execute(
                'SELECT fees_usd, volume_usd, tvl_usd FROM pool_daily '
                'WHERE chain=? AND canonical_address=? AND date>=? AND date<?',
                (chain, addr, ts, ts + 30 * DAY))
            win = cur.fetchall()

            def agg(recs, key):
                a = []
                for f, v, t in recs:
                    if key == 'fov' and v and v > 0 and f is not None and f >= 0:
                        a.append(f / v)
                    elif key == 'vot' and t and t > 0 and v is not None and v >= 0:
                        a.append(v / t)
                    elif key == 'fot' and t and t > 0 and f is not None and f >= 0:
                        a.append(f / t)
                return float(np.median(a)) if a else np.nan

            out.append(dict(chain=chain, addr=addr,
                            fov_ins=agg(ins, 'fov'), fov_win=agg(win, 'fov'),
                            vot_ins=agg(ins, 'vot'), vot_win=agg(win, 'vot'),
                            fot_ins=agg(ins, 'fot'), fot_win=agg(win, 'fot')))
        return out

    def prof_summary(prof):
        def ratio_med(a, b):
            rr = [x / y for x, y in zip(a, b) if np.isfinite(x) and np.isfinite(y) and y > 0]
            return float(np.median(rr)) if rr else np.nan
        keys = ['fov', 'vot', 'fot']
        return dict(
            n=len(prof),
            **{f'{k}_ins_med': med([p[f'{k}_ins'] for p in prof]) for k in keys},
            **{f'{k}_win_med': med([p[f'{k}_win'] for p in prof]) for k in keys},
            **{f'{k}_ratio_med': ratio_med([p[f'{k}_win'] for p in prof], [p[f'{k}_ins'] for p in prof]) for k in keys})

    ps_halved = prof_summary(pool_profiles(halved_idx))
    ps_nonhalved = prof_summary(pool_profiles([x['idx'] for x in ratio_recs if x['ratio'] > 0.5]))

    # ---- 三档净收益（23 真 OOS 等权中位） ----
    oos_w = sorted(set(win_ref) - EXCLUDED_WINDOWS)

    def window_medians(wd):
        return np.array([np.mean(wd[w]) for w in oos_w if len(wd[w]) > 0])

    eq_ref = window_medians(win_ref)
    s_ref = stats(eq_ref)
    s_nodecay = stats(window_medians(win_nodecay))
    decay_medians = {f: float(np.median(window_medians(dct))) for f, dct in win_decay.items()}
    pess_median = float(np.median(window_medians(win_pess)))

    base_median = s_ref['median']

    # ---- 打印 + 落盘 ----
    print('=' * 80)
    print('P4 费率衰减 落地重算')
    print('=' * 80)
    print('[1] 复现 28% 腰斩口径：')
    print(f'    fee-positive 窗口 n={n_fee_pos} | ratio 中位={np.median(ratios):.3f} 均值={np.mean(ratios):.3f}')
    print(f'    ratio<=0.5 占比={frac_le05*100:.1f}% (n={n_halved})  ← 目标≈28%')
    print(f'    零 fee 窗口(TVL NULL, finite rn) n={n_zero_fee} | NaN n={n_nan} | 总行={len(rows)}')
    print('[2] 有效费率反推（median 比值 window/in-sample）：')
    for name, ps in (('腰斩池', ps_halved), ('非腰斩池', ps_nonhalved)):
        print(f'    {name} n={ps["n"]}:')
        print(f'      fee_tier(fees/vol)  in={ps["fov_ins_med"]*100:.4f}% win={ps["fov_win_med"]*100:.4f}% 比值={ps["fov_ratio_med"]:.3f}')
        print(f'      turnover(vol/tvl)   in={ps["vot_ins_med"]:.4f} win={ps["vot_win_med"]:.4f} 比值={ps["vot_ratio_med"]:.3f}')
        print(f'      yield(fees/tvl)     in={ps["fot_ins_med"]*100:.4f}% win={ps["fot_win_med"]*100:.4f}% 比值={ps["fot_ratio_med"]:.3f}')
    print('[3] 三档净收益（23 真 OOS 等权中位）：')
    print(f'    参考基准(修正后)        = {pct(base_median)}')
    print(f'    无衰减反事实            = {pct(s_nodecay["median"])}')
    print(f'    衰减因子 0.75(乐观)     = {pct(decay_medians[0.75])}')
    print(f'    衰减因子 0.50(中性)     = {pct(decay_medians[0.5])}')
    print(f'    衰减因子 0.25(悲观)     = {pct(decay_medians[0.25])}')
    print(f'    极端悲观(ratio<1全折半) = {pct(pess_median)}')

    out = dict(
        generated=datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC'),
        caliber='equal_weight_median_23oos', kappa=kappa,
        reproduce_28pct=dict(
            n_fee_positive=n_fee_pos,
            ratio_median=float(np.median(ratios)), ratio_mean=float(np.mean(ratios)),
            frac_le_0p5=float(frac_le05), n_halved=n_halved,
            n_zero_fee_tvl_null=n_zero_fee, n_nan=n_nan, n_rows=len(rows)),
        effective_fee_rate=dict(halved=ps_halved, non_halved=ps_nonhalved),
        net_return=dict(
            reference=dict(stats=s_ref, median_pct=base_median * 100),
            no_decay_counterfactual=dict(stats=s_nodecay, median_pct=s_nodecay['median'] * 100),
            decayed=dict(optimistic_0p75=decay_medians[0.75],
                         neutral_0p50=decay_medians[0.5],
                         pessimistic_0p25=decay_medians[0.25]),
            extreme_pessimistic=pess_median),
    )
    with open(OUT_JSON, 'w') as f:
        json.dump(out, f, ensure_ascii=False, indent=1, default=str)

    print(f'已落盘：{OUT_JSON}')
    con.close()
    return out


if __name__ == '__main__':
    main()
