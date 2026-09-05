#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 批次2 · 样本外验证 结果汇总 + 判定（读 walk-forward 产出）
================================================================
读 p4_oos_walkforward_windows.json（+ 可选 results CSV）→ 算验证段月收益分布
（中位数/均值/正收益窗口占比/最差窗口）→ 套冻结判定阈值 → 落盘报告。

判定阈值（来自冻结规则 JSON）：
  🔴 崩塌：中位数 <= 0% 或 正占比 <= 50%
  🟡 存疑：0% < 中位数 <= +2%/月 或 正占比 50%~60%
  🟢 站得住：中位数 >= +2%/月 且 正占比 >= 60% 且 最差单月 >= -8%

用法：python3 p4_oos_summary.py
"""
import json
import math
from datetime import datetime, timezone

import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'
FREEZE_JSON = f'{BASE}/scripts/p4_oos_freeze_rule.json'
WIN_JSON = f'{BASE}/data/p4_oos_walkforward_windows.json'
SUMMARY_JSON = f'{BASE}/data/p4_oos_walkforward_summary.json'
OUT_REPORT = f'{BASE}/data/p4_oos_report.md'
OUT_JSON = f'{BASE}/data/p4_oos_judgment.json'


def fin(v):
    if v is None:
        return np.nan
    if isinstance(v, str) and v.strip() == '':
        return np.nan
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def utc_str(ts):
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime('%Y-%m-%d')


def pct(v):
    return f"{v*100:+.2f}%" if np.isfinite(v) else 'NA'


def main():
    rule = json.load(open(FREEZE_JSON))
    judgment = rule['judgment']
    try:
        windows = json.load(open(WIN_JSON))
    except FileNotFoundError:
        print(f'[ERROR] 找不到 {WIN_JSON}（walk-forward 还没跑完？）')
        return

    if not windows:
        print('[WARN] windows 列表为空（可能仍在跑）')
        return

    def arr(key):
        a = [fin(w.get(key)) for w in windows]
        return np.array([x for x in a if np.isfinite(x)], dtype=float)

    eq = arr('equal_weight_return')
    pw = arr('position_weighted_return')

    n_sel_windows = int(sum(1 for w in windows if w.get('n_selected', 0) > 0))
    total_selected = int(sum(w.get('n_selected', 0) for w in windows))

    def stats(a):
        if len(a) == 0:
            return dict(n=0)
        return dict(n=int(len(a)),
                    median=float(np.median(a)),
                    mean=float(np.mean(a)),
                    min=float(a.min()),
                    max=float(a.max()),
                    pos_frac=float((a > 0).mean()),
                    p25=float(np.percentile(a, 25)),
                    p75=float(np.percentile(a, 75)))

    s_eq = stats(eq)
    s_pw = stats(pw)

    # 主判据：等权口径（实现收益，与调参段 +16.7% 同口径最可比的朴素口径）
    primary = s_eq
    med = primary.get('median', np.nan)
    posf = primary.get('pos_frac', np.nan)
    worst = primary.get('min', np.nan)

    if len(primary) == 0 or n_sel_windows == 0:
        verdict = 'NO_SELECTION'
        verdict_label = '⚪ 无池入选（规则从未命中，需检查规则/数据）'
    elif med <= 0.0 or posf <= 0.50:
        verdict = 'COLLAPSE'
        verdict_label = '🔴 崩塌/自嗨实锤'
    elif 0.0 < med <= 0.02 or 0.50 < posf < 0.60:
        verdict = 'DOUBT'
        verdict_label = '🟡 存疑'
    elif med >= 0.02 and posf >= 0.60 and worst >= -0.08:
        verdict = 'STAND'
        verdict_label = '🟢 站得住'
    else:
        verdict = 'DOUBT'
        verdict_label = '🟡 存疑（未满足站得住全部条件）'

    report = []
    report.append('# P4 批次2 · 样本外验证结果（walk-forward）')
    report.append('')
    report.append(f'- 生成时间：{datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")}')
    report.append(f'- 切点：{utc_str(rule["_meta"]["cut_point_ts"])}（调参段 30 天窗口起点）')
    report.append(f'- 窗口数：{len(windows)}（{utc_str(windows[0]["selection_ts"])} → {utc_str(windows[-1]["selection_ts"])}）')
    report.append(f'- 候选池：{windows[0].get("n_scanned", "?")} / 窗口；有选池的窗口 {n_sel_windows}/{len(windows)}；总选池次数 {total_selected}')
    report.append('')
    report.append('## 判定')
    report.append('')
    report.append(f'**{verdict_label}**（verdict=`{verdict}`）')
    report.append('')
    report.append('| 口径 | 中位数/月 | 均值/月 | 正收益窗口占比 | 最差单月 | 最好单月 | n |')
    report.append('|---|---|---|---|---|---|---|')
    report.append(f'| 等权（主判据） | {pct(s_eq.get("median", np.nan))} | {pct(s_eq.get("mean", np.nan))} | {s_eq.get("pos_frac", 0)*100:.0f}% | {pct(s_eq.get("min", np.nan))} | {pct(s_eq.get("max", np.nan))} | {s_eq.get("n", 0)} |')
    report.append(f'| 仓位加权（对照） | {pct(s_pw.get("median", np.nan))} | {pct(s_pw.get("mean", np.nan))} | {s_pw.get("pos_frac", 0)*100:.0f}% | {pct(s_pw.get("min", np.nan))} | {pct(s_pw.get("max", np.nan))} | {s_pw.get("n", 0)} |')
    report.append('')
    report.append('## 判定阈值（冻结）')
    report.append('')
    for k, v in judgment.items():
        report.append(f'- `{k}`: {v}')
    report.append('')
    report.append('## 逐窗口')
    report.append('')
    report.append('| 窗口 | 起始(UTC) | 入选数 | 等权实现收益 | 仓位加权实现收益 |')
    report.append('|---|---|---|---|---|')
    for w in windows:
        report.append(f"| {w['window_idx']} | {w['selection_date']} | {w['n_selected']} | {pct(fin(w.get('equal_weight_return')))} | {pct(fin(w.get('position_weighted_return')))} |")
    report.append('')
    report.append('## 局限与诚实声明（必读）')
    report.append('')
    for i, lim in enumerate(rule['limitations'], 1):
        report.append(f'{i}. {lim}')
    report.append('')
    report.append('## 调参段对照')
    report.append('')
    report.append('调参段 = 2026-07-22 → 2026-08-21（单窗口），事后精选 6 赢家，naive 加权归一 $1000 ≈ **+16.7%/月**。')
    report.append('验证段是「同一冻结规则在陌生月份」的推广性检验，非同一段行情换算法重算。')

    with open(OUT_REPORT, 'w') as f:
        f.write('\n'.join(report))

    out = dict(verdict=verdict, verdict_label=verdict_label,
               judgment_thresholds=judgment,
               primary_caliber='equal_weight',
               equal_weight=dict(stats=s_eq,
                                 median_pct=s_eq.get('median', np.nan) * 100 if np.isfinite(s_eq.get('median', np.nan)) else None),
               position_weighted=dict(stats=s_pw),
               n_windows=len(windows), n_windows_with_selection=n_sel_windows,
               total_selected=total_selected,
               in_sample_reference='+16.7%/30d (single window, post-hoc 6 winners)')
    with open(OUT_JSON, 'w') as f:
        json.dump(out, f, ensure_ascii=False, indent=1, default=str)

    print('=' * 78)
    print(f'P4 批次2 walk-forward 判定：{verdict_label}')
    print('=' * 78)
    print(f'窗口数 {len(windows)} | 有选池窗口 {n_sel_windows} | 总选池次数 {total_selected}')
    print(f'等权（主）   中位={pct(s_eq.get("median", np.nan))} 均值={pct(s_eq.get("mean", np.nan))} '
          f'正占比={s_eq.get("pos_frac", 0)*100:.0f}% 最差={pct(s_eq.get("min", np.nan))}')
    print(f'仓位加权（对照）中位={pct(s_pw.get("median", np.nan))} 均值={pct(s_pw.get("mean", np.nan))} '
          f'正占比={s_pw.get("pos_frac", 0)*100:.0f}% 最差={pct(s_pw.get("min", np.nan))}')
    print(f'调参段参照：+16.7%/月（单窗口事后 6 赢家）')
    print(f'已落盘：{OUT_REPORT}')
    print(f'已落盘：{OUT_JSON}')


if __name__ == '__main__':
    main()
