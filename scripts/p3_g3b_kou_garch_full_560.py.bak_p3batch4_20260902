#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
p3_g3b_kou_garch_full_560.py — IL 跳跃扩散建模 Step B 全量落地（560 池批量估参 + 批量算 κ）
===========================================================================================
目标（CEO 第 4 条全量落地）：
  - 对 560 池逐个估参（Kou 双指数跳跃 + GARCH(1,1)，GARCH 必须做 fit_garch=True）
  - 对每池算 κ = kappa_diffusion（纯跳跃效应，口径定死 = E[IL]_jump / E[IL]_gbm_closed(σ0)）
  - 输出参数表 + κ 表两张 CSV，后台跑完落盘

口径（与 spec + 单池验证一致）：
  - 数据：data/pool_5m_birdeye.db 表 pool_5m（5m close），截到 T0=2026-08-21 00:00 UTC（防未来函数）
  - close 过滤：1e-30 < close < 1e25（LO/HI sentinel，沿用第 3 关口径）
  - 估参：kou_garch_il.params_from_close(fit_garch=True)（window=78, k=4.0 默认）
  - κ：expected_il_jump_mc(p0=1, Delta=0.01, horizon_days=30, 默认收敛参数)
      → kappa_diffusion = E_IL_cv / E_IL_gbm_closed（纯跳跃效应，不引入 σ_final/5m 噪声口径）

边界：
  - 不重写 kou_garch_il.py；GARCH 必须 fit_garch=True
  - 单池 try/except 兜底：失败写 NA 继续，不中断全量
  - 每处理 20 池 flush 打印进度；每 20 池落盘一次（防后台中途崩溃丢全部结果）

用法：
  - 全量：python3 scripts/p3_g3b_kou_garch_full_560.py
  - 冒烟（前 N 池）：python3 scripts/p3_g3b_kou_garch_full_560.py <N>
  - 冒烟（写死测试子集，单池验证 3 池 + 2 高样本池）：python3 scripts/p3_g3b_kou_garch_full_560.py test
