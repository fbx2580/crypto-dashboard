#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
kou_garch_il.py — IL 跳跃扩散建模核心库（Kou 双指数跳跃 + GARCH(1,1) 波动率）
================================================================================
权威 spec：/root/.openclaw/workspace-quant-senior/IL-jump-diffusion-modeling-spec.md

实现 spec Step2–6 五个模块：
  Step2  detect_jumps              双幂次变差局部波动率 + 阈值跳跃检测
  Step3  estimate_kou_garch_params 参数估计（λ,p,η1,η2,ω,α,β,σ0,κ）
  Step4  simulate_price_paths      终端价格 MC（支持 const-vol 精确式 / GARCH 递推式）
  Step5  il_loss_vec / gbm_e_il    复用现有 GBM 版本（diff=0 复制，不重写 g 函数）
  Step6  expected_il_jump_mc       E[IL] MC 主方法（控制变量降方差 + 收敛判据）

单位约定（与 spec 对齐，时间 t 以「天」计，底层仿真步长 5 分钟 = 1/288 天）：
  - returns 一律为 5m 对数收益 r_t = ln p_t - ln p_{t-1}
  - σ_daily = 日化连续波动率；σ_annual = σ_daily·sqrt(365)；σ_bar = σ_daily/sqrt(288)
  - 跳跃强度 λ 单位「次/天」；跳幅 Y 单位 = 对数收益（与 5m 收益同单位）
  - 漂移约定：无漂移 martingale（E[p_T]=p_0），与现有 GBM 基线同口径

设计说明（Step A 单池验证口径，详见单池验证 md）：
  - 主方法 E[IL] 用「常数扩散波动率 σ_0（去跳后）+ Kou 跳跃」的精确闭式合成（无 Euler 误差），
    使 λ→0 退化与 GBM 闭式解、控制变量三者严格自洽。
  - GARCH(1,1) 照 spec Step7 估计并落盘（ω,α,β,persistence），σ_∞ 与 σ_0 交叉核对；
    GARCH 时变路径递推式（simulate_price_paths vol_mode='garch'）作为 spec 主模型的完整实现保留。
