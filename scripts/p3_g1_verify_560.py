#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P3 第 1 关 验收自查（5 条标准逐条复核）
读取 p3_level1_process_560.csv，做：
  1) 覆盖核对（560 行 / 559 唯一地址 / 无缺行）
  2) 交叉验证（5m vs 日线 jump_ratio 方向一致）
  3) 哨兵过滤可复现（从原始库重算 sentinel 剔除占比）
  4) 阈值敏感性（ARCH p 1e-6↔0.01，jump_ratio 0.05↔0.10，分布稳定）
  5) 量级可比（与 75 池历史结论方向一致）
"""
import csv, json, sqlite3, math
import numpy as np
from collections import Counter

CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level1_process_560.csv'
DB5 = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
DBD = '/root/.openclaw/workspace/crypto-dashboard/data/research.db'
CSV_IN = '/root/.openclaw/workspace/crypto-dashboard/data/layer2_candidates.csv'
T0 = 1787270400
LO, HI = 1e-30, 1e25

rows = list(csv.DictReader(open(CSV)))
print('=== [1] 覆盖 ===')
print(f'  CSV 行数: {len(rows)}')
addrs = [r['address'] for r in rows]
print(f'  唯一地址: {len(set(addrs))}')
missing = [r for r in rows if not r.get('process_label') or not r.get('chain')]
print(f'  缺行(空 label/chain): {len(missing)}')

print('\n=== [2] 交叉验证 5m vs 日线 jump_ratio ===')
both = [(float(r['jump_ratio_5m']), float(r['jump_ratio_daily']))
        for r in rows
        if r['jump_ratio_5m'] not in ('', 'nan', 'None') and r['jump_ratio_daily'] not in ('', 'nan', 'None')]
both = [(a, b) for a, b in both if np.isfinite(a) and np.isfinite(b)]
print(f'  两口径均有的池: {len(both)}')
a = np.array([x[0] for x in both]); b = np.array([x[1] for x in both])
if len(a) > 2:
    corr = float(np.corrcoef(a, b)[0, 1])
    print(f'  Pearson 相关: {corr:.4f}')
    # 方向一致：以 0.05 阈值为界，两边同时 >0.05 或同时 <=0.05
    dir5 = a > 0.05; dird = b > 0.05
    agree = float((dir5 == dird).mean())
    print(f'  阈值 0.05 方向一致率: {agree*100:.1f}%')
    print(f'  5m median={np.median(a):.3f}  daily median={np.median(b):.3f}')

print('\n=== [3] 哨兵过滤可复现（重算） ===')
db5 = sqlite3.connect(f'file:{DB5}?mode=ro', uri=True)
dbd = sqlite3.connect(f'file:{DBD}?mode=ro', uri=True)
cands = list(csv.DictReader(open(CSV_IN)))
CROSS = '0xdb4c4d91f12ce76f5c9ac0eae193cf3b4d6684cd5f09bf35d03dd9ae6d8a43b1'
tot5 = 0; bad5 = 0; totd = 0; badd = 0
for r in cands:
    addr = r['address'].lower()
    if addr != CROSS:
        for (t, c) in db5.execute('SELECT timestamp,close FROM pool_5m WHERE chain=? AND address=? AND timestamp<=?', (r['chain'], addr, T0)):
            tot5 += 1
            if c is None or not (LO < c < HI) or not math.isfinite(c):
                bad5 += 1
    for (d, c) in dbd.execute('SELECT date,close FROM pool_daily WHERE chain=? AND canonical_address=? AND date<=?', (r['chain'], addr, T0)):
        totd += 1
        if c is None or not (LO < c < HI) or not math.isfinite(c):
            badd += 1
print(f'  5m:  剔除 {bad5}/{tot5} = {bad5/tot5*100:.4f}%')
print(f'  日线: 剔除 {badd}/{totd} = {badd/totd*100:.4f}%')

print('\n=== [4] 阈值敏感性 ===')
def recls(jump, arch_p, jt, at):
    if jump is None or arch_p is None: return 'NO_DATA'
    j = jump > jt
    ar = arch_p < at
    if j and ar: return 'GARCH+JUMP'
    if j and not ar: return 'JUMP_DIFF'
    if ar and not j: return 'GARCH'
    return 'GBM'

def dist(rows, jt, at):
    c = Counter()
    for r in rows:
        src = r['label_source']
        jr = float(r['jump_ratio_5m']) if src == '5m' and r['jump_ratio_5m'] not in ('', 'nan') else (
             float(r['jump_ratio_daily']) if r['jump_ratio_daily'] not in ('', 'nan') else None)
        ap = float(r['ARCH_p_5m']) if src == '5m' and r['ARCH_p_5m'] not in ('', 'nan') else (
             float(r['ARCH_p_daily']) if r['ARCH_p_daily'] not in ('', 'nan') else None)
        c[recls(jr, ap, jt, at)] += 1
    return c

combos = [(0.05, 1e-6, 'baseline'), (0.05, 0.01, 'arch 0.01'), (0.10, 1e-6, 'jump 0.10'), (0.10, 0.01, 'both relaxed')]
for jt, at, name in combos:
    d = dist(rows, jt, at)
    tot = sum(d.values())
    line = '  '.join(f'{k}:{v}' for k, v in d.most_common())
    print(f'  [{name:>14}] jt={jt} at={at}: {line}  (n={tot})')

print('\n=== [5] 量级比对（vs 75 池历史: 0/75 GBM, ~60% GARCH+JUMP, jr_median~0.20）===')
d0 = dist(rows, 0.05, 1e-6)
tot = sum(d0.values())
print(f'  560 池选型: {dict(d0)}')
print(f'  纯 GBM 占比: {d0.get("GBM",0)/tot*100:.1f}%  (历史 0/75=0%)')
print(f'  GARCH+JUMP 占比: {d0.get("GARCH+JUMP",0)/tot*100:.1f}%  (历史 ~60%)')
jr5 = [float(r['jump_ratio_5m']) for r in rows if r['jump_ratio_5m'] not in ('', 'nan', 'None')]
jr5 = [x for x in jr5 if np.isfinite(x)]
print(f'  jump_ratio_5m median: {np.median(jr5):.3f}  (历史 ~0.20)')

# regime 分布
reg = Counter(r['regime'] for r in rows)
print(f'\n  regime 分布: {dict(reg)}')
print(f'  degraded 池数: {sum(1 for r in rows if r["degraded_flag"])}')
print(f'  5m 主判池: {sum(1 for r in rows if r["label_source"]=="5m")}  日线降级池: {sum(1 for r in rows if r["label_source"]=="daily")}')
