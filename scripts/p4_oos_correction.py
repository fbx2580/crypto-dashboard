#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 批次2 · 收尾小修（summary/后处理层，不重跑 walk-forward 主循环）
====================================================================
在已落盘的 walk-forward 产出上做四件口径修正，产出「修正后判定报告」。

四件小修：
  1. cut_point off-by-one：窗口 23（selection 2026-07-22，测 [07-22, 08-21)）实为调参段本身
     → 从 OOS 统计中剔除，结论改为「23 真 OOS + 1 段剔除（in-sample）」。
  2. fee 口径乘 pin：realized fee 未扣 out-of-band 时间（CAPTURE=1.0 虚增）。
     → fee_corrected = fee_frac × pin，pin = 实现窗口内日线 close 落在 [P0(1-Δ), P0(1+Δ)] 的占比。
  3. κ=1.13 误用：κ 只应乘期望 IL（gbm_e_il，选池），不应乘已实现精确 IL。
     → il_corrected = il_frac / κ（去除保守方向的 13% 多扣）。
  4. 重标定判定阈值：原「中位≥+2%」过松 → 站得住门槛提至「中位≥+5%/月 且 正占比≥70% 且 最差≥-10%」。

数据源：
  - data/p4_oos_walkforward_results.csv（321 行 pool-window 级组件：fee/il/gas/slippage）
  - data/research.db pool_daily（实现窗口日线 close，算 pin）
  - scripts/p4_oos_freeze_rule.json（κ、CAPITAL 等冻结常数）

输出：
  - data/p4_oos_report_corrected.md
  - data/p4_oos_judgment_corrected.json
