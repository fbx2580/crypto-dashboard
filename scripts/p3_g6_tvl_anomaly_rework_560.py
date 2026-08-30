#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 6 关「成本建模」TVL 假池返工补丁（2026-08-30）
================================================================
背景：52 号独立验收发现 TVL 过滤被 22 个「假 TVL」BSC 池击穿（报告只写了 1 个，漏报 21 个）。
这些池 `tvl_latest` 是 2.48e13 ~ 2.57e17 美元的天文脏值（物理不可能），近 30 天 pool_daily
的 tvl_usd 全 NULL；脚本 TVL 兜底「median 为空就用 latest」抓到了历史脏值，把它们当成真 TVL
放进了 ≥$50k 过滤。

本补丁只做一件事：给这 22 个假 TVL 池打 `tvl_anomaly_flag=1`，并重算「稳池过滤后」这一栏
（剔除假 TVL 池后），把「+0.16% 微赚」改成诚实口径。**不重跑全量、不改成本链数学、不碰主脚本
核心逻辑**（成本链公式 net=fee−il−gas−slippage 与 51 号完全一致）。

判定规则（唯一定义，与 52 号验收一致）：
    tvl_anomaly_flag = 1  ⟺  tvl_latest >= 1e13  AND  tvl_median_30d 为空（近30天 tvl_usd 全 NULL）

产出（原位更新，仅新增 tvl_anomaly_flag 列 + 新增汇总字段，不删改原有数字）：
  - data/p3_level6_cost_net_560.csv           （加 tvl_anomaly_flag 列）
  - data/p3_level6_cost_net_560_summary.json  （加 tvl_anomaly 与 stable_filtered_excl_tvl_anomaly）

用法：python3 scripts/p3_g6_tvl_anomaly_rework_560.py
"""
import csv, json
import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'
CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'
JSON = f'{BASE}/data/p3_level6_cost_net_560_summary.json'

TVL_LATEST_ANOMALY_MIN = 1e13  # 假 TVL 阈值：>= 1e13 美元（物理不可能）


def fin(v):
    if v is None or (isinstance(v, str) and v.strip() == ''):
        return np.nan
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def is_tvl_anomaly(r):
    """判定：tvl_latest >= 1e13 且 tvl_median_30d 为空。"""
    latest = fin(r.get('tvl_latest'))
    med = fin(r.get('tvl_median_30d'))
    return (np.isfinite(latest) and latest >= TVL_LATEST_ANOMALY_MIN
            and not np.isfinite(med))


def med_frac(sub, col='net_30d'):
    v = [fin(r.get(col)) for r in sub]
    v = [x for x in v if np.isfinite(x)]
    if not v:
        return dict(median=None, mean=None, n=0, pos_frac=None)
    a = np.array(v)
    return dict(median=float(np.median(a)), mean=float(a.mean()),
                n=len(v), pos_frac=float((a > 0).mean()))


def main():
    # 1) 读 CSV
    with open(CSV) as f:
        rows = list(csv.DictReader(f))
    fields = list(rows[0].keys())
    assert 'tvl_anomaly_flag' not in fields, 'CSV 已含 tvl_anomaly_flag，重复执行？'

    # 2) 打标 + 写回（新列插在 tvl_filter_pass 之后）
    n_flag = 0
    for r in rows:
        r['tvl_anomaly_flag'] = 1 if is_tvl_anomaly(r) else 0
        n_flag += r['tvl_anomaly_flag']
    insert_at = fields.index('tvl_filter_pass') + 1
    new_fields = fields[:insert_at] + ['tvl_anomaly_flag'] + fields[insert_at:]
    with open(CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=new_fields, extrasaction='ignore')
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k, '') for k in new_fields})
    print(f'[rework] tvl_anomaly_flag=1 共 {n_flag} 池（应=22） -> {CSV}')

    # 3) 重算「稳池过滤后」剔除假 TVL 池后
    fake = [r for r in rows if r['tvl_anomaly_flag'] == 1]
    stable = [r for r in rows if r.get('is_stable') == '1']
    sf = [r for r in stable if r.get('tvl_filter_pass') == '1']
    sf_clean = [r for r in sf if r['tvl_anomaly_flag'] != 1]

    fake_in_sf = [r for r in sf if r['tvl_anomaly_flag'] == 1]
    fake_in_sf_net = [r for r in fake_in_sf if np.isfinite(fin(r['net_30d']))]

    before = med_frac(sf)
    after = med_frac(sf_clean)

    print(f'[rework] 稳池过滤后：剔除前 n={before["n"]} 中位={before["median"]*100:+.4f}%  '
          f'剔除后 n={after["n"]} 中位={after["median"]*100:+.4f}%')
    print(f'[rework] 假 TVL 池：总数 {len(fake)}；混入稳池过滤 {len(fake_in_sf)}；'
          f'其中参与中位 {len(fake_in_sf_net)}')

    # 4) 更新 JSON（只加字段，不改原有数字）
    with open(JSON) as f:
        s = json.load(f)

    s['tvl_anomaly'] = {
        'n_flagged': int(n_flag),
        'rule': 'tvl_latest >= 1e13 AND tvl_median_30d empty（近30天 tvl_usd 全 NULL）',
        'n_in_stable_filtered': len(fake_in_sf),
        'n_in_stable_filtered_with_net': len(fake_in_sf_net),
        'note': ('BSC pancakeswap-v3 假 TVL 脏值池：tvl_latest 2.48e13~2.57e17 美元（物理不可能），'
                 '日成交量真实但 TVL 字段坏。原报告只报 1 个，实为 22 个。'),
        'rework': '剔除假 TVL 池后重算 stable_filtered；其余结论（全量/σ<50%/gas/滑点）不动、未重跑全量。',
    }
    s['net']['stable_filtered_excl_tvl_anomaly'] = {
        'median': after['median'], 'mean': after['mean'],
        'n': after['n'], 'pos_frac': after['pos_frac'],
        'net_30d_gbm': med_frac(sf_clean, 'net_30d_gbm'),
        'net_30d_no_gas': med_frac(sf_clean, 'net_30d_no_gas'),
    }

    with open(JSON, 'w') as f:
        json.dump(s, f, indent=2, default=lambda o: None if (isinstance(o, float) and np.isnan(o)) else o)
    print(f'[rework] summary 已更新 -> {JSON}')

    # 5) 打印 22 池清单（供报告）
    print('\n22 个假 TVL 池清单（chain | address | tvl_latest | 是否混入稳池过滤）:')
    for r in fake:
        in_sf = (r.get('is_stable') == '1')
        has_net = np.isfinite(fin(r['net_30d']))
        tag = '混入稳池(参与+0.16%中位)' if (in_sf and has_net) else (
            '稳池但成本链缺失' if in_sf else '非稳池(未混入)')
        print(f"  {r['chain']} {r['address']}  tvl_latest={fin(r['tvl_latest']):.4e}  {tag}")


if __name__ == '__main__':
    main()
