# P4 特征模块 · 两版口径与引用清单（版本隔离台账）

- 建立日期：2026-09-17 UTC｜建立者：开发工程师（developer，收口任务 subagent）
- 依据（只读）：`/root/.openclaw/workspace-tester/output/独立复算-p4两版本金口径-2026-09-17.md`
- 性质：**标注 / 护栏文件，不含任何算法或参数改动**；不触发任何重跑，不覆盖任何历史产物。
- 标注约定：`[实测]` 本次或测试报告实际跑出/ grep 到；`[声称]` 文档注释里的说法；`[推断]` 由实测外推。

---

## 1. 两版基本盘

| 项 | 版本 A（旧代） | 版本 B（主线） |
|---|---|---|
| 脚本 | `workspace/crypto-dashboard/scripts/p4_oos_point_in_time_features.py` | `workspace-quant/scripts/p4_oos_point_in_time_features_fixed.py` |
| 状态 | **自 2026-09-17 起废弃，非主线**（文件头已加废弃块） | **主线**（文件头已加主线声明） |
| 本金 | `REF_CAPITAL = 100.0`（`:72`），但同文件 `CAPITAL = 1000.0`（`:74`）⇒ **同文件内 100 vs 1000 不自洽** `[实测]`（报告 §0） | `REF_CAPITAL = 1000.0`（`:71`）= `CAPITAL = 1000.0`（`:73`）⇒ 自洽 `[实测]` |
| gas 常量源 | `p3_reworks/gas_caliber.py` 的 `GAS_PRICE_GWEI / NATIVE_USD`（单一源 `ACTIVE_CALIBER='exec_floor_1gwei'`：**bsc 1 gwei / 654.25**） | 同文件的 `GAS_PRICE_GWEI_PREREG_UPPER / NATIVE_USD_PREREG_UPPER`（`prereg_upper_5gwei`：**bsc 5 gwei / 800.0**） |
| 主产物 | `workspace/crypto-dashboard/data/p4_oos_walkforward_results.csv`（**2026-09-05 21:59**） | `workspace-quant/data/p4_oos_walkforward_results_fixed.csv`（**2026-09-09 03:19**） |

### 关键差异（报告 §2，61 对增删行中至少 7 处实现差异）

| # | 项目 | A | B |
|---|---|---|---|
| 1 | `REF_CAPITAL` | 100.0 | 1000.0（旋钮 #13） |
| 2 | `IL_FALLBACK_KAPPA` | 1.13（冻结 κ） | 1.30（预注册保守上界） |
| 3 | `CAPTURE` | 拟合曲线 {0.5%:0.18, 1%:0.45, 2%:0.63, 5%:1.00} | 四档平坦 0.50（预注册） |
| 4 | 选池逻辑 | `argmax` over 4 档 Δ | `SINGLE_BUCKET_NO_ARGMAX=True`，冻结 Δ=1%（旋钮 #1） |
| 5 | `fee_frac` | `eps_d*cap_d*float(fee_tvl.sum())`（`:357`，**漏乘 `pin`**） | `eps_d*cap_d*float(fee_tvl.sum()) * pin`（`:380`） |
| 6 | gas 价/币价常量源 | `exec_floor_1gwei`（1 gwei / 654.25） | `prereg_upper_5gwei`（5 gwei / 800） |
| 7 | 其他 | `CUT_POINT_TS` 硬编码 + `_GC_DIR` 绝对路径 | `CUT_POINT_UTC` 往返断言 + 相对路径 |

### 已证伪的表述（禁止再引用）

- **「A 是 10× 放大 bug」不成立** `[实测]`（报告 §3.2 / §7①）：两版实际落地的 gas 差 = **1.6356×**（25 池实测），
  因 B 在把分母 ×10 的同时把 gas 价 ×6.1139，二者几乎抵消；「10×」只在"仅换分母、不换 gas 价"的理想化对照下精确成立。
  且方向相反：$100 让 gas 更大、net 更差 ⇒ 放大的是**成本**，不是收益。