"""
import math, sqlite3, sys, time
import numpy as np
import pandas as pd

import kou_garch_il as kg

DB5 = '/root/.openclaw/workspace/crypto-dashboard/data/pool_5m_birdeye.db'
POOL_CSV = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3_il_560.csv'
OUT_PARAMS = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3b_kou_garch_params_560.csv'
OUT_KAPPA = '/root/.openclaw/workspace/crypto-dashboard/data/p3_level3b_kou_garch_kappa_560.csv'

T0 = 1787270400              # 2026-08-21 00:00:00 UTC（防未来函数截断）
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
DELTA = 0.01                 # 主 Δ（口径定死）
HORIZON_DAYS = 30.0          # κ 口径定死 30 天
SEED = 20260901              # 与单池验证一致

# 写死测试子集（Step 2 冒烟）：单池验证 3 池（低/中/高 σ 分层代表，已知 GARCH 拟合正常）
TEST_POOLS = [
    '0x9a772018fbd77fcd2d25657e5c547baff3fd7d16',  # 低σ
    '0x510100d5143e011db24e2aa38abe85d73d5b2177',  # 中σ
    '0x9e0905249ceefffb9605e034b534544684a58be6',  # 高σ
    '0x0459f493ae6ce91953012097ce24f7c851a697c9',  # 高 bar_count（54k）
    '0x08debfc510a2eb0148107da7ab8e96531323f4d4',  # 高 bar_count（102k）
]

PARAMS_COLS = [
    'address', 'lambda', 'p', 'eta1', 'eta2', 'kappa_jump_comp',
    'omega', 'alpha', 'beta', 'garch_persist',
    'sigma0_daily', 'sigma0_annual', 'sigma_inf_daily', 'sigma_inf_annual',
    'n_obs_bars', 'n_obs_days', 'n_jumps', 'jump_frac',
    'p_up', 'up_mean', 'dn_mean', 'eta1_ok', 'garch_ok', 'sample_flag',
]
KAPPA_COLS = [
    'address', 'kappa_diffusion', 'E_IL_jump', 'E_IL_cv', 'E_IL_gbm_mc',
    'E_IL_gbm_closed', 'SE_jump', 'SE_cv', 'rel_se_cv', 'n_paths_used',
]


def load_pool_list(limit=None, test=False):
    """从第 3 关 560 名单取 pool address（去重；CSV 有 1 个重复地址 → 实际 559 唯一）。"""
    df = pd.read_csv(POOL_CSV, usecols=['address', 'bar_count_5m'])
    df = df.drop_duplicates('address').reset_index(drop=True)
    if test:
        addrs = [a for a in TEST_POOLS if a in set(df['address'])]
        return addrs
    if limit:
        df = df.head(limit)
    return list(df['address'])


def load_5m_close(con, address):
    """按 address 拉 5m close（截到 T0），升序，返回 numpy close（过滤 sentinel）。"""
    df = pd.read_sql_query(
        'SELECT close FROM pool_5m WHERE address=? AND timestamp<=? ORDER BY timestamp ASC',
        con, params=(address, T0))
    if len(df) == 0:
        return np.array([], dtype=float)
    c = df['close'].to_numpy(dtype=float)
    valid = np.isfinite(c) & (c > LO_SENTINEL) & (c < HI_SENTINEL)
    return c[valid]


def _f(x):
    """安全转 float，None/NaN/inf → NaN。"""
    try:
        if x is None:
            return float('nan')
        v = float(x)
        return v if math.isfinite(v) else float('nan')
    except (TypeError, ValueError):
        return float('nan')


def _is_nan(x):
    return x is None or (isinstance(x, float) and math.isnan(x))


def main():
    t0 = time.time()
    argv = sys.argv[1:]
    test = (len(argv) > 0 and argv[0] == 'test')
    limit = int(argv[0]) if (len(argv) > 0 and argv[0].isdigit()) else None

    pool_addrs = load_pool_list(limit=limit, test=test)
    n_pools = len(pool_addrs)
    mode = 'test(写死子集)' if test else (f'前 {limit} 池' if limit else '全量')
    print("=" * 100)
    print(f"P3 G3b 全量落地：Kou-GARCH 批量估参 + 批量 κ（本次跑 {n_pools} 池，{mode}）")
    print(f"  Δ={DELTA}  horizon_days={HORIZON_DAYS}  seed={SEED}  fit_garch=True")
    print(f"  数据截断 T0=2026-08-21 00:00 UTC")
    print("=" * 100, flush=True)

    con = sqlite3.connect(DB5)
    param_rows = []
    kappa_rows = []

    def flush_tables(final=False):
        pd.DataFrame(param_rows, columns=PARAMS_COLS).to_csv(OUT_PARAMS, index=False)
        pd.DataFrame(kappa_rows, columns=KAPPA_COLS).to_csv(OUT_KAPPA, index=False)
        tag = "最终" if final else "检查点"
        print(f"  [{tag}] 已落盘 参数表 {len(param_rows)} 行 / κ表 {len(kappa_rows)} 行", flush=True)

    n_ok = 0
    n_param_fail = 0
    n_kappa_fail = 0
    for i, addr in enumerate(pool_addrs, 1):
        rec_p = {'address': addr}
        rec_k = {'address': addr}

        # ---------- 估参（含 GARCH） ----------
        try:
            c = load_5m_close(con, addr)
            params = kg.params_from_close(c, window=78, k=4.0, fit_garch=True)
            rec_p.update({
                'lambda': params.get('lambda'),
                'p': params.get('p'),
                'eta1': params.get('eta1'),
                'eta2': params.get('eta2'),
                'kappa_jump_comp': params.get('kappa'),
                'omega': params.get('omega'),
                'alpha': params.get('alpha'),
                'beta': params.get('beta'),
                'garch_persist': params.get('garch_persist'),
                'sigma0_daily': params.get('sigma0_daily'),
                'sigma0_annual': params.get('sigma0_annual'),
                'sigma_inf_daily': params.get('sigma_inf_daily'),
                'sigma_inf_annual': params.get('sigma_inf_annual'),
                'n_obs_bars': params.get('n_obs_bars'),
                'n_obs_days': params.get('n_obs_days'),
                'n_jumps': params.get('n_jumps'),
                'jump_frac': params.get('jump_frac'),
                'p_up': params.get('p_up'),
                'up_mean': params.get('up_mean'),
                'dn_mean': params.get('dn_mean'),
                'eta1_ok': params.get('eta1_ok'),
                'garch_ok': params.get('garch_ok'),
                'sample_flag': params.get('sample_flag'),
            })
        except Exception as e:
            n_param_fail += 1
            rec_p.update({k: np.nan for k in PARAMS_COLS if k not in ('address', 'sample_flag', 'eta1_ok', 'garch_ok')})
            rec_p['sample_flag'] = 'param_fail'
            rec_p['eta1_ok'] = False
            rec_p['garch_ok'] = False
            print(f"  [WARN] pool {i}/{n_pools} addr={addr} 估参失败: {type(e).__name__}: {e}", flush=True)

        # ---------- κ（纯跳跃效应 MC） ----------
        # 兜底：无有效扩散波动率（sigma0<=0 或 NaN）则 κ 无定义，写 NA 跳过 MC
        s0 = _f(rec_p.get('sigma0_daily'))
        if math.isnan(s0) or s0 <= 0:
            n_kappa_fail += 1
            rec_k.update({k: np.nan for k in KAPPA_COLS if k != 'address'})
            rec_k['n_paths_used'] = 0
        else:
            try:
                lam = _f(rec_p.get('lambda'))
                if math.isnan(lam):
                    lam = 0.0
                mc_params = {
                    'sigma_daily': s0,
                    'lambda': lam,
                    'p': _f(rec_p.get('p')),
                    'eta1': _f(rec_p.get('eta1')),
                    'eta2': _f(rec_p.get('eta2')),
                }
                mc = kg.expected_il_jump_mc(1.0, DELTA, HORIZON_DAYS, mc_params, seed=SEED)
                rec_k.update({
                    'kappa_diffusion': mc.get('kappa_diffusion'),
                    'E_IL_jump': mc.get('E_IL_jump'),
                    'E_IL_cv': mc.get('E_IL_cv'),
                    'E_IL_gbm_mc': mc.get('E_IL_gbm_mc'),
                    'E_IL_gbm_closed': mc.get('E_IL_gbm_closed'),
                    'SE_jump': mc.get('SE_jump'),
                    'SE_cv': mc.get('SE_cv'),
                    'rel_se_cv': mc.get('rel_se_cv'),
                    'n_paths_used': mc.get('n_paths_used'),
                })
            except Exception as e:
                n_kappa_fail += 1
                rec_k.update({k: np.nan for k in KAPPA_COLS if k != 'address'})
                rec_k['n_paths_used'] = 0
                print(f"  [WARN] pool {i}/{n_pools} addr={addr} κ 计算失败: {type(e).__name__}: {e}", flush=True)

        param_rows.append(rec_p)
        kappa_rows.append(rec_k)

        kd = rec_k.get('kappa_diffusion')
        if not _is_nan(kd):
            n_ok += 1
        kappa_str = 'NA' if _is_nan(kd) else f"{kd:.4f}"

        if i % 20 == 0 or i == n_pools:
            print(f"pool {i}/{n_pools} addr={addr} κ={kappa_str} "
                  f"(λ={_f(rec_p.get('lambda')):.3f}/d  σ0_ann={_f(rec_p.get('sigma0_annual')):.3f}  "
                  f"GARCH_ok={rec_p.get('garch_ok')}  n_paths={rec_k.get('n_paths_used')})  "
                  f"[{time.time()-t0:.0f}s]", flush=True)
            flush_tables()

    flush_tables(final=True)
    con.close()

    print("\n" + "=" * 100)
    print("全量落地完成")
    print("=" * 100)
    print(f"  池数 {n_pools}（唯一 address；560 名单含 1 重复 → 实际 559 唯一）")
    print(f"  κ 有效 {n_ok} / 估参失败 {n_param_fail} / κ 失败或 NA {n_kappa_fail}")
    print(f"  参数表 -> {OUT_PARAMS}")
    print(f"  κ 表   -> {OUT_KAPPA}")
    print(f"  总耗时 {time.time()-t0:.1f}s（{(time.time()-t0)/max(n_pools,1):.2f}s/池）", flush=True)


if __name__ == '__main__':
    main()