"""
import math
import numpy as np

SQRT_PI = math.sqrt(math.pi)
BARS_PER_DAY = 288          # 5m bar / day
DAYS_PER_YEAR = 365.0
BARS_PER_YEAR = BARS_PER_DAY * DAYS_PER_YEAR   # 105120


# =============================================================================
# Step 5（复用，diff=0 复制自 p3_g3_il_560.py，不重写 g 函数）
# =============================================================================
def il_loss_vec(k, Delta):
    """loss = 1 - V/H ≥ 0（正=跑输 HODL）。k=P/P0，对称区间 [1-Δ,1+Δ]，P0=1。"""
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
    """E[loss] = ∫(1-V/H)(e^r) φ(r;m,s²) dr，Gauss-Hermite 精确求积。m=-σ²t/2, s=σ√t。"""
    s = sigma_ann * math.sqrt(t_years)
    m = -0.5 * sigma_ann ** 2 * t_years
    x, w = np.polynomial.hermite.hermgauss(n)
    z = math.sqrt(2.0) * x
    k = np.exp(m + s * z)
    loss = il_loss_vec(k, Delta)
    return float(w @ loss) / SQRT_PI


# =============================================================================
# Step 2 — 跳跃检测（双幂次变差局部波动率 + Lee-Mykland 阈值简化版）
# =============================================================================
def detect_jumps(returns, window=78, k=4.0):
    """
    滚动双幂次变差（bipower variation）估计「去跳」局部波动率，阈值判定跳跃 bar。

    参数
    ----
    returns : array_like[float]   5m 对数收益序列 r_t
    window  : int                 滚动窗口 K（bar 数），默认 78（≈前 6.5 小时）
    k       : float               阈值倍数，默认 4.0

    返回
    ----
    jump_flags : np.ndarray[bool]  与 returns 等长，True=跳跃 bar（前 window 根为 warmup，False）
    sigma_bar  : np.ndarray[float] 局部每-bar 波动率 σ̂_t（bipower 开方；warmup 段为 NaN）
    """
    r = np.asarray(returns, dtype=float)
    n = r.size
    if n < window + 2:
        return np.zeros(n, dtype=bool), np.full(n, np.nan)

    b = np.abs(r)
    # prod[j] = |r[j+1]|·|r[j]|，j=0..n-2
    prod = b[1:] * b[:-1]
    csum = np.concatenate(([0.0], np.cumsum(prod)))   # csum[m]=Σ_{j<m} prod[j]，长度 n

    sigma_bar = np.full(n, np.nan)
    jump_flags = np.zeros(n, dtype=bool)
    t = np.arange(window, n)
    # BPV_t = (π/2)·(1/(K-1))·Σ_{i=t-K+1}^{t-1}|r_i||r_{i-1}|
    #       = (π/2)·(1/(K-1))·Σ_{j=t-K}^{t-2} prod[j]
    s = csum[t - 1] - csum[t - window]
    sigma_bar[t] = np.sqrt((np.pi / 2.0) / (window - 1.0) * s)
    L = r[t] / sigma_bar[t]
    jump_flags[t] = np.abs(L) > k
    return jump_flags, sigma_bar


# =============================================================================
# Step 3 — 参数估计（λ,p,η1,η2,ω,α,β,σ0,κ）
# =============================================================================
def _kou_kappa(p, eta1, eta2):
    """跳跃补偿项 κ = E[e^Y - 1] = p·η1/(η1-1) + (1-p)·η2/(η2+1) - 1。要求 η1>1。"""
    return p * eta1 / (eta1 - 1.0) + (1.0 - p) * eta2 / (eta2 + 1.0) - 1.0


def estimate_kou_garch_params(returns, jump_flags=None, sigma_bar=None,
                              window=78, k=4.0, fit_garch=True):
    """
    从 5m 对数收益估计 Kou-GARCH 参数（spec Step4–8 核心逻辑）。

    返回 dict：
      lambda, p, eta1, eta2, kappa, sigma0_daily, sigma0_annual,
      omega, alpha, beta, garch_persist, sigma_inf_daily, sigma_inf_annual,
      n_obs_bars, n_obs_days, n_jumps, jump_frac, p_up, up_mean, dn_mean,
      garch_ok, eta1_ok, sample_flag
    """
    r = np.asarray(returns, dtype=float)
    n = r.size
    n_days = n * 5.0 / (60.0 * 24.0)     # 有效 bar 数 → 天数
    out = dict(n_obs_bars=int(n), n_obs_days=float(n_days),
               sample_flag=("short" if n < 8640 else "ok"))

    if jump_flags is None:
        jump_flags, sigma_bar = detect_jumps(r, window=window, k=k)

    jump_flags = np.asarray(jump_flags, dtype=bool)
    n_jumps = int(jump_flags.sum())
    lam = n_jumps / n_days if n_days > 0 else 0.0
    out['lambda'] = float(lam)
    out['n_jumps'] = n_jumps
    out['jump_frac'] = float(n_jumps / n) if n > 0 else 0.0

    # Step5：跳幅拟合
    if n_jumps == 0:
        out.update(p=np.nan, eta1=np.nan, eta2=np.nan, kappa=np.nan,
                   p_up=np.nan, up_mean=np.nan, dn_mean=np.nan, eta1_ok=False)
    else:
        jr = r[jump_flags]
        up = jr[jr > 0]
        dn = jr[jr < 0]
        p_up = float(up.size / jr.size) if jr.size else 0.0
        up_mean = float(up.mean()) if up.size else np.nan
        dn_mean = float(dn.mean()) if dn.size else np.nan
        eta1 = (1.0 / up_mean) if up.size and up_mean > 0 else np.inf
        eta2 = (1.0 / abs(dn_mean)) if dn.size and dn_mean < 0 else np.inf
        # 上跳均值过小 → η1 巨大（正常）；上跳均值>1 才会 η1<1（异常肥尾）
        eta1_ok = (np.isfinite(eta1) and eta1 > 1.0)
        if not np.isfinite(eta1):
            eta1 = np.nan
        if not np.isfinite(eta2):
            eta2 = np.nan
        kappa = _kou_kappa(p_up, eta1, eta2) if eta1_ok else np.nan
        out.update(p=p_up, eta1=eta1, eta2=eta2, kappa=kappa,
                   p_up=p_up, up_mean=up_mean, dn_mean=dn_mean, eta1_ok=bool(eta1_ok))

    # Step6：去跳后连续收益 σ0（跳跃 bar 置 0，保留位置）
    rt = np.where(jump_flags, 0.0, r)
    sigma0_daily = float(np.std(rt) * math.sqrt(BARS_PER_DAY))
    out['sigma0_daily'] = sigma0_daily
    out['sigma0_annual'] = sigma0_daily * math.sqrt(DAYS_PER_YEAR)

    # Step7：GARCH(1,1) QMLE（arch 包，若可用）
    out.update(omega=np.nan, alpha=np.nan, beta=np.nan, garch_persist=np.nan,
               sigma_inf_daily=np.nan, sigma_inf_annual=np.nan, garch_ok=False)
    if fit_garch:
        try:
            from arch import arch_model
            am = arch_model(rt, vol='GARCH', p=1, q=1, mean='Zero', rescale=True)
            res = am.fit(disp='off', show_warning=False)
            omega = float(res.params['omega'])
            alpha = float(res.params['alpha[1]'])
            beta = float(res.params['beta[1]'])
            persist = alpha + beta
            garch_ok = bool(omega > 0 and alpha >= 0 and beta >= 0 and persist < 1.0)
            sigma_inf_daily = (math.sqrt(omega / (1.0 - persist)) * math.sqrt(BARS_PER_DAY)
                               if garch_ok else np.nan)
            out.update(omega=omega, alpha=alpha, beta=beta, garch_persist=persist,
                       sigma_inf_daily=sigma_inf_daily,
                       sigma_inf_annual=sigma_inf_daily * math.sqrt(DAYS_PER_YEAR),
                       garch_ok=garch_ok)
        except Exception:
            out.update(omega=np.nan, alpha=np.nan, beta=np.nan, garch_persist=np.nan,
                       sigma_inf_daily=np.nan, sigma_inf_annual=np.nan, garch_ok=False)
    return out


# =============================================================================
# 跳幅 / 跳跃计数采样（Kou 双指数）
# =============================================================================
def _sample_kou(rng, n, p, eta1, eta2):
    """采样 n 个 Kou 双指数对数跳幅。上跳概率 p（均值 1/η1），下跳概率 1-p（均值 -1/η2）。"""
    if n <= 0:
        return np.empty(0)
    u = rng.random(n)
    up = u < p
    sizes = np.empty(n, dtype=float)
    n_up = int(up.sum())
    if n_up:
        sizes[up] = rng.exponential(1.0 / eta1, n_up)
    if n - n_up:
        sizes[~up] = -rng.exponential(1.0 / eta2, n - n_up)
    return sizes


# =============================================================================
# GARCH(1,1) raw 单位 omega 反解（单位换算，见 simulate_price_paths 修复说明）
# =============================================================================
def garch_omega_raw(sigma0_daily, alpha, beta):
    """由 GARCH 无条件方差关系反解 raw 单位 omega（每-bar 方差单位）。

    omega_raw = (sigma0_daily / sqrt(BARS_PER_DAY))**2 * (1 - alpha - beta)
    - sigma0_daily : 日化扩散波动率（去跳后）
    - alpha, beta  : GARCH(1,1) 系数（scale-invariant，rescale 不影响）
    - alpha+beta >= 1（非平稳）时返回 NaN（无条件方差无定义）。

    该式不依赖 arch 库 rescale 的缩放因子，比直接读 params['omega']（缩放单位，
    约 ×scale^2，随样本 std 变化）稳健。
    """
    persist = alpha + beta
    if persist >= 1.0:
        return float('nan')
    sigma_bar2 = (sigma0_daily / math.sqrt(BARS_PER_DAY)) ** 2
    return sigma_bar2 * (1.0 - persist)


# =============================================================================
# Step 4 — 终端价格路径仿真
# =============================================================================
def simulate_price_paths(p0, params, horizon_days, dt_days=1.0 / BARS_PER_DAY,
                         n_paths=20000, antithetic=False, seed=None,
                         vol_mode='const', return_z=False, return_paths=False):
    """
    仿真终端价格 p_T。

    vol_mode='const'：常数扩散波动率 σ_daily + Kou 跳跃，用「精确闭式合成」
      （扩散部分精确 GBM + 复合泊松精确合成，无 Euler 离散误差）：
        ln(p_T/p_0) = -½σ_daily²·T + σ_daily·√T·Z + Σ_{i=1}^{N_jump} Y_i，
        N_jump ~ Poisson(λ_daily·T)，Y_i ~ Kou(p,η1,η2)。
      λ→0 时严格退化为 GBM。

    vol_mode='garch'：spec 1.2 离散递推（5 分钟步 Euler），GARCH(1,1) 条件波动率
      σ_{n+1}² = ω + α·ε_n² + β·σ_n²，ε_n = σ_n·√Δt·Z_n（仅扩散残差喂 GARCH），
      跳跃不进入 GARCH 递推。漂移含 -λκ 补偿 + -½σ_n² Ito 修正，martingale。

    返回
    ----
    terminal : np.ndarray[float]  p_T（若 return_z，返回 (terminal, Z)；
              若 return_paths 且 vol_mode='garch'，返回完整路径 (n_paths, n_steps+1)，p0 归一化）
    """
    p0 = float(p0)
    rng = np.random.default_rng(seed)
    lam = float(params.get('lambda', 0.0))          # 次/天
    p = float(params.get('p', np.nan))
    eta1 = float(params.get('eta1', np.nan))
    eta2 = float(params.get('eta2', np.nan))
    kappa = float(params.get('kappa', np.nan)) if np.isfinite(params.get('kappa', np.nan)) else 0.0

    if vol_mode == 'garch':
        # ---- GARCH 递推式（spec 1.2，每-bar 单位） ----
        # 修复（2026-09-05）：omega 必须用 raw 单位。params['omega'] 是 arch rescale=True
        # 拟合后的「缩放单位」值（约 ×scale^2，随样本 std 变化，直接递推会爆炸）。
        # 改用 GARCH 无条件方差关系反解 raw omega（不依赖 arch 的 round scale）：
        #   omega_raw = (σ0_daily/√288)² × (1-α-β)
        # 同时递推统一为「每-bar」单位（与 const 模式一致）：σ_bar² 递推，
        # 每-bar 增量 = √sig2·Z，去掉多余的 √Δt（原先 √sig2·√Δt·Z 双重缩放，
        # 使扩散波动率被压低 √288 倍，与 const 模式不自洽）。
        sigma_daily = float(params.get('sigma0_daily', params.get('sigma_daily', 0.0)))
        alpha = float(params.get('alpha', 0.0))
        beta = float(params.get('beta', 0.0))
        omega = garch_omega_raw(sigma_daily, alpha, beta)
        if not np.isfinite(omega) or omega <= 0.0:
            # 非平稳（α+β≥1）兜底：退回 params['omega']（假设调用方已传 raw）
            omega = float(params.get('omega', 0.0))
        n_steps = max(1, int(round(horizon_days / dt_days)))
        lam_dt = lam * dt_days
        sigma_bar = sigma_daily / math.sqrt(BARS_PER_DAY)
        sig2 = np.full(n_paths, sigma_bar ** 2)
        X = np.zeros(n_paths)                       # 对数价格增量（从 0 起）
        if return_paths:
            paths = np.empty((n_paths, n_steps + 1), dtype=np.float64)
            paths[:, 0] = 1.0
        for t in range(n_steps):
            Z = rng.standard_normal(n_paths)
            eps = np.sqrt(sig2) * Z                 # 每-bar 扩散残差（去掉 √Δt 双重缩放）
            drift = -lam_dt * kappa - 0.5 * sig2    # 每-bar log 漂移
            X = X + drift + np.sqrt(sig2) * Z
            # 跳跃（该步）
            if lam_dt > 0:
                nj = rng.poisson(lam_dt, n_paths)
                tot_jump = np.zeros(n_paths)
                for jc in np.unique(nj[nj > 0]):
                    idx = np.where(nj == jc)[0]
                    tot_jump[idx] = _sample_kou(rng, idx.size * jc, p, eta1, eta2).reshape(idx.size, jc).sum(axis=1)
                X = X + tot_jump
            # GARCH 波动率递推（只喂扩散残差，跳跃不进入）
            sig2 = omega + alpha * (eps ** 2) + beta * sig2
            sig2 = np.maximum(sig2, 1e-30)
            if return_paths:
                paths[:, t + 1] = np.exp(X)
        if return_paths:
            return p0 * paths
        return p0 * np.exp(X)

    # ---- 精确闭式合成（const 扩散波动率） ----
    sigma_daily = float(params.get('sigma_daily', params.get('sigma0_daily', 0.0)))
    T = float(horizon_days)
    sigma_bar = sigma_daily / math.sqrt(BARS_PER_DAY)
    n_steps = T * BARS_PER_DAY
    diff_var = sigma_bar ** 2 * n_steps          # = σ_daily²·T
    diff_std = sigma_bar * math.sqrt(n_steps)    # = σ_daily·√T
    Z = rng.standard_normal(n_paths)
    logret = -0.5 * diff_var + diff_std * Z
    if lam > 0 and np.isfinite(p):
        nj = rng.poisson(lam * T, n_paths)
        tot_jump = np.zeros(n_paths)
        for jc in np.unique(nj[nj > 0]):
            idx = np.where(nj == jc)[0]
            tot_jump[idx] = _sample_kou(rng, idx.size * jc, p, eta1, eta2).reshape(idx.size, jc).sum(axis=1)
        logret = logret + tot_jump
    terminal = p0 * np.exp(logret)
    if return_z:
        return terminal, Z
    return terminal


# =============================================================================
# Step 6 — E[IL] 蒙特卡洛估计（控制变量 + 收敛判据）
# =============================================================================
def expected_il_jump_mc(p0, Delta, horizon_days, params, sigma_gbm_annual=None,
                        n_paths_init=5000, max_paths=200000, target_rel_se=0.01,
                        use_control_variate=True, seed=20260901, vol_mode='const'):
    """
    E[IL] 蒙特卡洛主方法（spec 2.2 方法A）。

    - 复用同一批 Z，同时算「跳跃 MC」与「λ=0 退化的 GBM MC」。
    - 控制变量：E[IL]_CV = E[IL]_jump,MC − (E[IL]_GBM,MC − E[IL]_GBM,closed)。
    - 收敛：n_paths 从 n_paths_init 倍增直到 CV 估计相对 SE < target_rel_se 或到 max_paths。

    sigma_gbm_annual：控制变量 / λ→0 退化所对照的 GBM 闭式解所用年化 σ。
      默认用模型自身 σ_daily·sqrt(365)（即 σ_0 去跳扩散波动率）；
      若传 None 则用 params['sigma0_daily']·sqrt(365)。

    返回 dict：
      E_IL_jump, SE_jump, E_IL_gbm_mc, E_IL_gbm_closed, E_IL_cv, SE_cv,
      n_paths_used, rel_se_cv, kappa_diffusion(=jump/gbm_closed)
    """
    p0 = float(p0)
    sigma_daily = float(params.get('sigma_daily', params.get('sigma0_daily', 0.0)))
    if sigma_gbm_annual is None:
        sigma_gbm_annual = sigma_daily * math.sqrt(DAYS_PER_YEAR)
    t_years = horizon_days / DAYS_PER_YEAR
    E_gbm_closed = gbm_e_il(sigma_gbm_annual, t_years, Delta)

    # 常数扩散波动率下的精确闭式合成（vol_mode='const'）；跳跃项由 params['lambda'] 控制
    lam = float(params.get('lambda', 0.0))
    p_j = float(params.get('p', np.nan))
    eta1 = float(params.get('eta1', np.nan))
    eta2 = float(params.get('eta2', np.nan))
    T = float(horizon_days)
    sigma_bar = sigma_daily / math.sqrt(BARS_PER_DAY)
    n_steps = T * BARS_PER_DAY
    diff_var = sigma_bar ** 2 * n_steps
    diff_std = sigma_bar * math.sqrt(n_steps)

    n = n_paths_init
    best = None
    while True:
        rng = np.random.default_rng(seed)
        Z = rng.standard_normal(n)
        logret_gbm = -0.5 * diff_var + diff_std * Z
        logret_jump = logret_gbm.copy()
        if lam > 0 and np.isfinite(p_j):
            nj = rng.poisson(lam * T, n)
            for jc in np.unique(nj[nj > 0]):
                idx = np.where(nj == jc)[0]
                logret_jump[idx] += _sample_kou(rng, idx.size * jc, p_j, eta1, eta2).reshape(idx.size, jc).sum(axis=1)
        g_jump = il_loss_vec(p0 * np.exp(logret_jump), Delta)
        g_gbm = il_loss_vec(p0 * np.exp(logret_gbm), Delta)
        E_jump = float(g_jump.mean())
        E_gbm_mc = float(g_gbm.mean())
        E_cv = E_jump - (E_gbm_mc - E_gbm_closed)
        se_jump = float(g_jump.std(ddof=1) / math.sqrt(n))
        se_cv = float((g_jump - g_gbm).std(ddof=1) / math.sqrt(n)) if use_control_variate else se_jump
        best = dict(E_IL_jump=E_jump, SE_jump=se_jump, E_IL_gbm_mc=E_gbm_mc,
                    E_IL_gbm_closed=E_gbm_closed, E_IL_cv=E_cv, SE_cv=se_cv,
                    n_paths_used=n, rel_se_cv=(se_cv / abs(E_cv) if E_cv else np.nan),
                    rel_se_jump=(se_jump / abs(E_jump) if E_jump else np.nan))
        if use_control_variate:
            rel = best['rel_se_cv']
        else:
            rel = best['rel_se_jump']
        if (rel is not None and np.isfinite(rel) and rel < target_rel_se) or n >= max_paths:
            break
        n = min(n * 2, max_paths)
    best['kappa_diffusion'] = E_cv / E_gbm_closed if E_gbm_closed else np.nan
    return best


# =============================================================================
# 便捷：从 5m close 全链路估参
# =============================================================================
def params_from_close(close, window=78, k=4.0, fit_garch=True):
    """5m close 价 → 对数收益 → 估参 dict（等价 detect_jumps + estimate_kou_garch_params）。"""
    c = np.asarray(close, dtype=float)
    c = c[np.isfinite(c) & (c > 0)]
    r = np.diff(np.log(c))
    flags, sigma_bar = detect_jumps(r, window=window, k=k)
    return estimate_kou_garch_params(r, flags, sigma_bar, window=window, k=k, fit_garch=fit_garch)
