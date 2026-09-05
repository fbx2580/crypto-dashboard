#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 9 关「池筛选算法」560 池（2026-09-05）
================================================================
语义（铁律）：防御性清洗 + 打分/入选规则，**不是「选哪个币做市」**。
最终选池在 Phase 4 回测后收敛。本关产出：逐池筛选 flag + 入选 tier + 初步打分，
不硬删数据（全 560 行落盘，用 flag 标注）。

筛选漏斗（确定性，可复现，无随机）：
  L0 输入        560（L7 逐池表，join L6 / defi_pools F23 / pool_universe）
  L1 剔假池      剔除 tvl_anomaly_flag==1（假 TVL 脏值池）
  L2 剔无散户    剔除 unique_addresses < 30（F23 当前快照）
  L2b 散户数据缺失   unique_addresses 无数据（F23 仅覆盖候选池，保守：不进入可做池）
  L3 标小池风险   tvl_used < $200k（绝对 TVL 下限，价格内生；flag 不硬删，但不进入可做池）
  L4 可做池      通过以上全部门槛的池清单

口径（已定死，勿纠结）：
  - 假流动性剔除：继承 tvl_anomaly_flag（22 池，见 tvl_anomaly 规则注）
  - 散户门槛：unique_addresses >= 30（F23 当前快照）
  - 小池剔除：本金 $1000 需 TVL≥$200k、$10k 需 TVL≥$2M 才能压 price impact ≤10bps；
    用 tvl_used 绝对 TVL 下限 flag（< $200k 标「小池风险」，不硬删）

输入：
  - data/p3_level7_optimal_delta_560.csv   (optimal_delta/optimal_net/sigma_bucket/is_main/is_stable)
  - data/p3_level6_cost_net_560.csv        (tvl_median_30d/tvl_latest/tvl_used/tvl_src/tvl_filter_pass)
  - data/defi.db::defi_pools               (unique_addresses/tx_24h/tvl_usd，Gecko F23 快照)
  - data/research.db::pool_universe        (tx_count/tvl_usd)
  - data/layer2_candidates_final.csv       (仅参考，不参与门槛)

产出：
  - data/p3_level9_pool_screening_560.csv
  - data/p3_level9_pool_screening_560_summary.json

用法：
  python3 scripts/p3_g9_pool_screening_560.py