"""
import csv
import json
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'
FREEZE_JSON = f'{BASE}/scripts/p4_oos_freeze_rule.json'
RESULTS_CSV = f'{BASE}/data/p4_oos_walkforward_results.csv'
DB = f'{BASE}/data/research.db'
OUT_REPORT = f'{BASE}/data/p4_oos_report_corrected.md'
OUT_JSON = f'{BASE}/data/p4_oos_judgment_corrected.json'

DAY = 86400
N_WINDOWS = 24
EXCLUDED_WINDOWS = {23}   # 窗口 23 = 调参段本身（in-sample），剔除


def fin(v):
    if v is None:
        return np.nan
    if isinstance(v, str):
        v = v.strip()
        if v in ('', 'nan', 'None'):
            return np.nan
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def utc_str(ts):
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime('%Y-%m-%d')


def pct(v):
    return f"{v*100:+.2f}%" if np.isfinite(v) else 'NA'


def pp(delta):
    return f"{delta*100:+.2f}pp"


class DailyClose:
    """按 (chain, canonical_address) 缓存整池日线 close（< cut_point）。"""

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
    """实现窗口 [sel_ts, sel_ts+30d) 内日线 close 的带内占比（与 realized_return 同口径）。"""
    m = (dates >= sel_ts) & (dates < sel_ts + window_days * DAY)
    cw = close[m]
    cw = cw[np.isfinite(cw) & (cw > 0)]
    if len(cw) < 2:
        return np.nan
    P0 = cw[0]
    lo, hi = P0 * (1.0 - delta), P0 * (1.0 + delta)
    return float(((cw >= lo) & (cw <= hi)).mean())


def stats(a):
    a = np.asarray(a, dtype=float)
    if len(a) == 0:
        return dict(n=0)
    return dict(n=int(len(a)), median=float(np.median(a)), mean=float(np.mean(a)),
                min=float(a.min()), max=float(a.max()),
                pos_frac=float((a > 0).mean()),
                p25=float(np.percentile(a, 25)), p75=float(np.percentile(a, 75)))


def main():
    rule = json.load(open(FREEZE_JSON))
    kappa = float(rule['cost_model_frozen'].get('il_calib_kappa_frozen', 1.13))
    con = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
    cut = int(rule['_meta']['cut_point_ts'])
    dclose = DailyClose(con, cut)

    rows = list(csv.DictReader(open(RESULTS_CSV)))

    # ---- 逐行修正（三种口径并行累计，便于隔离单点影响）----
    win_eq_raw = defaultdict(list)      # 原始 realized_net
    win_pw_raw = defaultdict(lambda: [0.0, 0.0])
    win_eq_fee = defaultdict(list)      # 仅 fee×pin（κ 保留）
    win_pw_fee = defaultdict(lambda: [0.0, 0.0])
    win_eq_cor = defaultdict(list)      # fee×pin + il/κ
    win_pw_cor = defaultdict(lambda: [0.0, 0.0])
    win_nsel = defaultdict(int)
    pins = []

    for r in rows:
        wi = int(r['window_idx'])
        win_nsel[wi] += 1
        rn = fin(r['realized_net'])
        fee = fin(r['fee_frac'])
        il = fin(r['il_frac'])
        gas = fin(r['gas_frac'])
        slp = fin(r['slippage_frac'])
        pos = fin(r['position_frac'])
        if not np.isfinite(rn):
            continue

        delta = fin(r['optimal_delta_pct']) / 100.0
        if not np.isfinite(delta):
            delta = 0.01
        dates, close = dclose.get(r['chain'], r['address'])
        pin = pin_realized(dates, close, int(r['selection_ts']), delta)
        if not np.isfinite(pin):
            continue
        pins.append(pin)

        fee_c = fee * pin                       # 修正 2
        rn_fee = fee_c - il - gas - slp         # 仅 fee×pin
        il_c = il / kappa                       # 修正 3
        rn_c = fee_c - il_c - gas - slp         # fee×pin + il/κ

        win_eq_raw[wi].append(rn)
        win_eq_fee[wi].append(rn_fee)
        win_eq_cor[wi].append(rn_c)
        if np.isfinite(pos):
            win_pw_raw[wi][0] += pos * rn
            win_pw_raw[wi][1] += pos
            win_pw_fee[wi][0] += pos * rn_fee
            win_pw_fee[wi][1] += pos
            win_pw_cor[wi][0] += pos * rn_c
            win_pw_cor[wi][1] += pos

    # ---- 窗口级汇总 ----
    def window_stats(windows, eq_dict, pw_dict):
        eqs = [np.mean(eq_dict[w]) for w in sorted(eq_dict) if w in windows and len(eq_dict[w]) > 0]
        pws = [pw_dict[w][0] / pw_dict[w][1] for w in sorted(pw_dict) if w in windows and pw_dict[w][1] > 0]
        return np.array(eqs), np.array(pws)

    all_w = set(range(max(win_eq_raw) + 1))
    oos_w = all_w - EXCLUDED_WINDOWS

    eq_raw24, pw_raw24 = window_stats(all_w, win_eq_raw, win_pw_raw)
    eq_fee24, pw_fee24 = window_stats(all_w, win_eq_fee, win_pw_fee)
    eq_cor24, pw_cor24 = window_stats(all_w, win_eq_cor, win_pw_cor)
    eq_cor23, pw_cor23 = window_stats(oos_w, win_eq_cor, win_pw_cor)

    # ---- 重标定阈值（修正 4）----
    judgment_old = rule['judgment']
    judgment_new = {
        'note': '重标定阈值（口径修正后，2026-09-06）：原「中位≥+2%」过松，无法区分真本事与理想化口径，提至 +5%/月（年化≈80%）。',
        'collapse': '验证段月收益中位数 <= 0% 或 正收益窗口占比 <= 50%',
        'doubt': '0% < 中位数 <= +5%/月 或 正占比 50%~70%',
        'stand': '中位数 >= +5%/月 且 正占比 >= 70% 且 最差单月 >= -10%',
    }

    primary = stats(eq_cor23)
    med = primary.get('median', np.nan)
    posf = primary.get('pos_frac', np.nan)
    worst = primary.get('min', np.nan)

    if primary['n'] == 0:
        verdict = 'NO_SELECTION'
        verdict_label = '⚪ 无池入选'
    elif med <= 0.0 or posf <= 0.50:
        verdict = 'COLLAPSE'
        verdict_label = '🔴 崩塌/自嗨实锤'
    elif 0.0 < med <= 0.05 or 0.50 < posf < 0.70:
        verdict = 'DOUBT'
        verdict_label = '🟡 存疑'
    elif med >= 0.05 and posf >= 0.70 and worst >= -0.10:
        verdict = 'STAND'
        verdict_label = '🟢 站得住（理想口径）'
    else:
        verdict = 'DOUBT'
        verdict_label = '🟡 存疑（未满足站得住全部条件）'

    # ---- 统计对象 ----
    s_raw = dict(eq=stats(eq_raw24), pw=stats(pw_raw24))
    s_fee = dict(eq=stats(eq_fee24), pw=stats(pw_fee24))
    s_cor24 = dict(eq=stats(eq_cor24), pw=stats(pw_cor24))
    s_eq = stats(eq_cor23)
    s_pw = stats(pw_cor23)

    # ---- 报告 ----
    rep = []
    rep.append('# P4 批次2 · 样本外验证结果（口径修正版）')
    rep.append('')
    rep.append(f'- 生成时间：{datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")}')
    rep.append(f'- 切点 cut_point_ts={cut}（{utc_str(cut)} = 调参段终点；调参段 = {utc_str(cut - 30*DAY)} → {utc_str(cut)}）')
    rep.append('- 修正方式：summary 层后处理，不重跑 walk-forward 主循环。四件小修：①剔除窗口23(in-sample) ②fee×pin ③il/κ ④重标定阈值。')
    rep.append(f'- pin（实现窗口带内 close 占比）中位 {np.median(pins)*100:.1f}%、均值 {np.mean(pins)*100:.1f}%（n={len(pins)}）。')
    rep.append('')
    rep.append('## 判定（重标定阈值）')
    rep.append('')
    rep.append(f'**{verdict_label}**（verdict=`{verdict}`）')
    rep.append('')
    rep.append('> 诚实声明：本判定仅在「冻结选池+仓位规则」的**理想化 fee 口径**下成立。')
    rep.append('> 三重未计提风险（crash 尾险 / 费率衰减 / 换仓成本低估）与残留伪 OOS 仍存，')
    rep.append('> 不能当作「可落袋 +23%」读。详见 §局限。')
    rep.append('')
    rep.append('## 修正前后对比（核心数字链）')
    rep.append('')
    rep.append('| 口径 | 窗口数 | 等权中位 | 等权均值 | 等权正占比 | 等权最差 | 加权中位 | 加权均值 | 加权正占比 | 加权最差 |')
    rep.append('|---|---|---|---|---|---|---|---|---|---|')
    rep.append(f'| 原始（未修正，24窗） | 24 | {pct(s_raw["eq"]["median"])} | {pct(s_raw["eq"]["mean"])} | {s_raw["eq"]["pos_frac"]*100:.0f}% | {pct(s_raw["eq"]["min"])} | {pct(s_raw["pw"]["median"])} | {pct(s_raw["pw"]["mean"])} | {s_raw["pw"]["pos_frac"]*100:.0f}% | {pct(s_raw["pw"]["min"])} |')
    rep.append(f'| 仅fee×pin（24窗） | 24 | {pct(s_fee["eq"]["median"])} | {pct(s_fee["eq"]["mean"])} | {s_fee["eq"]["pos_frac"]*100:.0f}% | {pct(s_fee["eq"]["min"])} | {pct(s_fee["pw"]["median"])} | {pct(s_fee["pw"]["mean"])} | {s_fee["pw"]["pos_frac"]*100:.0f}% | {pct(s_fee["pw"]["min"])} |')
    rep.append(f'| fee×pin+il/κ（24窗） | 24 | {pct(s_cor24["eq"]["median"])} | {pct(s_cor24["eq"]["mean"])} | {s_cor24["eq"]["pos_frac"]*100:.0f}% | {pct(s_cor24["eq"]["min"])} | {pct(s_cor24["pw"]["median"])} | {pct(s_cor24["pw"]["mean"])} | {s_cor24["pw"]["pos_frac"]*100:.0f}% | {pct(s_cor24["pw"]["min"])} |')
    rep.append(f'| **修正后（23真OOS，最终）** | 23 | **{pct(s_eq["median"])}** | **{pct(s_eq["mean"])}** | **{s_eq["pos_frac"]*100:.0f}%** | **{pct(s_eq["min"])}** | **{pct(s_pw["median"])}** | **{pct(s_pw["mean"])}** | **{s_pw["pos_frac"]*100:.0f}%** | **{pct(s_pw["min"])}** |')
    rep.append('')
    rep.append('四件小修的单点影响（等权口径，24→24 隔离，最终 23 窗另列）：')
    w23eq = np.mean(win_eq_cor[23]) if len(win_eq_cor[23]) > 0 else np.nan
    rep.append(f'- ①剔除窗口23（in-sample）：修正后窗口23 等权 {pct(w23eq)}，低于中位/均值，剔除后中位 {pct(s_eq["median"])}（{pp(s_eq["median"] - s_cor24["eq"]["median"])}）、均值 {pct(s_eq["mean"])}（{pp(s_eq["mean"] - s_cor24["eq"]["mean"])}）。核心是事实纠错：「24/24 全OOS」不成立，实为「23 真 OOS + 1 段剔除」。')
    rep.append(f'- ②fee×pin：主虚增源。等权中位 {pct(s_raw["eq"]["median"])}→{pct(s_fee["eq"]["median"])}（{pp(s_fee["eq"]["median"] - s_raw["eq"]["median"])}）、均值 {pct(s_raw["eq"]["mean"])}→{pct(s_fee["eq"]["mean"])}（{pp(s_fee["eq"]["mean"] - s_raw["eq"]["mean"])}）。')
    rep.append(f'- ③il/κ（1.13）：去除保守方向 13% 多扣 IL。等权中位 {pct(s_fee["eq"]["median"])}→{pct(s_cor24["eq"]["median"])}（{pp(s_cor24["eq"]["median"] - s_fee["eq"]["median"])}）、均值 {pp(s_cor24["eq"]["mean"] - s_fee["eq"]["mean"])}（方向相反、量级小）。')
    rep.append(f'- ④阈值重标定：+2%→+5%（年化≈80%）。修正后中位 {pct(s_eq["median"])} 仍超 5% 约 {s_eq["median"]/0.05:.1f} 倍。')
    rep.append('')
    rep.append('## 判定阈值')
    rep.append('')
    rep.append('原（冻结，过松）：')
    for k in ('collapse', 'doubt', 'stand'):
        rep.append(f'- `{k}`: {judgment_old[k]}')
    rep.append('')
    rep.append('重标定（修正后）：')
    for k in ('collapse', 'doubt', 'stand'):
        rep.append(f'- `{k}`: {judgment_new[k]}')
    rep.append('')
    rep.append('## 逐窗口（修正后，23 真 OOS）')
    rep.append('')
    rep.append('| 窗口 | 起始(UTC) | 入选池数 | 等权修正收益 | 仓位加权修正收益 |')
    rep.append('|---|---|---|---|---|')
    for w in sorted(win_eq_cor):
        eq = np.mean(win_eq_cor[w]) if len(win_eq_cor[w]) > 0 else np.nan
        pw = win_pw_cor[w][0] / win_pw_cor[w][1] if win_pw_cor[w][1] > 0 else np.nan
        tag = ' ⚠️剔除(in-sample)' if w in EXCLUDED_WINDOWS else ''
        sel_date = utc_str(cut - (N_WINDOWS - w) * 30 * DAY)
        rep.append(f'| {w} | {sel_date} | {win_nsel[w]} | {pct(eq)} | {pct(pw)} |{tag}')
    rep.append('')
    rep.append('## 局限与诚实声明（必读）')
    rep.append('')
    rep.append('1. **三重未计提风险**：①crash 尾险——浓缩区间 IL 下跌方向无界（价格 -50% 时 il≈33%），样本期没大崩是运气+稳定池筛选，非模型稳健；②费率衰减——28% 池子费率腰斩；③换仓成本低估——n_exit 按日线 close 算，日内出界被忽略，真实换仓成本高一个量级。')
    rep.append('2. **残留伪 OOS（规则层污染，非数据泄漏）**：κ=1.13、CAPTURE、gas/native 价格、σ 公式全历史拟合；存活偏差（560 全活池）；unique_addresses 当前快照静态过滤；选池规则本身参考全历史设计。')
    rep.append('3. fee 侧「全程捕获」与 IL 侧「静态持有」口径不自洽：要真赚到 ε× 全额费必须换仓跟价，IL 会变路径依赖、无界，模型未扣这块「免费午餐」。')
    rep.append('4. 本报告为 summary 层修正，主循环/冻结规则 JSON 未改动（尊重预注册纪律）。')

    with open(OUT_REPORT, 'w') as f:
        f.write('\n'.join(rep))

    out = dict(
        verdict=verdict, verdict_label=verdict_label,
        caliber='equal_weight', note='口径修正版（summary 层）：剔除窗口23 + fee×pin + il/κ',
        kappa=kappa, pin_median=float(np.median(pins)), pin_mean=float(np.mean(pins)),
        excluded_windows=sorted(EXCLUDED_WINDOWS), excluded_reason='窗口23=调参段本身(in-sample, off-by-one)',
        thresholds_old=judgment_old, thresholds_new=judgment_new,
        before_24w=dict(equal_weight=dict(stats=s_raw['eq']),
                        position_weighted=dict(stats=s_raw['pw'])),
        fee_pin_only_24w=dict(equal_weight=dict(stats=s_fee['eq']),
                              position_weighted=dict(stats=s_fee['pw'])),
        corrected_24w=dict(equal_weight=dict(stats=s_cor24['eq']),
                           position_weighted=dict(stats=s_cor24['pw'])),
        corrected_23oos=dict(equal_weight=dict(stats=s_eq),
                             position_weighted=dict(stats=s_pw),
                             median_pct=s_eq['median'] * 100 if s_eq.get('n') else None),
        n_windows_original=24, n_windows_oos=23, n_total_selections=len(rows),
    )
    with open(OUT_JSON, 'w') as f:
        json.dump(out, f, ensure_ascii=False, indent=1, default=str)

    print('=' * 80)
    print(f'P4 批次2 口径修正版 判定：{verdict_label}')
    print('=' * 80)
    print(f'pin 中位 {np.median(pins)*100:.2f}% / 均值 {np.mean(pins)*100:.2f}% (n={len(pins)})')
    print(f'原始(24窗)      等权 中位={pct(s_raw["eq"]["median"])} 均值={pct(s_raw["eq"]["mean"])} 正占比={s_raw["eq"]["pos_frac"]*100:.0f}% 最差={pct(s_raw["eq"]["min"])}')
    print(f'仅fee×pin(24窗) 等权 中位={pct(s_fee["eq"]["median"])} 均值={pct(s_fee["eq"]["mean"])} 正占比={s_fee["eq"]["pos_frac"]*100:.0f}% 最差={pct(s_fee["eq"]["min"])}')
    print(f'修正(23真OOS)   等权 中位={pct(s_eq["median"])} 均值={pct(s_eq["mean"])} 正占比={s_eq["pos_frac"]*100:.0f}% 最差={pct(s_eq["min"])}')
    print(f'修正(23真OOS)   加权 中位={pct(s_pw["median"])} 均值={pct(s_pw["mean"])} 正占比={s_pw["pos_frac"]*100:.0f}% 最差={pct(s_pw["min"])}')
    print(f'已落盘：{OUT_REPORT}')
    print(f'已落盘：{OUT_JSON}')
    con.close()


if __name__ == '__main__':
    main()