- 因此本台账及两版文件头标注**一律不采用「10×」表述**。
- 本金 $100 vs $1000 的判定：报告 §4 = 「有据的旋钮变更」，**不是实测 bug**（证据互斥，无法单方判定）；
  其签署/审批记录在 quant 侧未检索到（报告 §9）。

---

## 2. 活引用清单（`grep -rn` 实测，含测试报告遗漏项的补全）

### 2.1 指向版本 A

| # | 引用点 | 形式 | 是否跨版混用 | 备注 |
|---|---|---|---|---|
| A1 | `workspace/crypto-dashboard/scripts/p4_oos_walkforward.py:29` | `from p4_oos_point_in_time_features import (...)` | **否**（同版） | A 的主要产线入口 |
| A2 | `workspace-quant/scripts/p4_step3_time_leak_test.py:174` | `import p4_oos_point_in_time_features as F` | **否**（同版） | 该文件 `:24 BASE='/root/.openclaw/workspace/crypto-dashboard'`，经 `sys.path` 落到 A（报告 §5 更正了"在 dashboard 目录"的写法） |
| A3 | `workspace-quant/output/R1b_ast_check_2026-09-13.py:12` | 绝对路径引用 A | **否** | 只读校验脚本（报告 §5 补漏项） |
| A4 | `workspace-quant/output/R1c_proof_2026-09-13.py:23` | 绝对路径引用 A | **否** | 只读证明脚本（报告 §5 补漏项） |
| A5 | `workspace-tester/output/_tr1b_verify/ast_check.py:13` | 绝对路径引用 A | **否** | 本次 grep 额外发现（tester 侧只读校验副本） |
| A6 | `workspace-quant/scripts/_p4_fix_leaks.py:37,80,92-93` | 读取 A 文本 → 生成/改写 B（含 `from ... import` 文本替换） | **⚠️ 是（跨版工具，非运行时混用）** | A→B 单向派生生成器；它是 B 的来源，改版时必须同步审查 |
| A7 | `workspace/crypto-dashboard/scripts/p4_oos_point_in_time_features.py:20,445` | 文档字符串 / usage 文本自引用 | 否 | — |

### 2.2 指向版本 B

| # | 引用点 | 形式 | 是否跨版混用 | 备注 |
|---|---|---|---|---|
| B1 | `workspace-quant/scripts/p4_gold_standard_run.py:32` | `import p4_oos_point_in_time_features_fixed as M` | 否 | 金标准入口 |
| B2 | `workspace-quant/scripts/p4_oos_walkforward_fixed.py:29` | `from p4_oos_point_in_time_features_fixed import (...)` | 否 | B 的主要产线入口 |
| B3 | `workspace-quant/scripts/p4_step3_time_leak_test_fixed.py:38,120`（import）+ `:123`（读 B 源文本） | import + 文本读取 | 否 | 与 A2 的 `p4_step3_time_leak_test.py` **同族并存 ⇒ ⚠️ 跨版并存风险**（非同一进程导入） |
| B4 | `workspace-quant/scripts/s4_fix_v2_2026-09-12.py:36` | `PIT_PY = .../p4_oos_point_in_time_features_fixed.py`，**会改写 B** | 否（同版） | 报告 §5 补漏项；改写 B 属同版维护 |
| B5 | `workspace-quant/scripts/s4a_same_threshold_rescreen_2026-09-12.py:114` | 文档说明 `import ..._fixed`（配方文本） | 否 | 报告 §5 补漏项 |
| B6 | `workspace-quant/scripts/p4_unified_ledger_gasfix_2026-09-12.py:10` | 注释引用 `..._fixed.py:393` | 否 | 文档性引用 |
| B7 | `workspace-quant/scripts/p4_oos_point_in_time_features_fixed_prepin.py:73` | 作废模板，同族 | **⚠️ 需知（本金不一致）** | 本次实测其 `REF_CAPITAL = 100.0`（**$100**，与主线 $1000 相反；报告 §9 未核项已补核）；`__main__` 守卫需 `ALLOW_SUPERSEDED_TEMPLATE=1` 才可运行 ⇒ 默认拒跑，不产生新产物 |

