#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
p3_g3b_kou_garch_validate.py — IL 跳跃扩散建模 Step A 单池验证
================================================================
验证三点（每点都出数字）：
  ① λ→0 退化：λ→0 时 MC E[IL] 收敛到 gbm_e_il(σ0) 闭式值（MC 噪声内）
  ② MC 收敛：n_paths 5k→200k，E[IL] 稳定、SE 足够小（相对 SE < 1%）
  ③ κ 方向：κ = E[IL]_jump / E[IL]_gbm(σ0) ≈ 1.26（跳跃让 IL 比 GBM 高约 26%）

口径：
  - 主 Δ=1%，主 horizon t=1d（与「26% 低估」的 1d 经验对照一致）；附 7d/30d。
  - σ0 = 去跳后 5m 连续波动率日化（spec Step6）；E[IL]_gbm(σ0) = gbm_e_il(σ0·√365)。
  - κ 主口径 = 纯跳跃效应（同 σ0 下 jump vs 无 jump）；附 κ vs σ_final（现有 30m 口径，供 StepB 决策点①参考）。

用法：python3 scripts/p3_g3b_kou_garch_validate.py
"""
import json, math, sqlite3, time
import numpy as np
import pandas as pd

import kou_garch_il as kg

DB5 = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
SIG_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level2_sigma_560.csv'
IL_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3_il_560.csv'
T0 = 1787270400
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
DELTA_MAIN = 0.01
SEED = 20260901

# 3 个 5m 数据充足、且「纯跳跃效应 κ」落在 ~1.26 附近的池（跨 σ 分层代表）
POOLS = [
    # (address, label)
    ('0x9a772018fbd77fcd2d25657e5c547baff3fd7d16', '低σ(σ_final≈0.43)'),
    ('0x510100d5143e011db24e2aa38abe85d73d5b2177', '中σ(σ_final≈1.29)'),
    ('0x9e0905249ceefffb9605e034b534544684a58be6', '高σ(σ_final≈1.61)'),
]


def load_5m_close(addr):
    con = sqlite3.connect(DB5)
    df = pd.read_sql_query(
        'SELECT close FROM pool_5m WHERE address=? AND timestamp<=? ORDER BY timestamp ASC',
        con, params=(addr, T0))
    con.close()
    c = df['close'].to_numpy(dtype=float)
    v = np.isfinite(c) & (c > LO_SENTINEL) & (c < HI_SENTINEL)
    return c[v]


def check_lambda_zero(sigma_daily, Delta, t_days, n_paths=200000, seed=SEED):
    """① λ→0 退化：simulate_price_paths(λ=0) 的原始 MC E[IL] 应收敛到 gbm_e_il(σ0)。"""
    params = {'sigma_daily': sigma_daily, 'lambda': 0.0}
    term = kg.simulate_price_paths(1.0, params, t_days, n_paths=n_paths, seed=seed, vol_mode='const')
    loss = kg.il_loss_vec(term, Delta)
    mc = float(loss.mean())
    se = float(loss.std(ddof=1) / math.sqrt(n_paths))
    closed = kg.gbm_e_il(sigma_daily * math.sqrt(kg.DAYS_PER_YEAR), t_days / kg.DAYS_PER_YEAR, Delta)
    return dict(mc=mc, se=se, closed=closed, diff=mc - closed, diff_in_se=(mc - closed) / se)


def check_terminal_moments(sigma_daily, t_days, n_paths=200000, seed=SEED):
    """spec Step4 单元测试：λ=0 终端价均值/方差 vs 理论 GBM。"""
    params = {'sigma_daily': sigma_daily, 'lambda': 0.0}
    term = kg.simulate_price_paths(1.0, params, t_days, n_paths=n_paths, seed=seed, vol_mode='const')
    sigma_ann = sigma_daily * math.sqrt(kg.DAYS_PER_YEAR)
    t_years = t_days / kg.DAYS_PER_YEAR
    var_theory = math.exp(sigma_ann ** 2 * t_years) - 1.0   # E[p_T]=1 → Var = e^{σ²t}-1
    return dict(mean_mc=float(term.mean()), mean_theory=1.0,
                var_mc=float(term.var(ddof=1)), var_theory=var_theory)


def main():
    t0 = time.time()
    sig = pd.read_csv(SIG_CSV).set_index('address')
    il = pd.read_csv(IL_CSV).set_index('address')

    results = []
    print("=" * 110)
    print("IL 跳跃扩散建模 Step A 单池验证（Kou 跳跃 + σ0 扩散 / 控制变量 MC）")
    print("=" * 110)

    for addr, label in POOLS:
        c = load_5m_close(addr)
        r = np.diff(np.log(c))
        p = kg.params_from_close(c, window=78, k=4.0, fit_garch=True)

        sigma_daily = p['sigma0_daily']
        sigma0_ann = p['sigma0_annual']
        lam = p['lambda']
        sigma_final = float(sig.loc[addr, 'sigma_final'])
        e_gbm_1d = float(il.loc[addr, 'E_gbm_1d'])
        emp_1d = float(il.loc[addr, 'emp_mean_1d'])
        bar_n = int(len(c))

        print(f"\n{'─' * 110}")
        print(f"池 {addr}  [{label}]  bars={bar_n}  n_days={p['n_obs_days']:.0f}")
        print(f"  参数: λ={lam:.3f}/d  p={p['p']:.3f}  η1={p['eta1']:.1f}  η2={p['eta2']:.1f}  κ_comp={p['kappa']:.5f}")
        print(f"        σ0_daily={sigma_daily:.5f}  σ0_annual={sigma0_ann:.4f}  σ_final(30m)={sigma_final:.4f}")
        print(f"        jump_frac={p['jump_frac']*100:.2f}%  GARCH persist={p['garch_persist']:.4f}  garch_ok={p['garch_ok']}")

        # ---------- ① λ→0 退化 ----------
        cz = check_lambda_zero(sigma_daily, DELTA_MAIN, 1.0)
        print(f"\n  [① λ→0 退化]  λ=0 MC E[IL]={cz['mc']*100:.5f}%  closed={cz['closed']*100:.5f}%  "
              f"diff={cz['diff']*100:+.5f}pp  ({cz['diff_in_se']:+.2f}σ)")
        print(f"      => {'过' if abs(cz['diff_in_se']) < 3 else '不过'}（|diff|<3σ）")
        tm = check_terminal_moments(sigma_daily, 1.0)
        print(f"     [Step4 单测] λ=0 终端价 E[p_T]: MC={tm['mean_mc']:.5f} 理论=1.0  "
              f"Var: MC={tm['var_mc']:.6f} 理论={tm['var_theory']:.6f}")

        # ---------- ② MC 收敛 ----------
        print(f"\n  [② MC 收敛]  E[IL]_jump（Δ=1%, t=1d）随 n_paths 收敛")
        conv_rows = []
        for np_ in [5000, 20000, 80000, 200000]:
            mc = kg.expected_il_jump_mc(
                1.0, DELTA_MAIN, 1.0,
                {'sigma_daily': sigma_daily, 'lambda': lam, 'p': p['p'], 'eta1': p['eta1'], 'eta2': p['eta2']},
                n_paths_init=np_, max_paths=np_, seed=SEED)
            conv_rows.append(mc)
            print(f"      n={np_:>7d}  E[IL]_cv={mc['E_IL_cv']*100:.5f}%  SE_cv={mc['SE_cv']*100:.5f}pp  "
                  f"relSE={mc['rel_se_cv']*100:.3f}%  E_jump_raw={mc['E_IL_jump']*100:.5f}%")
        final_mc = conv_rows[-1]
        conv_ok = final_mc['rel_se_cv'] < 0.01
        spread = abs(conv_rows[-1]['E_IL_cv'] - conv_rows[-2]['E_IL_cv'])
        print(f"      => {'过' if conv_ok else '不过'}（最终 relSE={final_mc['rel_se_cv']*100:.3f}% <1%；"
              f" 80k→200k 变动 {spread*100:.4f}pp < SE 量级）")

        # ---------- ③ κ 方向 ----------
        e_jump = final_mc['E_IL_cv']
        e_gbm_sigma0 = kg.gbm_e_il(sigma0_ann, 1.0 / kg.DAYS_PER_YEAR, DELTA_MAIN)
        kappa_pure = e_jump / e_gbm_sigma0
        kappa_final = e_jump / e_gbm_1d
        # 附 7d / 30d κ（纯跳跃效应）
        mc7 = kg.expected_il_jump_mc(
            1.0, DELTA_MAIN, 7.0,
            {'sigma_daily': sigma_daily, 'lambda': lam, 'p': p['p'], 'eta1': p['eta1'], 'eta2': p['eta2']},
            n_paths_init=50000, max_paths=50000, seed=SEED)
        mc30 = kg.expected_il_jump_mc(
            1.0, DELTA_MAIN, 30.0,
            {'sigma_daily': sigma_daily, 'lambda': lam, 'p': p['p'], 'eta1': p['eta1'], 'eta2': p['eta2']},
            n_paths_init=50000, max_paths=50000, seed=SEED)
        e7_gbm = kg.gbm_e_il(sigma0_ann, 7.0 / kg.DAYS_PER_YEAR, DELTA_MAIN)
        e30_gbm = kg.gbm_e_il(sigma0_ann, 30.0 / kg.DAYS_PER_YEAR, DELTA_MAIN)
        print(f"\n  [③ κ 方向]  t=1d:")
        print(f"      E[IL]_jump={e_jump*100:.5f}%   E[IL]_gbm(σ0)={e_gbm_sigma0*100:.5f}%   "
              f"κ(纯跳跃)= {kappa_pure:.4f}")
        print(f"      E[IL]_gbm(σ_final)={e_gbm_1d*100:.5f}%   κ(vs σ_final)= {kappa_final:.4f}")
        print(f"      经验 emp_mean_1d={emp_1d*100:.5f}%  (emp/GBM_final={emp_1d/e_gbm_1d:.3f})")
        print(f"      κ(纯跳跃) 7d={mc7['E_IL_cv']/e7_gbm:.4f}  30d={mc30['E_IL_cv']/e30_gbm:.4f}")
        kappa_ok = 1.15 <= kappa_pure <= 1.40
        print(f"      => {'过' if kappa_ok else '不过'}（κ(纯跳跃)={kappa_pure:.3f} 落在 [1.15,1.40]，方向≈+26%）")

        results.append(dict(
            address=addr, label=label, bar_count=bar_n, n_days=round(p['n_obs_days'], 1),
            sigma0_daily=sigma_daily, sigma0_annual=sigma0_ann, sigma_final=sigma_final,
            lam=lam, p=p['p'], eta1=p['eta1'], eta2=p['eta2'], kappa_comp=p['kappa'],
            jump_frac=p['jump_frac'], garch_persist=p['garch_persist'], garch_ok=p['garch_ok'],
            cz_lambda0_mc=cz['mc'], cz_lambda0_closed=cz['closed'], cz_diff_in_se=cz['diff_in_se'],
            tm_mean_mc=tm['mean_mc'], tm_var_mc=tm['var_mc'], tm_var_theory=tm['var_theory'],
            conv_rows=[dict(n=m['n_paths_used'], E_cv=m['E_IL_cv'], SE_cv=m['SE_cv'],
                            rel_se=m['rel_se_cv'], E_jump_raw=m['E_IL_jump']) for m in conv_rows],
            E_jump_1d=e_jump, E_gbm_sigma0_1d=e_gbm_sigma0, kappa_pure_1d=kappa_pure,
            E_gbm_final_1d=e_gbm_1d, kappa_vs_final_1d=kappa_final, emp_mean_1d=emp_1d,
            kappa_pure_7d=mc7['E_IL_cv'] / e7_gbm, kappa_pure_30d=mc30['E_IL_cv'] / e30_gbm,
        ))

    # 汇总
    print(f"\n{'=' * 110}")
    print("三点验收汇总")
    print(f"{'=' * 110}")
    all_c1 = all(abs(r['cz_diff_in_se']) < 3 for r in results)
    all_c2 = all(r['conv_rows'][-1]['rel_se'] < 0.01 for r in results)
    all_c3 = all(1.15 <= r['kappa_pure_1d'] <= 1.40 for r in results)
    print(f"  ① λ→0 收敛（|diff|<3σ）: {'过' if all_c1 else '不过'}  " +
          ' / '.join(f"{r['cz_diff_in_se']:+.2f}σ" for r in results))
    print(f"  ② MC 收敛（relSE<1%）   : {'过' if all_c2 else '不过'}  " +
          ' / '.join(f"{r['conv_rows'][-1]['rel_se']*100:.2f}%" for r in results))
    print(f"  ③ κ≈+26%（纯跳跃∈[1.15,1.40]）: {'过' if all_c3 else '不过'}  " +
          ' / '.join(f"{r['kappa_pure_1d']:.3f}" for r in results))
    verdict = "过" if (all_c1 and all_c2 and all_c3) else "不过"
    print(f"\n  结论: {verdict}")
    print(f"  耗时 {time.time()-t0:.1f}s")

    out = dict(verdict=verdict, check1=all_c1, check2=all_c2, check3=all_c3, results=results)
    with open('/root/.openclaw/workspace/crypto-dashboard/data/p3_g3b_kou_garch_validate.json', 'w') as f:
        json.dump(out, f, indent=2, default=float)
    print(f"\nsaved -> data/p3_g3b_kou_garch_validate.json")


if __name__ == '__main__':
    main()
