#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3 第 8 关「rebalance 触发规则」—— 缩范围重试（2026-09-05，3 代表池 × 3 方案）
====================================================================================
第 1 次落地超时失败（卡 κ 口径）。本次换策略：范围缩小 + 口径定死，快速出最小结果。

口径（定死，照此执行）：
  1) 价格路径 = full-Kou 模拟：σ0 扩散 + Kou 跳跃，vol_mode='garch'（与
     kou_garch_il.simulate_price_paths(vol_mode='garch') 逐字一致的递推，但返回完整路径）。
  2) IL 在出界价直接用 il_loss_vec 算（full-Kou 路径的 IL 已含跳跃效应），【不再乘 κ】。
  3) κ 只用于解析式 gbm_e_il(σ0) 的「对照口径」E[IL_Kou] = gbm_e_il(σ0) × κ，
     不进入模拟路径的 IL。预注册基准 net_B 的 κ 用逐池 kappa_diffusion（与 L6 CSV 一致）。
  4) 自检口径：hysteresis=0 + 最小间隔 1h + 检查 1h（= 方案 B）时，
     net 收益应退化到「预注册基准」（L6 出界即再平衡 net_B）±1%。

范围：只跑 3 个代表池 × 3 个方案，Δ=1% 为主（时间够再补 Δ=5%）。

3 个代表池（硬编码参数，来自 p3_level3b_kou_garch_params_560.csv + L6 成本口径）：
  s043 低σ BSC : sigma0_daily=0.021655 lambda=2.6457 p=0.536 eta1=132.15 eta2=119.51
                 omega=0.01142 alpha=0.07770 beta=0.91698 y_full_daily=0.0004250
                 gas_per_rebal_usd=0.588825 slip_bps=0.001
  s129 中σ ETH : sigma0_daily=0.10283 lambda=2.1862 p=0.3698 eta1=27.585 eta2=27.939
                 omega=0.006038 alpha=0.042481 beta=0.940662 y_full_daily=0.00018035
                 gas_per_rebal_usd=6.98013 slip_bps=0.0035
  s161 高σ ETH : sigma0_daily=0.13241 lambda=2.4568 p=0.4302 eta1=23.739 eta2=22.460
                 omega=0.010958 alpha=0.09 beta=0.892 y_full_daily=0.00023850
                 gas_per_rebal_usd=6.98013 slip_bps=0.0035

3 个方案：
  A 推荐（Claude 主方案）：检查 1h + hysteresis=0.25Δ + 最小间隔按 Δ 分层（Δ=1%→1h）
  B 预注册基准           ：检查 1h + hysteresis=0     + 最小间隔 1h
  C 保守                 ：检查 4h + hysteresis=0.5Δ  + 最小间隔 24h

路径数 n_paths=5000，vol_mode='garch'，固定随机种子 seed=42。

rebalance 状态机（逐路径，向量化过 paths 维度）：
  - 头寸有「中心价 C」（初始 1），带 = [C(1-Δ), C(1+Δ)]。
  - fee 只在带内累积：rate = y_full_daily × ε(Δ) × CAPTURE[Δ]（/天，fraction）。
  - 触发带（含 hysteresis）：[C(1-Δ_eff), C(1+Δ_eff)]，Δ_eff = Δ×(1+hysteresis)。
  - 检查时刻（每 check_h 小时）：若 (距上次 rebalance ≥ 最小间隔) 且 价出触发带，
    则 rebalance：结算 IL=il_loss_vec(P/C, Δ)（用真实带宽 Δ，不乘 κ），C←P。
  - 期末 t=30 结算最后未平头寸的 IL（mark-to-market），不计入 n_rebalance。
  - net = fee - ΣIL - gas - slippage；gas=n_reb×gas_per_rebal_usd/$100；slippage=n_reb×0.5×slip_bps。

