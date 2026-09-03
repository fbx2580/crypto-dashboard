#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 4 关「fee 建模」修正口径重跑（2026-08-30）
================================================================
性质：纯 CSV 口径改写。只读已落盘 data/p3_level4_fee_560.csv，不重取数、
不碰主脚本 p3_g4_fee_modeling_560.py、不重跑全量。

照 44 号报告第五节口径 A/B + 四.3 IL 上修 26%：
- 主锚（每日口径，唯一干净值）：net_1d = fee_ceil_daily − E_il_1d
- 口径 A（被动 set-and-forget）：net_A_t = f_A(t)·fee_ceil_daily − E_il_t，
  fee 随 t 饱和（不是线性 ×t）；f_A(t)=t^α，锚定 f(1)=1、f(30)=2.5
  （44 报告 5.1：「真实的 set-and-forget fee 介于 1 天和 2-3 天之间」）。
  同时给出 lo（f=1，不累计）与 hi（f=f_A(t)，饱和）两个界。
- 口径 B（主动每日再平衡）：net_B_t = t·net_1d = t·(fee_ceil_daily − E_il_1d)
- IL 上修 26%：E_il_adj = E_il × 1.26（GBM→真实 IL 含跳针）。
  每套口径都同时给「GBM 中心」(×1.0) 与「经验尾部」(×1.26) 两套。

产出：
- data/p3_level4_fee_560_v2.csv                  （560 行修正口径逐池表，原列 + 新列）
- data/p3_level4_fee_560_v2_summary.json         （汇总：σ 分档 / protocol 分档 / 口径 A/B）
- data/p3_level4_stable_pool_shortlist.csv       （稳池优选清单：σ<100% & is_main 池按 net_1d 排序）