"""
import csv, json, math, sqlite3
from collections import Counter, OrderedDict
import numpy as np

BASE = '/root/.openclaw/workspace/crypto-dashboard'
L7_CSV = f'{BASE}/data/p3_level7_optimal_delta_560.csv'
L6_CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'
DEFI_DB = f'{BASE}/data/defi.db'
RESEARCH_DB = f'{BASE}/data/research.db'
LAYER2_CSV = f'{BASE}/data/layer2_candidates_final.csv'
OUT_CSV = f'{BASE}/data/p3_level9_pool_screening_560.csv'
OUT_JSON = f'{BASE}/data/p3_level9_pool_screening_560_summary.json'

T0 = 1787270400  # 2026-08-21 00:00:00 UTC

# ---- 筛选阈值（已定死口径）----
TVL_ANOMALY_LATEST_MIN = 1e8      # 假 TVL：tvl_latest >= $1亿 且 30 天中位为空（脏值签名）
TVL_ANOMALY_ORIG_MIN = 1e13       # 原始规则（Aug-30 返工）：tvl_latest >= $10万亿 → 22 池
RETAIL_MIN = 30                   # 散户门槛：unique_addresses >= 30
SMALL_POOL_TVL_MIN = 200_000.0    # 绝对 TVL 下限：< $200k 标「小池风险」
CAPITAL_TIERS = [100.0, 1000.0, 10000.0]  # 本金三档（价格内生 impact 测算）

# 价格内生 impact（V2 x*y=k 近似）：impact = swap名义 / 单边深度 = (0.5·本金)/(TVL/2) = 本金/TVL
# 返工第5项：$100/TVL$86k=11.6bps 精确吻合；≤10bps ⟺ TVL ≥ 本金×1000


def fin(v):
    if v is None or (isinstance(v, str) and v.strip() == ''):
        return np.nan
    try:
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def to_empty(v):
    return '' if (isinstance(v, float) and np.isnan(v)) else v


# ---------- 输入加载 ----------
def load_l7():
    return list(csv.DictReader(open(L7_CSV)))


def load_l6():
    out = {}
    for r in csv.DictReader(open(L6_CSV)):
        out[(r['chain'], r['address'])] = r
    return out


def load_defi_pools():
    """defi_pools 每池最新快照（F23 unique_addresses 当前快照）。"""
    c = sqlite3.connect(f'file:{DEFI_DB}?mode=ro', uri=True)
    cur = c.cursor()
    cur.execute('''
        SELECT pool_address, network, unique_addresses, tx_24h, tvl_usd FROM (
          SELECT pool_address, network, unique_addresses, tx_24h, tvl_usd, snapshot_ts,
                 ROW_NUMBER() OVER (PARTITION BY pool_address ORDER BY snapshot_ts DESC) rn
          FROM defi_pools
        ) WHERE rn=1
    ''')
    netmap = {'ethereum': 'eth', 'bsc': 'bsc'}
    out = {}
    for pa, net, ua, tx, tv in cur.fetchall():
        ch = netmap.get(net)
        if ch is None:
            continue
        out[(ch, pa.lower())] = dict(unique_addresses=ua, tx_24h=tx, tvl_gecko=tv)
    c.close()
    return out


def load_pool_universe():
    """pool_universe：tx_count（The Graph 笔数兜底）+ Gecko tvl_usd 交叉参考。"""
    c = sqlite3.connect(f'file:{RESEARCH_DB}?mode=ro', uri=True)
    cur = c.cursor()
    cur.execute('SELECT canonical_address, chain, tx_count, tvl_usd FROM pool_universe')
    out = {}
    for pa, ch, tx, tv in cur.fetchall():
        if pa is None:
            continue
        out[(ch, pa.lower())] = dict(tx_count=tx, tvl_universe=tv)
    c.close()
    return out


# ---------- 判定函数 ----------
def is_tvl_anomaly(l6r):
    med = fin(l6r.get('tvl_median_30d'))
    latest = fin(l6r.get('tvl_latest'))
    return (not np.isfinite(med)) and np.isfinite(latest) and latest >= TVL_ANOMALY_LATEST_MIN


def retail_status(u):
    """'ok'/'low'/'no_data'。"""
    if u is None or u.get('unique_addresses') is None:
        return 'no_data'
    return 'ok' if u['unique_addresses'] >= RETAIL_MIN else 'low'


def is_small_pool(l6r):
    tvl_used = fin(l6r.get('tvl_used'))
    return (not np.isfinite(tvl_used)) or tvl_used < SMALL_POOL_TVL_MIN


def price_impact_bps(capital, tvl_used):
    """impact(bps) = 本金/TVL × 10000。tvl 缺失→NaN。"""
    tvl = fin(tvl_used)
    if not np.isfinite(tvl) or tvl <= 0:
        return np.nan
    return capital / tvl * 10000.0


# ---------- 初步打分（确定性，待细化） ----------
SIG_SCORE = {'<50%': 1.0, '50-100%': 0.75, '100-200%': 0.5, '>=200%': 0.25}


def tvl_score(tvl_used):
    tvl = fin(tvl_used)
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
    if ua is None:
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
    v = fin(optimal_net)
    if not np.isfinite(v):
        return 0.5
    if v >= 0.05:
        return 1.0
    if v >= 0.0:
        return 0.7
    if v >= -0.1:
        return 0.4
    return 0.1


def screen_score(l6r, u, optimal_net, sigma_bucket):
    """0-100 初步分（仅可做池有意义；待细化）。"""
    s = (0.25 * SIG_SCORE.get(sigma_bucket, 0.5)
         + 0.25 * tvl_score(l6r.get('tvl_used'))
         + 0.25 * retail_score(u.get('unique_addresses') if u else None)
         + 0.25 * net_score(optimal_net))
    return round(s * 100.0, 1)


# ---------- 汇总 ----------
def sigma_dist(subset):
    c = Counter(r.get('sigma_bucket', '') for r in subset)
    return OrderedDict((k, c.get(k, 0)) for k in ['<50%', '50-100%', '100-200%', '>=200%'])


def main():
    l7 = load_l7()
    l6 = load_l6()
    dp = load_defi_pools()
    pu = load_pool_universe()

    rows = []
    for r in l7:
        chain, addr = r['chain'], r['address']
        key = (chain, addr.lower())
        l6r = l6.get((chain, addr))
        u = dp.get(key)
        pu_r = pu.get(key)

        rec = OrderedDict()
        rec['chain'] = chain
        rec['address'] = addr
        rec['protocol'] = r.get('protocol', '')
        rec['sigma_bucket'] = r.get('sigma_bucket', '')
        rec['is_main'] = r.get('is_main', '')
        rec['is_stable'] = r.get('is_stable', '')
        rec['optimal_delta'] = r.get('optimal_delta', '')
        rec['optimal_delta_pct'] = to_empty(fin(r.get('optimal_delta_pct')))
        rec['optimal_net'] = to_empty(fin(r.get('optimal_net')))

        # TVL 字段
        rec['tvl_used'] = to_empty(fin(l6r.get('tvl_used')) if l6r else np.nan)
        rec['tvl_median_30d'] = to_empty(fin(l6r.get('tvl_median_30d')) if l6r else np.nan)
        rec['tvl_latest'] = to_empty(fin(l6r.get('tvl_latest')) if l6r else np.nan)
        rec['tvl_src'] = (l6r or {}).get('tvl_src', '')

        # F23 散户
        rec['unique_addresses'] = to_empty(fin(u.get('unique_addresses')) if u else np.nan)
        rec['tx_24h'] = to_empty(fin(u.get('tx_24h')) if u else np.nan)
        rec['tx_count'] = to_empty(fin(pu_r.get('tx_count')) if pu_r else np.nan)
        rec['tvl_gecko'] = to_empty(fin(u.get('tvl_gecko')) if u else np.nan)

        # 筛选 flag
        tvl_anom = 1 if (l6r and is_tvl_anomaly(l6r)) else 0
        rst = retail_status(u)
        small = 1 if (l6r and is_small_pool(l6r)) else 0

        rec['tvl_anomaly_flag'] = tvl_anom
        rec['retail_status'] = rst
        rec['small_pool_risk_flag'] = small

        # 价格内生 impact（三档本金，bps）
        for cpt in CAPITAL_TIERS:
            rec[f'impact_c{int(cpt)}_bps'] = to_empty(
                price_impact_bps(cpt, l6r.get('tvl_used')) if l6r else np.nan)

        # 入选 tier（漏斗顺序）
        if tvl_anom:
            tier = '剔假池'
        elif rst == 'low':
            tier = '剔无散户'
        elif rst == 'no_data':
            tier = '散户数据缺失'
        elif small:
            tier = '小池风险'
        else:
            tier = '可做池'
        rec['inclusion_tier'] = tier

        rec['screen_score'] = to_empty(
            screen_score(l6r, u, r.get('optimal_net'), r.get('sigma_bucket'))
            if tier == '可做池' else np.nan)

        rows.append(rec)

    # ---- 写 CSV ----
    fieldnames = list(rows[0].keys())
    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames)
        w.writeheader()
        for r in rows:
            w.writerow(r)
    print(f'[level9] 逐池表 {len(rows)} 行 -> {OUT_CSV}')

    # ---- 漏斗汇总 ----
    all_ = rows
    fake = [r for r in rows if r['tvl_anomaly_flag'] == 1]
    no_retail_low = [r for r in rows if r['retail_status'] == 'low']
    no_retail_missing = [r for r in rows if r['retail_status'] == 'no_data']
    small = [r for r in rows if r['small_pool_risk_flag'] == 1]
    candidate = [r for r in rows if r['inclusion_tier'] == '可做池']

    funnel = OrderedDict()
    funnel['L0_input'] = {'n': len(all_), 'sigma_bucket': sigma_dist(all_)}
    funnel['L1_剔假池'] = {
        'n_removed': len(fake),
        'n_remaining': len(all_) - len(fake),
        'sigma_bucket': sigma_dist(fake),
    }
    funnel['L2_剔无散户'] = {
        'n_removed_low': len(no_retail_low),
        'n_removed_no_data': len(no_retail_missing),
        'n_removed_total': len(no_retail_low) + len(no_retail_missing),
        'sigma_bucket_low': sigma_dist(no_retail_low),
        'note': 'unique_addresses<30 为确定剔除；无 F23 数据为保守剔除（无法验证散户）',
    }
    funnel['L3_标小池风险'] = {
        'n_flagged': len(small),
        'sigma_bucket': sigma_dist(small),
        'note': 'tvl_used < $200k（绝对 TVL 下限，价格内生），flag 不硬删但不进可做池',
    }
    funnel['L4_可做池'] = {
        'n': len(candidate),
        'sigma_bucket': sigma_dist(candidate),
    }

    summary = OrderedDict()
    summary['level'] = 9
    summary['title'] = '池筛选算法（防御性清洗 + 入选规则）'
    summary['T0'] = T0
    summary['generated_at'] = '2026-09-05'
    summary['params'] = OrderedDict([
        ('tvl_anomaly_rule', {
            'current_rule': 'tvl_median_30d empty AND tvl_latest >= 1e8（脏值签名）',
            'original_rule': 'tvl_latest >= 1e13 AND tvl_median_30d empty（Aug-30 返工，22 池）',
            'note': ('Sep-3 pool_daily 重灌后 22 池的 tvl_latest 由 1e13~1e17 重标为 ~1e8~1e9，'
                     '其中 19 池仍可被 >=1e8 检出；3 池被修正为真实小值/空值，落入小池/无TVL路径'),
        }),
        ('retail_min', RETAIL_MIN),
        ('retail_source', 'defi_pools.unique_addresses（Gecko F23 当前快照，仅覆盖候选池）'),
        ('small_pool_tvl_min', SMALL_POOL_TVL_MIN),
        ('small_pool_note', '本金 $1000 需 TVL≥$200k、$10k 需 TVL≥$2M 才能压 price impact ≤10bps'),
        ('price_impact_formula', 'impact(bps) = 本金/TVL × 10000（V2 x*y=k 近似，swap=0.5·本金，单边深度=TVL/2）'),
        ('capital_tiers', CAPITAL_TIERS),
        ('screen_score_note', '初步 0-100 分（σ/tvl/散户/净收益 各 25%，确定性，待细化）'),
    ])
    summary['funnel'] = funnel
    summary['n_total'] = len(all_)
    summary['n_candidate'] = len(candidate)
    summary['n_by_tier'] = dict(Counter(r['inclusion_tier'] for r in rows))

    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, ensure_ascii=False, default=str)
    print(f'[summary] -> {OUT_JSON}')

    # ---- 控制台打印漏斗 ----
    print('\n===== 筛选漏斗 =====')
    print(f'L0 输入            : {funnel["L0_input"]["n"]}')
    print(f'L1 剔假池          : -{funnel["L1_剔假池"]["n_removed"]}  -> {funnel["L1_剔假池"]["n_remaining"]}')
    print(f'L2 剔无散户        : -{funnel["L2_剔无散户"]["n_removed_total"]}'
          f'（确定<30: {funnel["L2_剔无散户"]["n_removed_low"]}，无数据: {funnel["L2_剔无散户"]["n_removed_no_data"]}）')
    print(f'L3 标小池风险      : {funnel["L3_标小池风险"]["n_flagged"]} 池（flag，不硬删）')
    print(f'L4 可做池          : {funnel["L4_可做池"]["n"]}')
    print('\n可做池 sigma_bucket 分布:', dict(funnel['L4_可做池']['sigma_bucket']))


if __name__ == '__main__':
    main()
