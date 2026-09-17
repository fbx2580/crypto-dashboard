#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P4 批次2 · point-in-time 特征重算模块（样本外验证用）
================================================================
对任意历史时点 `ts_end`（窗口起点 / selection origin），只用 < ts_end 的数据
重算 σ / sigma_bucket / y_full_daily / tvl / is_main / is_stable / optimal_net，
并测「下一 30 天」的实现收益（真实 fee - 真实 IL - 模型 gas/滑点）。

口径逐一对齐 P3 已落盘脚本：
  - σ           : 对齐 p3_g2_sigma_560.py（5m→30m 稀疏采样 + 滚动稳健σ剔跳针；不足→日线降级）
  - y_full_daily: 对齐 p3_g4_fee_modeling_560.py（median(fees/tvl)，fees>0 且 tvl>0 且 fee/tvl<=1）
  - is_main     : 对齐 p3_g4（非日线降级 且 tvl缺失率<=50% 且 有 fee+tvl 双正值日）
  - is_stable   : 对齐 p3_g5（is_main=1 且 sigma_final<1.0）
  - optimal_net : 对齐 p3_g7_optimal_delta_560.py 成本链（fee-IL-gas-slippage，Δ∈{0.5,1,2,5}%）
  - IL 闭式     : 复制 p3_g3 / p3_g7 的 il_loss_vec + gbm_e_il（hermgauss 积分）

防未来函数：特征只用 timestamp/date < ts_end；实现收益只读 [ts_end, ts_end+30d]（严格在切点之前）。