### 2.3 跨版混用点汇总（须处置/已拦截）

| # | 场景 | 现状 |
|---|---|---|
| X1 | 同一进程同时 `importlib` 载入 A 与 B（测试报告 §3 的复算手法） | **已被护栏 fail-closed 拦截**（真 raise，见 §3）；只读取证需显式 `P4_ALLOW_CROSS_VERSION=1` |
| X2 | A2 `p4_step3_time_leak_test.py` 与 B3 `p4_step3_time_leak_test_fixed.py` 并存 | 未拦截（不同进程、不同文件名）；结论引用时必须注明出自哪版 |
| X3 | A6 `_p4_fix_leaks.py` 读 A 写 B | 未拦截（生成器，非运行时导入）；属"受控单向派生" |
| X4 | B7 `_prepin` 模板携带 $100 本金 | 默认拒跑（`ALLOW_SUPERSEDED_TEMPLATE` 守卫）；**不得作为口径来源** |
| X5 | 两版产物并存（A Sep-05 / B Sep-09），A 产物与 A 现代码脱钩 | 不回填、不覆盖、不重跑；引用旧结论须标日期 |

---

## 3. 运行时护栏（[P4-FORK-GUARD]，两版各一条）

- 位置：两版脚本导入区之后（`GAS_UNITS_VERIFIED` 显式 raise 之后），纯新增代码块，标记 `[P4-FORK-GUARD ...]` / `[P4-FORK-GUARD END]`。
- 语义：**导入期**判定，命中即 `RuntimeError` 退出（fail-closed），不进入任何计算路径。

| 版本 | 触发条件 (a) 主程序名 | 触发条件 (b) 已加载模块 | 绕过方法 |
|---|---|---|---|
| A | `__main__` 文件名以 `_fixed.py` 或 `_fixed_prepin.py` 结尾 | `sys.modules` 中存在 `p4_oos_point_in_time_features_fixed.py` / `..._fixed_prepin.py` | `P4_ALLOW_CROSS_VERSION=1`（仅限只读取证/对拍，禁止产线重跑） |
| B | `__main__` 文件名 ∈ {`p4_oos_point_in_time_features.py`, `p4_oos_walkforward.py`, `p4_step3_time_leak_test.py`}（A 命名族入口） | `sys.modules` 中存在 `p4_oos_point_in_time_features.py` | 同上 |

- 护栏**不改变任何现有计算结果**：只在导入期返回/抛出，不读取、不写入、不修改任何常量或函数。
- 已验证不误伤合法调用方：A ← `p4_oos_walkforward.py` / `p4_step3_time_leak_test.py`；B ← `p4_gold_standard_run.py`（均正常 import，见收口报告 §自证）。
- 已知副作用：测试报告 §3 那种"同进程同时载入两版做对拍"的复算手法，今后须显式加 `P4_ALLOW_CROSS_VERSION=1`，否则会真 raise —— 这是刻意的隔离效果。

---

## 4. 维护约定

1. 新增结论一律以 B 为准；引用 A 的旧数必须标注「A 版（$100）旧料，2026-09-05」。
2. 任何改动 B 的常量/参数 ⇒ 版本 +1 + 重签署（冻结表 #13/#1），旧值作废；A 不再接受任何功能性修改。
3. 不得跨版对比后直接下结论；跨版对拍须显式走 `P4_ALLOW_CROSS_VERSION=1` 并在产出物中声明。
4. 历史产物（json/csv）不回填、不覆盖、不重跑。