用法：
- 冒烟（前 30 池）：python3 scripts/p3_g4_v2_recalibrate.py 30
- 全量（560 池）：  python3 scripts/p3_g4_v2_recalibrate.py
"""
import csv, json, math, sys
import numpy as np

SRC = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level4_fee_560.csv'
OUT_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level4_fee_560_v2.csv'
OUT_JSON = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level4_fee_560_v2_summary.json'
OUT_SHORT = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level4_stable_pool_shortlist.csv'

IL_ADJ = 1.26                      # GBM → 经验尾部（含跳针）上修 26%
PCS_NET_FACTOR = 0.66              # 第12项返工：PancakeSwap V3 毛手续费→LP净手续费（CEO拍板方案① 打0.66折，仅作用 y_full_daily）
F_LO = 1.0                         # 口径 A 下界：fee 不累计（=1 天）
F_HI_30 = 2.5                      # 口径 A 上界：30d 饱和 ≈2.5 天（44 报告 5.1）
ALPHA = math.log(F_HI_30) / math.log(30.0)   # f_A(t)=t^α，f(1)=1, f(30)=2.5


def fA(t):
    return float(t) ** ALPHA


def fin(v):
    """转 float，空串/异常 → NaN"""
    try:
        if v is None or (isinstance(v, str) and v.strip() == ''):
            return np.nan
        return float(v)
    except (TypeError, ValueError):
        return np.nan


def median(x):
    x = [v for v in x if np.isfinite(v)]
    return float(np.median(x)) if x else np.nan


def mean(x):
    x = [v for v in x if np.isfinite(v)]
    return float(np.mean(x)) if x else np.nan


def pos_frac(x):
    x = [v for v in x if np.isfinite(v)]
    return float(np.mean([v > 0 for v in x])) if x else np.nan


def s_bucket(s):
    if s < 0.5:
        return '<50%'
    if s < 1.0:
        return '50-100%'
    if s < 2.0:
        return '100-200%'
    return '>=200%'


def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else None

    rows = list(csv.DictReader(open(SRC)))
    if limit:
        rows = rows[:limit]

    out_rows = []
    for r in rows:
        rec = dict(r)  # 保留原列
        # 第12项返工：PancakeSwap V3 的 feesUSD 是毛手续费（含~34%协议抽成），LP 实际到手66%
        # 仅对 y_full_daily 打 0.66 折；fee_ceil/net_* 等派生列由 g6/g7 从 y_full_daily 重算，此处零改动
        if str(r.get('protocol')) == 'pancakeswap-v3':
            _yf = fin(r.get('y_full_daily'))
            if np.isfinite(_yf):
                rec['y_full_daily'] = _yf * PCS_NET_FACTOR
        fc = fin(r.get('fee_ceil_daily_d1'))
        e1 = fin(r.get('E_il_1d'))
        e7 = fin(r.get('E_il_7d'))
        e30 = fin(r.get('E_il_30d'))
        sig = fin(r.get('sigma_used'))

        # ---- 主锚：每日口径（GBM 中心 vs 经验尾部）----
        net_1d = (fc - e1) if (np.isfinite(fc) and np.isfinite(e1)) else np.nan
        net_1d_adj = (fc - e1 * IL_ADJ) if (np.isfinite(fc) and np.isfinite(e1)) else np.nan
        fee_cover = (fc / e1) if (np.isfinite(fc) and np.isfinite(e1) and e1 > 0) else np.nan

        rec['net_1d'] = net_1d
        rec['net_1d_adj'] = net_1d_adj
        rec['fee_cover'] = fee_cover          # fee_ceil / E_il_1d（>1 = fee 覆盖 IL）

        # ---- 口径 A（被动 set-and-forget），f_lo / f_hi 两个界 ----
        f7 = fA(7.0)
        f30 = fA(30.0)  # ≈ 2.5
        for t, et, flo, fhi in [('7d', e7, F_LO, f7), ('30d', e30, F_LO, f30)]:
            if np.isfinite(fc) and np.isfinite(et):
                rec[f'net_A_{t}_lo'] = flo * fc - et
                rec[f'net_A_{t}_hi'] = fhi * fc - et
                rec[f'net_A_{t}_lo_adj'] = flo * fc - et * IL_ADJ
                rec[f'net_A_{t}_hi_adj'] = fhi * fc - et * IL_ADJ
            else:
                for k in ['lo', 'hi', 'lo_adj', 'hi_adj']:
                    rec[f'net_A_{t}_{k}'] = np.nan

        # ---- 口径 B（主动每日再平衡）----
        if np.isfinite(net_1d):
            rec['net_B_7d'] = 7.0 * net_1d
            rec['net_B_30d'] = 30.0 * net_1d
            rec['net_B_7d_adj'] = 7.0 * net_1d_adj
            rec['net_B_30d_adj'] = 30.0 * net_1d_adj
        else:
            for k in ['net_B_7d', 'net_B_30d', 'net_B_7d_adj', 'net_B_30d_adj']:
                rec[k] = np.nan

        # 分档 / 元信息
        rec['sigma_pct'] = sig * 100.0 if np.isfinite(sig) else np.nan
        rec['sigma_bucket'] = s_bucket(sig) if np.isfinite(sig) else ''
        out_rows.append(rec)

    # ---- 写逐池 CSV（原列 + 新列追加）----
    fieldnames = list(out_rows[0].keys())
    with open(OUT_CSV, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in out_rows:
            w.writerow({k: ('' if (isinstance(v, float) and np.isnan(v)) else v) for k, v in r.items()})
    print(f"[pools] 修正口径逐池表 {len(out_rows)} 行 -> {OUT_CSV}")

    # ---- 汇总（主流 462 vs 全量）----
    def sub(cond):
        return [r for r in out_rows if cond(r)]

    main_rows = sub(lambda r: str(r.get('is_main')) == '1')
    all_rows = out_rows

    def stat(col, subset):
        vals = [fin(r[col]) for r in subset]
        return dict(median=median(vals), mean=mean(vals), pos_frac=pos_frac(vals), n=int(len([v for v in vals if np.isfinite(v)])))

    summary = {'IL_ADJ': IL_ADJ, 'F_HI_30': F_HI_30, 'ALPHA': ALPHA,
               'fA_7d': fA(7.0), 'fA_30d': fA(30.0),
               'n_total': len(out_rows), 'n_main': len(main_rows)}

    # 主锚验收（主流 462）
    summary['anchor_main'] = dict(
        net_1d=stat('net_1d', main_rows),
        net_1d_adj=stat('net_1d_adj', main_rows),
        fee_cover=stat('fee_cover', main_rows))

    # 口径 A/B（主流 462）
    summary['caliber_main'] = {}
    for k in ['net_A_7d_lo', 'net_A_7d_hi', 'net_A_30d_lo', 'net_A_30d_hi',
              'net_A_7d_lo_adj', 'net_A_7d_hi_adj', 'net_A_30d_lo_adj', 'net_A_30d_hi_adj',
              'net_B_7d', 'net_B_30d', 'net_B_7d_adj', 'net_B_30d_adj']:
        summary['caliber_main'][k] = stat(k, main_rows)

    # σ 分档（主流 + 全量两套都出）
    for label, subset in [('main', main_rows), ('all', all_rows)]:
        sb = {}
        for b in ['<50%', '50-100%', '100-200%', '>=200%']:
            g = [r for r in subset if r.get('sigma_bucket') == b]
            sb[b] = dict(
                n=int(len(g)),
                net_1d=stat('net_1d', g),
                net_1d_adj=stat('net_1d_adj', g),
                fee_cover=stat('fee_cover', g),
                fee_ceil_daily=stat('fee_ceil_daily_d1', g),
                E_il_1d=stat('E_il_1d', g),
                y_full=stat('y_full_daily', g))
        summary[f'sigma_buckets_{label}'] = sb

    # protocol 分档（主流 + 全量）
    for label, subset in [('main', main_rows), ('all', all_rows)]:
        ps = {}
        for r in subset:
            p = str(r.get('protocol') or 'unknown')
            ps.setdefault(p, []).append(r)
        psum = {}
        for p, g in ps.items():
            psum[p] = dict(n=int(len(g)),
                           net_1d=stat('net_1d', g),
                           net_1d_adj=stat('net_1d_adj', g),
                           fee_cover=stat('fee_cover', g),
                           y_full=stat('y_full_daily', g))
        summary[f'protocol_buckets_{label}'] = psum

    # ---- 稳池优选清单：σ<100% & is_main，按 net_1d 降序 ----
    stable = [r for r in out_rows
              if str(r.get('is_main')) == '1'
              and np.isfinite(fin(r.get('sigma_used')))
              and fin(r.get('sigma_used')) < 1.0]
    stable_sorted = sorted(stable, key=lambda r: -fin(r['net_1d']))

    short_cols = ['rank', 'chain', 'address', 'protocol', 'method', 'sigma_pct',
                  'y_full_daily', 'fee_ceil_daily_d1', 'E_il_1d', 'E_il_7d', 'E_il_30d',
                  'net_1d', 'net_1d_adj', 'fee_cover', 'net_A_30d_lo', 'net_A_30d_hi',
                  'net_B_30d', 'pin_30d_d1', 'n_days', 'n_fee_tvl_days', 'tvl_null_rate', 'fee_null_rate']
    with open(OUT_SHORT, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=short_cols, extrasaction='ignore')
        w.writeheader()
        for i, r in enumerate(stable_sorted, 1):
            row = dict(r)
            row['rank'] = i
            w.writerow({k: ('' if (isinstance(row.get(k), float) and np.isnan(row.get(k))) else row.get(k)) for k in short_cols})
    print(f"[shortlist] 稳池优选清单 {len(stable_sorted)} 池（σ<100% & is_main）-> {OUT_SHORT}")

    summary['stable_shortlist'] = dict(
        n=int(len(stable_sorted)),
        n_pos=int(sum(1 for r in stable_sorted if fin(r['net_1d']) > 0)),
        n_neg=int(sum(1 for r in stable_sorted if fin(r['net_1d']) <= 0)),
        net_1d=stat('net_1d', stable_sorted),
        net_1d_adj=stat('net_1d_adj', stable_sorted),
        fee_cover=stat('fee_cover', stable_sorted))

    with open(OUT_JSON, 'w') as f:
        json.dump(summary, f, indent=2, default=float)

    # ---- 控制台（自检）----
    print("\n" + "=" * 100)
    print("自检（主流 462 池）")
    print("=" * 100)
    a = summary['anchor_main']
    print(f"  net_1d       中位={a['net_1d']['median']*100:+.3f}%  转正={a['net_1d']['pos_frac']*100:.1f}%  (应≈-0.97% / 36.6%)")
    print(f"  net_1d_adj   中位={a['net_1d_adj']['median']*100:+.3f}%  转正={a['net_1d_adj']['pos_frac']*100:.1f}%  (IL×1.26 后更负)")
    print(f"  fee_cover    中位={a['fee_cover']['median']:.3f}  (应≈0.586)")
    c = summary['caliber_main']
    print("  口径 A 30d lo/hi:", f"{c['net_A_30d_lo']['median']*100:+.2f}% / {c['net_A_30d_hi']['median']*100:+.2f}%",
          f"(adj {c['net_A_30d_lo_adj']['median']*100:+.2f}% / {c['net_A_30d_hi_adj']['median']*100:+.2f}%)")
    print("  口径 B 30d:", f"{c['net_B_30d']['median']*100:+.2f}%", f"(adj {c['net_B_30d_adj']['median']*100:+.2f}%)",
          f"≈30×net_1d={30*a['net_1d']['median']*100:+.2f}%")
    print("\n  σ 分档（主流 / 每日净收益 + 转正）：")
    for b in ['<50%', '50-100%', '100-200%', '>=200%']:
        m = summary['sigma_buckets_main'][b]
        print(f"    σ{b:<10} n={m['n']:>3}  net_1d={m['net_1d']['median']*100:+.2f}%  转正={m['net_1d']['pos_frac']*100:.1f}%  "
              f"net_1d_adj={m['net_1d_adj']['median']*100:+.2f}%  fee_cover={m['fee_cover']['median']:.3f}")
    print("\n  protocol 分档（主流）：")
    for p, v in sorted(summary['protocol_buckets_main'].items(), key=lambda kv: -kv[1]['n']):
        print(f"    {p:<16} n={v['n']:>3}  net_1d={v['net_1d']['median']*100:+.3f}%  转正={v['net_1d']['pos_frac']*100:.1f}%  fee_cover={v['fee_cover']['median']:.3f}")
    s = summary['stable_shortlist']
    print(f"\n  稳池优选（σ<100% & is_main）：{s['n']} 池，转正 {s['n_pos']}，net_1d 中位 {s['net_1d']['median']*100:+.3f}%")

    print(f"\nsaved -> {OUT_CSV}\n         {OUT_JSON}\n         {OUT_SHORT}")


if __name__ == '__main__':
    main()