本模块可独立冒烟：python3 p4_oos_point_in_time_features.py <chain> <address> <ts_end>
"""

# ============================================================================
# [DEPRECATED · 2026-09-17] 版本 A（旧口径）—— 自 2026-09-17 起不再作为主线
# ============================================================================
# 主线版本 = p4_oos_point_in_time_features_fixed.py（版本 B，本金 $1000）。
# 本文件（A）仅保留作历史血缘 / 只读取证用，不得作为新增结论的口径来源。
#
# 降级理由（措辞照测试报告：
#   /root/.openclaw/workspace-tester/output/独立复算-p4两版本金口径-2026-09-17.md）：
#   ① fee_frac 漏乘带内占比 pin（真 bug）：本文件 :357 `eps_d*cap_d*float(fee_tvl.sum())`
#      缺 `* pin`，B :380 为 `eps_d*cap_d*float(fee_tvl.sum()) * pin`（grep 实测）。
#   ② CAPTURE 用拟合曲线 {0.5%:0.18, 1%:0.45, 2%:0.63, 5%:1.00}（B 为预注册平坦 0.50）。
#   ③ 选池用 argmax 选档（B 为 SINGLE_BUCKET_NO_ARGMAX=True，冻结单档 Δ=1%）。
#   ④ 本金 $100 vs $1000 = 冻结表旋钮 #13：报告 §4 判定为「有据的旋钮变更」而非实测 bug
#      （证据互斥、无法单方判定）；其签署/审批记录在 quant 侧未检索到（报告 §9）。
#   * 报告 §7① 已证伪「10×」作为事实陈述（实测两版落地 gas 差 1.6356×），本标注不采用该表述。
#
# 同一文件内 100 vs 1000 不自洽：本文件 REF_CAPITAL=100.0（:72）而 CAPITAL=1000.0（:74）。
# 产物已与代码脱钩：本版产物 data/p4_oos_walkforward_results.csv 为 2026-09-05 21:59 旧料，
#   而本文件 2026-09-13 06:52 改过（R-1 gas 口径回填）未重跑 ⇒ 现存产物不对应现存代码。
#   历史产物一律不回填、不覆盖、不重跑。
# 跨版引用由本文件内 [P4-FORK-GUARD] 护栏 fail-closed 拦截。
# ============================================================================
import math
import sqlite3
import sys

import numpy as np
import pandas as pd
import warnings
warnings.filterwarnings('ignore', category=RuntimeWarning)

BASE = '/root/.openclaw/workspace/crypto-dashboard'
DB5 = f'{BASE}/data/pool_5m_birdeye.db'
DBD = f'{BASE}/data/research.db'

CUT_POINT_TS = 1787270400      # 2026-07-22 00:00:00 UTC
DAY = 86400
WINDOW_DAYS = 30

# ---- σ 口径常数（对齐 g2）----
LO_SENTINEL = 1e-30
HI_SENTINEL = 1e25
SQRT_17520 = math.sqrt(365 * 24 * 2)     # 30m bars/年
SQRT_365 = math.sqrt(365)                # 日线 bars/年
BAR_MIN_5M = 2000
K_SPIKE = 6.0
W30 = 48                                  # 30m 滚动窗口（1 日 = 48 bar）
CROSS_CHAIN_ADDR = '0xdb4c4d91f12ce76f5c9ac0eae193cf3b4d6684cd5f09bf35d03dd9ae6d8a43b1'

# ---- fee / 成本常数（对齐 g4/g7，冻结）----
FEE_TVL_CAP = 1.0
# ---- R-1 gas 口径回填（2026-09-13｜判据 REQ-20260912-defect-fix.md §R-1）----
# 做法 B（**口径敏感性分析**，非逐时点代入）：本窗口无逐时点 gasPrice 历史序列——Etherscan 免费
#   V2 仅 current gas、历史 dailyavggasprice 为 Pro 端点不可用、公共 RPC 历史 gas 回测失败
#   → 无法用做法 A；故统一按新口径重算，并按判据要求显式标注为「口径敏感性分析」。
# 点估计口径 = 执行层地板对齐 1 gwei（real_exit/guard_policy.py:99 GAS_RESERVE_FLOOR_GAS_PRICE_WEI）；
#   NATIVE_USD = T0(2026-08-21 00:00 UTC) 时点价（防未来函数，沿用 batch4_item14 口径）。
# 四套口径登记见 p3_reworks/gas_caliber.py；旧口径 3 gwei 仅在对比表中出现，不得再作点估计。
# GAS_UNITS：⚠️ 未验证假设（真实合约调用 gas 消耗未经链上验证；S5 §288/旋钮#14），不得当已知量用
# ---- R-1b（2026-09-13）：gas 常量改为单一真源 import，禁止再本地复制（根治 F1）----
import os as _os, sys as _sys
_GC_DIR = '/root/.openclaw/workspace-quant/p3_reworks'
if _GC_DIR not in _sys.path:
    _sys.path.append(_GC_DIR)
from gas_caliber import (  # noqa: E402  单一口径源 p3_reworks/gas_caliber.py
    GAS_UNITS, GAS_UNITS_VERIFIED, GAS_PRICE_GWEI, NATIVE_USD, ACTIVE_CALIBER,
)
if GAS_UNITS_VERIFIED is not False:  # 显式 raise：assert 可被 python -O 剥离
    raise AssertionError('GAS_UNITS 未验证假设旗标被改，须先复验再动')  # 未验证假设，不得当已知量

# ==================== [P4-FORK-GUARD 2026-09-17] 跨版混用护栏（fail-closed） ====================
# 触发条件（命中任一即 RuntimeError 退出，不进入任何计算路径）：
#   (a) __main__ 文件名以 `_fixed.py` / `_fixed_prepin.py` 结尾（＝版本 B 命名族调用本 A 版）；
#   (b) 同一进程 sys.modules 中已加载版本 B 的特征模块文件。
# 绕过方法：显式设环境变量 P4_ALLOW_CROSS_VERSION=1（仅限只读取证/对拍；禁止用于产线重跑）。
# 本护栏只在导入期做「是否拒绝运行」判断，不改动任何常量、参数与计算结果。
_P4_SELF_VARIANT = 'A'
_P4_FOREIGN_BASENAMES = ('p4_oos_point_in_time_features_fixed.py',
                         'p4_oos_point_in_time_features_fixed_prepin.py')

def _p4_is_foreign_main(base):
    if not base:
        return False
    return base.endswith('_fixed.py') or base.endswith('_fixed_prepin.py')

def _p4_fork_guard():
    import os, sys
    if os.environ.get('P4_ALLOW_CROSS_VERSION') == '1':
        return
    main_base = os.path.basename(getattr(sys.modules.get('__main__'), '__file__', '') or '')
    if _p4_is_foreign_main(main_base):
        raise RuntimeError(
            '[P4-FORK-GUARD] 跨版混用被拒：__main__=' + main_base +
            '；本文件为版本 ' + _P4_SELF_VARIANT +
            '，主线版本 = p4_oos_point_in_time_features_fixed.py。'
            ' 只读取证请显式设 P4_ALLOW_CROSS_VERSION=1。')
    for _n in list(sys.modules):
        _f = getattr(sys.modules.get(_n), '__file__', None)
        if _f and os.path.basename(_f) in _P4_FOREIGN_BASENAMES:
            raise RuntimeError(
                '[P4-FORK-GUARD] 跨版混用被拒：已加载 ' + _n + '=' + os.path.basename(_f) +
                '；本文件为版本 ' + _P4_SELF_VARIANT +
                '，同一进程禁止同时加载两版。'
                ' 只读取证请显式设 P4_ALLOW_CROSS_VERSION=1。')

_p4_fork_guard()
# ==================== [P4-FORK-GUARD END] ====================
SLIPPAGE_BPS_BUCKET = {'<50%': 0.001, '50-100%': 0.002, '100-200%': 0.0035, '>=200%': 0.005}
SLIPPAGE_BPS_FALLBACK = 0.003
SWAP_FRACTION = 0.5
REF_CAPITAL = 100.0
IL_FALLBACK_KAPPA = 1.13          # 冻结 κ（全历史 fallback，伪 OOS 污染）
CAPITAL = 1000.0                  # 本金，归一口径

DELTAS = [('d05', 0.005), ('d1', 0.01), ('d2', 0.02), ('d5', 0.05)]
SQRT_PI = math.sqrt(math.pi)
CAPTURE = {0.005: 0.18, 0.01: 0.45, 0.02: 0.63, 0.05: 1.00}


def epsilon(d):
    pa, pb = 1.0 - d, 1.0 + d
    denom = 2.0 - 1.0 / math.sqrt(pb) - math.sqrt(pa)
    return 2.0 / denom if denom > 0 else np.nan


EPS = {k: epsilon(d) for k, d in DELTAS}


def delta_label(delta):
    m = {0.005: 'd05', 0.01: 'd1', 0.02: 'd2', 0.05: 'd5'}
    return m.get(round(float(delta), 3), 'd1')


# ---------------- IL 闭式（复制 g3/g7，核验过 diff=0） ----------------
def il_loss_vec(k, Delta):
    k = np.asarray(k, dtype=float)
    pa, pb = 1.0 - Delta, 1.0 + Delta
    x0 = 1.0 - 1.0 / math.sqrt(pb)
    y0 = 1.0 - math.sqrt(pa)
    H = x0 * k + y0
    sp = np.sqrt(k)
    V = np.empty_like(k)
    below = k < pa
    above = k > pb
    inside = ~(below | above)
    V[below] = (1.0 / math.sqrt(pa) - 1.0 / math.sqrt(pb)) * k[below]
    V[inside] = 2.0 * sp[inside] - k[inside] / math.sqrt(pb) - math.sqrt(pa)
    V[above] = math.sqrt(pb) - math.sqrt(pa)
    return 1.0 - V / H


def gbm_e_il(sigma_ann, t_years, Delta, n=128):
    s = sigma_ann * math.sqrt(t_years)
    m = -0.5 * sigma_ann ** 2 * t_years
    x, w = np.polynomial.hermite.hermgauss(n)
    z = math.sqrt(2.0) * x
    k = np.exp(m + s * z)
    loss = il_loss_vec(k, Delta)
    return float(w @ loss) / SQRT_PI


# ---------------- 数据加载（带缓存） ----------------
_5M_CACHE = {}
_DAILY_CACHE = {}


def load_5m(chain, addr):
    """整池 5m 全历史（< cut_point），排序。返回 (ts, close) 或 (None, None)。"""
    key = (chain, addr)
    if key in _5M_CACHE:
        return _5M_CACHE[key]
    con = sqlite3.connect(f'file:{DB5}?mode=ro', uri=True)
    rows = con.execute(
        'SELECT timestamp, close FROM pool_5m WHERE chain=? AND address=? AND timestamp<? ORDER BY timestamp ASC',
        (chain, addr, CUT_POINT_TS)).fetchall()
    con.close()
    if not rows:
        _5M_CACHE[key] = (None, None)
        return None, None
    ts = np.array([r[0] for r in rows], dtype=np.int64)
    cl = np.array([r[1] for r in rows], dtype=float)
    ts, cl, _ = sentinel_filter(ts, cl)
    _5M_CACHE[key] = (ts, cl)
    return ts, cl


def load_daily(chain, addr):
    """整池日线全历史（< cut_point）。返回 (dates, close, fees, tvl)。"""
    key = (chain, addr)
    if key in _DAILY_CACHE:
        return _DAILY_CACHE[key]
    con = sqlite3.connect(f'file:{DBD}?mode=ro', uri=True)
    rows = con.execute(
        'SELECT date, close, fees_usd, tvl_usd FROM pool_daily WHERE chain=? AND canonical_address=? AND date<? ORDER BY date ASC',
        (chain, addr, CUT_POINT_TS)).fetchall()
    con.close()
    dates = np.array([r[0] for r in rows], dtype=np.int64)
    close = np.array([r[1] for r in rows], dtype=float)
    fees = np.array([r[2] for r in rows], dtype=float)
    tvl = np.array([r[3] for r in rows], dtype=float)
    _DAILY_CACHE[key] = (dates, close, fees, tvl)
    return dates, close, fees, tvl


def sentinel_filter(ts, close):
    ts = np.asarray(ts)
    c = np.asarray(close, dtype=float)
    valid = np.isfinite(c) & (c > LO_SENTINEL) & (c < HI_SENTINEL)
    return ts[valid], c[valid], int((~valid).sum())


# ---------------- σ 重算（对齐 g2 主口径） ----------------
def resample_last(ts, close, period):
    b = ts // period
    change = np.flatnonzero(np.diff(b)) + 1
    last_idx = np.concatenate([change - 1, [len(close) - 1]])
    return b[last_idx], close[last_idx]


def rolling_robust_sigma(r, window, min_periods):
    s = pd.Series(r)
    med = s.rolling(window, min_periods=min_periods).median()
    mad = (s - med).abs().rolling(window, min_periods=min_periods).median()
    return (1.4826 * mad).to_numpy()


def sigma_30m_despike(ts5, c5, ts_end):
    """用 <= ts_end 的 5m 重算 σ_30m_despike（年化小数）。不足返回 np.nan。"""
    m = ts5 < ts_end
    ts = ts5[m]
    c = c5[m]
    if len(c) < 4:
        return np.nan, 0
    bar_count = len(c)
    b30, c30 = resample_last(ts, c, 1800)
    r30 = np.diff(np.log(c30))
    r30 = r30[np.isfinite(r30)]
    if len(r30) < 2:
        return np.nan, bar_count
    sig30 = rolling_robust_sigma(r30, W30, W30 // 2)
    spike30 = (np.abs(r30) > K_SPIKE * sig30) & np.isfinite(sig30)
    r_clean30 = r30[~spike30]
    if len(r_clean30) < 2:
        return np.nan, bar_count
    return float(r_clean30.std(ddof=0)) * SQRT_17520, bar_count


def sigma_daily_long(dates, close, ts_end):
    m = dates < ts_end
    c = close[m]
    c = c[np.isfinite(c) & (c > 0)]
    if len(c) < 2:
        return np.nan
    r = np.diff(np.log(c))
    r = r[np.isfinite(r)]
    if len(r) < 1:
        return np.nan
    return float(r.std(ddof=0)) * SQRT_365


def sigma_bucket_of(sigma):
    if not np.isfinite(sigma):
        return ''
    if sigma < 0.5:
        return '<50%'
    if sigma < 1.0:
        return '50-100%'
    if sigma < 2.0:
        return '100-200%'
    return '>=200%'


# ---------------- fee / tvl / is_main 重算（对齐 g4） ----------------
def y_full_pit(dates, fees, tvl, ts_end):
    m = dates < ts_end
    f = fees[m]
    t = tvl[m]
    ok = np.isfinite(f) & np.isfinite(t) & (f > 0) & (t > 0)
    fee_tvl = np.full_like(f, np.nan, dtype=float)
    fee_tvl[ok] = f[ok] / t[ok]
    y_sel = fee_tvl[(~np.isnan(fee_tvl)) & (fee_tvl <= FEE_TVL_CAP)]
    if len(y_sel) == 0:
        return np.nan, 0
    return float(np.median(y_sel)), int(len(y_sel))


def tvl_latest_pit(dates, tvl, ts_end):
    m = dates < ts_end
    t = tvl[m]
    t = t[np.isfinite(t) & (t > 0)]
    if len(t) == 0:
        return np.nan
    return float(t[-1])


def daily_health_pit(dates, fees, tvl, ts_end):
    """返回 (tvl_null_rate, n_fee_tvl_days)。对齐 g4 的 is_main 两个门槛。"""
    m = dates < ts_end
    t = tvl[m]
    f = fees[m]
    n = len(t)
    if n == 0:
        return 1.0, 0
    tvl_null_rate = float(np.isnan(t).mean())
    ok = np.isfinite(f) & np.isfinite(t) & (f > 0) & (t > 0)
    n_fee_tvl_days = int(ok.sum())
    return tvl_null_rate, n_fee_tvl_days


def is_main_pit(method, tvl_null_rate, n_fee_tvl_days):
    return 1 if (method != 'daily' and tvl_null_rate <= 0.5 and n_fee_tvl_days > 0) else 0


# ---------------- pin_30d / n_exit（对齐 g5 语义） ----------------
def pin_exit_30d(ts5, c5, ts_end, delta):
    """最近 30 天 [ts_end-30d, ts_end) 的带内占用 pin 与出界次数 n_exit。
    入场价 = 窗口首 bar close，带 [P0(1-d), P0(1+d)]。返回 (pin, n_exit)。"""
    lo = ts_end - WINDOW_DAYS * DAY
    m = (ts5 >= lo) & (ts5 < ts_end)
    c = c5[m]
    if len(c) < 2:
        return np.nan, np.nan
    P0 = c[0]
    if not np.isfinite(P0) or P0 <= 0:
        return np.nan, np.nan
    lo_b, hi_b = P0 * (1.0 - delta), P0 * (1.0 + delta)
    inside = (c >= lo_b) & (c <= hi_b)
    pin = float(inside.mean())
    n_exit = float((inside[:-1] & ~inside[1:]).sum()) if len(inside) >= 2 else 0.0
    return pin, n_exit


# ---------------- optimal_net（对齐 g7 成本链） ----------------
def slippage_bps(sigma_bucket):
    return SLIPPAGE_BPS_BUCKET.get(sigma_bucket, SLIPPAGE_BPS_FALLBACK)


def gas_per_rebal_usd(chain):
    gpg = GAS_PRICE_GWEI.get(chain, np.nan)
    nusd = NATIVE_USD.get(chain, np.nan)
    if np.isfinite(gpg) and np.isfinite(nusd):
        return GAS_UNITS * gpg * 1e-9 * nusd
    return np.nan


def optimal_net_pit(y_full, sigma0, sigma_bucket, pin_by_delta, n_exit_by_delta, chain):
    """按 g7 成本链对 4 档 Δ 算 net，取 argmax。返回 (optimal_net, optimal_delta_pct, nets_dict)。
    sigma0 用 30m_despike 近似（5m 去跳口径的近似，标注）。"""
    kappa = IL_FALLBACK_KAPPA
    gpr = gas_per_rebal_usd(chain)
    slip = slippage_bps(sigma_bucket)
    nets = {}
    for k, d in DELTAS:
        pin = pin_by_delta.get(k, np.nan)
        nx = n_exit_by_delta.get(k, np.nan)
        if not (np.isfinite(y_full) and np.isfinite(pin) and np.isfinite(sigma0)):
            nets[k] = np.nan
            continue
        fee = EPS[k] * CAPTURE[d] * y_full * pin * 30.0
        il = gbm_e_il(sigma0, 30.0 / 365.0, d) * kappa
        gas = nx * gpr / REF_CAPITAL if np.isfinite(nx) and np.isfinite(gpr) else np.nan
        slp = nx * SWAP_FRACTION * slip if np.isfinite(nx) else np.nan
        if all(np.isfinite(x) for x in (fee, il, gas, slp)):
            nets[k] = fee - il - gas - slp
        else:
            nets[k] = np.nan
    valid = [(v, k, d) for k, d in DELTAS for v in [nets[k]] if np.isfinite(v)]
    if valid:
        valid.sort(key=lambda t: (t[0], -t[2]))
        best_net, bk, bd = valid[-1]
        return best_net, bd * 100.0, nets
    return np.nan, np.nan, nets


# ---------------- 实现收益（验证段主口径） ----------------
def realized_return(dates, close, fees, tvl, ts_start, delta, sigma_bucket, chain):
    """测 [ts_start, ts_start+30d) 的实现净收益（fraction）。返回 dict。"""
    ts_end = ts_start + WINDOW_DAYS * DAY
    m = (dates >= ts_start) & (dates < ts_end)
    c = close[m]
    f = fees[m]
    t = tvl[m]
    out = dict(n_days=len(c), realized_net=np.nan, fee_frac=np.nan,
               il_frac=np.nan, gas_frac=np.nan, slippage_frac=np.nan,
               n_exit=np.nan, k_end=np.nan)
    if len(c) < 2:
        return out

    eps_d = EPS[delta_label(delta)]
    cap_d = CAPTURE[round(float(delta), 3)]

    # 真实 fee：Σ fees/tvl（仅双正值日），乘 ε(Δ) × CAPTURE
    ok = np.isfinite(f) & np.isfinite(t) & (f > 0) & (t > 0)
    fee_tvl = np.zeros_like(f, dtype=float)
    fee_tvl[ok] = f[ok] / t[ok]
    fee_frac = eps_d * cap_d * float(fee_tvl.sum())

    # 真实 IL（被动持有）：k = close[end]/close[start]
    c_ok = c[np.isfinite(c) & (c > 0)]
    if len(c_ok) >= 2:
        k_end = float(c_ok[-1] / c_ok[0])
        il_frac = float(il_loss_vec(np.array([k_end]), float(delta))[0]) * IL_FALLBACK_KAPPA
        out['k_end'] = k_end
    else:
        il_frac = np.nan

    # 出界次数（日线 close 口径，近似）
    if len(c_ok) >= 2:
        P0 = c_ok[0]
        lo_b, hi_b = P0 * (1.0 - float(delta)), P0 * (1.0 + float(delta))
        inside = (c_ok >= lo_b) & (c_ok <= hi_b)
        n_exit = float((inside[:-1] & ~inside[1:]).sum())
    else:
        n_exit = np.nan

    gpr = gas_per_rebal_usd(chain)
    slip = slippage_bps(sigma_bucket)
    gas_frac = n_exit * gpr / CAPITAL if (np.isfinite(n_exit) and np.isfinite(gpr)) else np.nan
    slippage_frac = n_exit * SWAP_FRACTION * slip if np.isfinite(n_exit) else np.nan

    if all(np.isfinite(x) for x in (fee_frac, il_frac, gas_frac, slippage_frac)):
        out['realized_net'] = fee_frac - il_frac - gas_frac - slippage_frac
    out.update(fee_frac=fee_frac, il_frac=il_frac, gas_frac=gas_frac,
               slippage_frac=slippage_frac, n_exit=n_exit)
    return out


# ---------------- 位置规则（对齐 g10 v2） ----------------
def norm_pdf(x):
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def norm_ppf(p):
    if p <= 0.0 or p >= 1.0:
        return -math.inf if p <= 0.0 else math.inf
    a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
         1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
    b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
         6.680131188771972e+01, -1.328068155288572e+01]
    c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
         -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
    d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
         3.754408661907416e+00]
    plow, phigh = 0.02425, 1.0 - 0.02425
    if p < plow:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / \
               ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
    if p <= phigh:
        q = p - 0.5
        r = q * q
        return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / \
               (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / \
           ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)


def position_upper_bound(mu, sigma_pct, net_anomaly=False):
    """对齐 g10 v2：f=min(0.5*Kelly, tol/CVaR, 1.0)，硬阻断 net_anomaly/CVaR<=0 → 0。"""
    sigma_ann = sigma_pct / 100.0 if sigma_pct is not None and np.isfinite(sigma_pct) else np.nan
    sigma_hold = sigma_ann * math.sqrt(30.0 / 365.0) if np.isfinite(sigma_ann) else np.nan
    if mu is None or not np.isfinite(mu):
        return 0.0
    if not np.isfinite(sigma_hold) or sigma_hold <= 0.0:
        return 0.0
    if mu <= 0.0:
        return 0.0
    f_kelly = mu / (sigma_hold ** 2)
    f_frac = 0.5 * f_kelly
    z = norm_ppf(0.95)
    es_c = norm_pdf(z) / (1.0 - 0.95)
    cvar_loss = es_c * sigma_hold - mu
    if net_anomaly or cvar_loss <= 0.0:
        return 0.0
    f_cvar = 0.05 / cvar_loss if cvar_loss > 0 else np.inf
    f_final = min(f_frac, f_cvar, 1.0)
    return max(0.0, min(f_final, 1.0))


# ---------------- 冒烟入口 ----------------
if __name__ == '__main__':
    if len(sys.argv) < 4:
        print('usage: p4_oos_point_in_time_features.py <chain> <address> <ts_end>')
        sys.exit(1)
    chain, addr, ts_end = sys.argv[1], sys.argv[2].lower(), int(sys.argv[3])
    ts5, c5 = load_5m(chain, addr)
    dates, close, fees, tvl = load_daily(chain, addr)
    cross = (addr == CROSS_CHAIN_ADDR)
    if not cross and ts5 is not None:
        sig30, bar = sigma_30m_despike(ts5, c5, ts_end)
    else:
        sig30, bar = np.nan, 0
    sigdl = sigma_daily_long(dates, close, ts_end)
    sigma = sig30 if (not cross and bar >= BAR_MIN_5M and np.isfinite(sig30)) else sigdl
    bucket = sigma_bucket_of(sigma)
    yf, n_fee = y_full_pit(dates, fees, tvl, ts_end)
    tvl_latest = tvl_latest_pit(dates, tvl, ts_end)
    tvl_null_rate, n_fee_tvl = daily_health_pit(dates, fees, tvl, ts_end)
    method = 'daily' if (cross or bar < BAR_MIN_5M) else '30m_despike'
    is_main = is_main_pit(method, tvl_null_rate, n_fee_tvl)
    print(f'chain={chain} addr={addr} ts_end={ts_end}')
    print(f'  sigma_30m={sig30} bar5m={bar} sigma_daily={sigdl} sigma_final={sigma} bucket={bucket}')
    print(f'  y_full={yf} tvl_latest={tvl_latest} tvl_null_rate={tvl_null_rate} n_fee_tvl={n_fee_tvl} is_main={is_main}')
    pin = {}; nx = {}
    if ts5 is not None:
        for k, d in DELTAS:
            p, n = pin_exit_30d(ts5, c5, ts_end, d)
            pin[k] = p; nx[k] = n
    on, odp, nets = optimal_net_pit(yf, sigma, bucket, pin, nx, chain)
    print(f'  pin={pin} n_exit={nx}')
    print(f'  optimal_net={on} optimal_delta_pct={odp} nets={nets}')