产出：
  - data/p3_level8_rebalance_trigger_3x3.csv        （3 池 × 3 方案逐行指标）
  - data/p3_level8_rebalance_trigger_summary.json    （含自检：B 退化到预注册基准）
"""
import csv, json, math, os, sys
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kou_garch_il import il_loss_vec, gbm_e_il, BARS_PER_DAY, DAYS_PER_YEAR, _sample_kou, _kou_kappa

BASE = '/root/.openclaw/workspace/crypto-dashboard'
HORIZON_DAYS = 30.0
DT_DAYS = 1.0 / BARS_PER_DAY          # 5 分钟步长（天）
N_STEPS = int(round(HORIZON_DAYS / DT_DAYS))   # 8640
N_PATHS = 5000
SEED = 42
REF_CAPITAL = 100.0                   # 本金 $100（与 L6 一致）
SWAP_FRACTION = 0.5

DELTA = 0.01                          # 主口径 Δ=1%
CAPTURE = {0.005: 0.18, 0.01: 0.45, 0.02: 0.63, 0.05: 1.00}


def epsilon(d):
    pa, pb = 1.0 - d, 1.0 + d
    denom = 2.0 - 1.0 / math.sqrt(pb) - math.sqrt(pa)
    return 2.0 / denom if denom > 0 else np.nan


# ---- 3 代表池（硬编码）----
POOLS = {
    's043': dict(chain='bsc', name='低σ BSC', sigma0_daily=0.021655, lam=2.6457, p=0.536,
                 eta1=132.15, eta2=119.51, omega=0.01142, alpha=0.07770, beta=0.91698,
                 y_full_daily=0.0004250, gas_per_rebal_usd=0.588825, slip_bps=0.001),
    's129': dict(chain='eth', name='中σ ETH', sigma0_daily=0.10283, lam=2.1862, p=0.3698,
                 eta1=27.585, eta2=27.939, omega=0.006038, alpha=0.042481, beta=0.940662,
                 y_full_daily=0.00018035, gas_per_rebal_usd=6.98013, slip_bps=0.0035),
    's161': dict(chain='eth', name='高σ ETH', sigma0_daily=0.13241, lam=2.4568, p=0.4302,
                 eta1=23.739, eta2=22.460, omega=0.010958, alpha=0.09, beta=0.892,
                 y_full_daily=0.00023850, gas_per_rebal_usd=6.98013, slip_bps=0.0035),
}

# ---- 3 方案（check_h=检查间隔小时, hysteresis=Δ 的倍数, min_h=最小间隔小时）----
SCHEMES = {
    'A': dict(check_h=1.0, hysteresis=0.25, min_h=1.0),
    'B': dict(check_h=1.0, hysteresis=0.0,  min_h=1.0),
    'C': dict(check_h=4.0, hysteresis=0.5,  min_h=24.0),
}

# ---- 预注册基准：L6 逐池 net_B / n_exit / kappa_diffusion（按地址读取）----
POOL_ADDR = {
    's043': '0x62fcb3c1794fb95bd8b1a97f6ad5d8a7e4943a1e',
    's129': '0x510100d5143e011db24e2aa38abe85d73d5b2177',
    's161': '0x9e0905249ceefffb9605e034b534544684a58be6',
}
L6_CSV = f'{BASE}/data/p3_level6_cost_net_560.csv'


def load_preregistered():
    """读 L6 逐池预注册基准：net_B（出界即再平衡）、n_exit、kappa_diffusion。"""
    idx = {}
    with open(L6_CSV, newline='') as f:
        for r in csv.DictReader(f):
            if r['address'] in POOL_ADDR.values():
                idx[r['address']] = r
    out = {}
    for pid, addr in POOL_ADDR.items():
        r = idx.get(addr)
        if not r:
            out[pid] = None
            continue
        def f(k):
            v = r.get(k, '')
            try:
                return float(v)
            except (TypeError, ValueError):
                return np.nan
        out[pid] = dict(net_B=f('net_B'), n_exit=f('n_exit_30d_d1'),
                        kappa=f('kappa_diffusion'), il_B=f('il_B'), fee_B=f('fee_B'))
    return out


# ---- full-Kou GARCH 完整路径仿真（与 simulate_price_paths(vol_mode='garch') 逐字一致，返回全路径）----
def simulate_full_paths(pool, n_paths, seed, horizon_days=HORIZON_DAYS, dt_days=DT_DAYS):
    rng = np.random.default_rng(seed)
    lam = pool['lam']; p = pool['p']; eta1 = pool['eta1']; eta2 = pool['eta2']
    kappa = _kou_kappa(p, eta1, eta2)          # 跳跃漂移补偿 E[e^Y-1]
    sigma_daily = pool['sigma0_daily']
    omega = pool['omega']; alpha = pool['alpha']; beta = pool['beta']
    n_steps = int(round(horizon_days / dt_days))
    sqrt_dt = math.sqrt(dt_days)
    lam_dt = lam * dt_days
    sigma_bar = sigma_daily / math.sqrt(BARS_PER_DAY)
    sig2 = np.full(n_paths, sigma_bar ** 2)
    X = np.zeros(n_paths)
    paths = np.empty((n_paths, n_steps + 1), dtype=np.float64)
    paths[:, 0] = 1.0
    for t in range(n_steps):
        Z = rng.standard_normal(n_paths)
        eps = np.sqrt(sig2) * sqrt_dt * Z
        drift = -lam_dt * kappa - 0.5 * sig2
        X = X + drift + np.sqrt(sig2) * sqrt_dt * Z
        if lam_dt > 0:
            nj = rng.poisson(lam_dt, n_paths)
            for jc in np.unique(nj[nj > 0]):
                idx = np.where(nj == jc)[0]
                X[idx] += _sample_kou(rng, idx.size * jc, p, eta1, eta2).reshape(idx.size, jc).sum(axis=1)
        sig2 = omega + alpha * (eps ** 2) + beta * sig2
        sig2 = np.maximum(sig2, 1e-30)
        paths[:, t + 1] = np.exp(X)
    return paths


def run_scheme(pool, scheme, paths, delta=DELTA):
    """在给定全路径上跑 rebalance 状态机，返回逐路径指标 dict。"""
    h = scheme['hysteresis']
    check_steps = int(round(scheme['check_h'] / 24.0 / DT_DAYS))   # 检查间隔（步）
    min_steps = int(round(scheme['min_h'] / 24.0 / DT_DAYS))       # 最小间隔（步）
    d_eff = delta * (1.0 + h)                                      # 触发半宽（含 hysteresis）

    n_paths = paths.shape[0]
    center = np.ones(n_paths)                 # 当前头寸中心价
    last_reb = np.full(n_paths, -min_steps)   # 上次 rebalance 步（初始可触发）
    fee = np.zeros(n_paths)
    il = np.zeros(n_paths)
    n_reb = np.zeros(n_paths)
    in_band_days = np.zeros(n_paths)

    r_fee = pool['y_full_daily'] * epsilon(delta) * CAPTURE[delta]   # /天 fraction
    lo = center * (1.0 - delta)
    hi = center * (1.0 + delta)

    for t in range(1, N_STEPS + 1):
        P = paths[:, t]
        in_band = (P >= lo) & (P <= hi)
        fee += r_fee * DT_DAYS * in_band
        in_band_days += DT_DAYS * in_band
        if t % check_steps == 0:
            eligible = (t - last_reb) >= min_steps
            trigger = eligible & ((P < center * (1.0 - d_eff)) | (P > center * (1.0 + d_eff)))
            if trigger.any():
                ratio = P[trigger] / center[trigger]
                il[trigger] += il_loss_vec(ratio, delta)
                center[trigger] = P[trigger]
                last_reb[trigger] = t
                n_reb[trigger] += 1.0
                lo = center * (1.0 - delta)
                hi = center * (1.0 + delta)

    # 期末结算最后未平头寸 IL（mark-to-market），不计入 n_rebalance
    P_end = paths[:, -1]
    il += il_loss_vec(P_end / center, delta)

    gas_frac = n_reb * pool['gas_per_rebal_usd'] / REF_CAPITAL
    slippage = n_reb * SWAP_FRACTION * pool['slip_bps']
    net = fee - il - gas_frac - slippage
    capture_ratio = in_band_days / HORIZON_DAYS

    return dict(net=net, fee=fee, il=il, n_rebalance=n_reb, gas_frac=gas_frac,
                slippage=slippage, time_in_band=capture_ratio,
                r_fee_daily=r_fee, fee_full=r_fee * HORIZON_DAYS)


def summarize(res):
    def q(a):
        a = np.asarray(a, dtype=float)
        return dict(median=float(np.median(a)), mean=float(a.mean()),
                    p5=float(np.percentile(a, 5)), p95=float(np.percentile(a, 95)))
    return dict(
        net=q(res['net']),
        n_rebalance=float(res['n_rebalance'].mean()),
        gas_frac=float(res['gas_frac'].mean()),
        time_in_band=float(res['time_in_band'].mean()),
        capture_ratio=float(res['time_in_band'].mean()),
        fee_mean=float(res['fee'].mean()),
        il_mean=float(res['il'].mean()),
    )


def main():
    prereg = load_preregistered()
    print(f'[g8] 预注册基准(L6 net_B): ' +
          ' '.join(f"{pid}={prereg[pid]['net_B']*100:+.2f}%" for pid in POOLS))

    rows = []
    paths_cache = {}
    for pid, pool in POOLS.items():
        paths = simulate_full_paths(pool, N_PATHS, SEED)
        paths_cache[pid] = paths
        print(f'[g8] {pid} {pool["name"]} 路径仿真完成 shape={paths.shape}')
        for sid, scheme in SCHEMES.items():
            res = run_scheme(pool, scheme, paths)
            s = summarize(res)
            row = dict(pool=pid, pool_name=pool['name'], scheme=sid,
                       check_h=scheme['check_h'], hysteresis=scheme['hysteresis'],
                       min_h=scheme['min_h'], delta=DELTA,
                       net_median=s['net']['median'], net_mean=s['net']['mean'],
                       net_p5=s['net']['p5'], net_p95=s['net']['p95'],
                       n_rebalance=s['n_rebalance'], gas_frac=s['gas_frac'],
                       time_in_band=s['time_in_band'], capture_ratio=s['capture_ratio'],
                       fee_mean=s['fee_mean'], il_mean=s['il_mean'])
            rows.append(row)
            print(f'    {sid}: net median={s["net"]["median"]*100:+.2f}% '
                  f'mean={s["net"]["mean"]*100:+.2f}% CI[{s["net"]["p5"]*100:+.2f}%,{s["net"]["p95"]*100:+.2f}%] '
                  f'n_reb={s["n_rebalance"]:.1f} gas={s["gas_frac"]*100:.2f}% '
                  f'tib={s["time_in_band"]*100:.1f}%')

    # ---- 自检：方案 B net(mean) vs 预注册基准 net_B ----
    selfcheck = []
    for pid in POOLS:
        rowB = next(r for r in rows if r['pool'] == pid and r['scheme'] == 'B')
        pb = prereg[pid]
        if pb and np.isfinite(pb['net_B']) and np.isfinite(rowB['net_mean']):
            dev_pp = (rowB['net_mean'] - pb['net_B']) * 100.0
            dev_rel = dev_pp / abs(pb['net_B']) if pb['net_B'] != 0 else np.nan
            ok = abs(dev_pp) <= 1.0
            selfcheck.append(dict(pool=pid, net_B_prereg=pb['net_B'], net_B_sim=rowB['net_mean'],
                                  dev_pp=dev_pp, dev_rel_pct=dev_rel, within_1pp=bool(ok),
                                  n_exit_prereg=pb['n_exit'], n_reb_sim=rowB['n_rebalance'],
                                  il_B_prereg=pb['il_B'], il_sim=rowB['il_mean']))
            print(f'[selfcheck] {pid} B: net_sim={rowB["net_mean"]*100:+.2f}% vs '
                  f'net_B_prereg={pb["net_B"]*100:+.2f}% dev={dev_pp:+.2f}pp '
                  f'(rel {dev_rel:+.2f}%)  n_exit={pb["n_exit"]:.0f} n_reb_sim={rowB["n_rebalance"]:.1f} '
                  f'il_B={pb["il_B"]*100:.2f}% il_sim={rowB["il_mean"]*100:.2f}%')

    # ---- 落盘 CSV ----
    fieldnames = ['pool', 'pool_name', 'scheme', 'check_h', 'hysteresis', 'min_h', 'delta',
                  'net_median', 'net_mean', 'net_p5', 'net_p95', 'n_rebalance', 'gas_frac',
                  'time_in_band', 'capture_ratio', 'fee_mean', 'il_mean']
    out_csv = f'{BASE}/data/p3_level8_rebalance_trigger_3x3.csv'
    with open(out_csv, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k) for k in fieldnames})
    print(f'[g8] 逐行表 -> {out_csv}')

    summary = dict(level=8, title='rebalance 触发规则', horizon_days=HORIZON_DAYS,
                   n_paths=N_PATHS, seed=SEED, delta=DELTA, ref_capital=REF_CAPITAL,
                   pools=POOL_ADDR, schemes=SCHEMES, rows=rows, selfcheck=selfcheck)
    out_json = f'{BASE}/data/p3_level8_rebalance_trigger_summary.json'
    with open(out_json, 'w') as f:
        json.dump(summary, f, indent=2, default=lambda o: (None if isinstance(o, float) and np.isnan(o) else (float(o) if isinstance(o, (np.floating,)) else str(o))))
    print(f'[g8] summary -> {out_json}')

    # ---- 打印 3×3 对比表 ----
    print('\n' + '=' * 100)
    print('P3 第 8 关 3 池 × 3 方案对比（Δ=1%，5000 路径，seed=42，$100 本金，30 天）')
    print('=' * 100)
    hdr = f'{"池":<8}{"方案":<6}{"net中位":>10}{"net均值":>10}{"net[5%,95%]":>22}{"n_reb":>7}{"gas%":>8}{"tib%":>7}{"capture":>8}'
    print(hdr)
    for pid in POOLS:
        for sid in SCHEMES:
            r = next(x for x in rows if x['pool'] == pid and x['scheme'] == sid)
            print(f'{pid:<8}{sid:<6}{r["net_median"]*100:>9.2f}%{r["net_mean"]*100:>9.2f}%'
                  f'[{r["net_p5"]*100:>8.1f}%,{r["net_p95"]*100:>8.1f}%]'
                  f'{r["n_rebalance"]:>7.1f}{r["gas_frac"]*100:>7.2f}%{r["time_in_band"]*100:>6.1f}%'
                  f'{r["capture_ratio"]*100:>7.1f}%')
    print('\n自检结论：')
    for sc in selfcheck:
        tag = '✅ 通过(±1pp)' if sc['within_1pp'] else '⚠️ 超出 ±1pp'
        print(f'  {sc["pool"]}: sim {sc["net_B_sim"]*100:+.2f}% vs 预注册 {sc["net_B_prereg"]*100:+.2f}% '
              f'偏差 {sc["dev_pp"]:+.2f}pp ({sc["dev_rel_pct"]:+.2f}%)  {tag}')


if __name__ == '__main__':
    main()
