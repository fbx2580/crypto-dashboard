#!/usr/bin/env bash
# =====================================================================
# run_all_pulls.sh — P2-B 串行拉取 5 组合全量池名单（后台 detach 运行）
#
# 每个组合独立日志文件 data/pull_{chain}_{protocol}.log；
# 本 launcher 自身日志 → data/pull_all_launcher.log（由调用方重定向）。
# 串行执行：一个组合拉完（含全部退避）再拉下一个，避免 5 路并发
# 同时轰 The Graph 网关触发海量 bad indexers。
# 每个组合 --reset 从头干净枚举（UPSERT 幂等，不删既有行）。
#
# DQ 门接入（2026-08-24）：所有 pull 完成后、冻结（a7b-freeze-main.js）之前，
# 跑 node scripts/dq-gate.js；任一 FAIL 则非零退出中断后续（等价 set -e 语义，
# 但只对门这一步生效，不改变既有 pull 的容错行为）。
# =====================================================================
set -u
cd /root/.openclaw/workspace/crypto-dashboard || exit 1

BSC="0x55d398326f99059ff775485246999027b3197955,0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d,0xe9e7cea3dedca5984780bafc599bd69add087d56,0xc5f0f7b66764f6ec8c8dff7ba683102295e16409,0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3,0x14016e85a25aeb13065688cafb43044c2ef86784"
ETH="0xdac17f958d2ee523a2206206994597c13d831ec7,0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48,0x6b175474e89094c44da98b954eedeac495271d0f"

run() {
  local chain="$1" protocol="$2" subgraph="$3" stable="$4"
  local logf="data/pull_${chain}_${protocol}.log"
  echo "[launcher] $(date '+%F %T %z') 开始 ${chain}/${protocol} → ${logf}"
  node pull_universe.js \
    --chain "$chain" --protocol "$protocol" --subgraph-id "$subgraph" \
    --stable-list "$stable" --reset \
    >/dev/null 2>> "$logf"
  local rc=$?
  echo "[launcher] $(date '+%F %T %z') 结束 ${chain}/${protocol} (exit=$rc) → ${logf}"
}

run bsc uniswap-v3    G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K   "$BSC"
run bsc uniswap-v4    EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX "$BSC"
run eth uniswap-v3    5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV "$ETH"
run eth uniswap-v4    DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G "$ETH"
run eth pancakeswap-v3 CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS "$ETH"

# ─── DQ 门：pull 之后、冻结（a7b-freeze-main.js）之前 ───
echo "[launcher] $(date '+%F %T %z') 跑 DQ 门 node scripts/dq-gate.js ..."
node scripts/dq-gate.js
gate_rc=$?
if [ "$gate_rc" -ne 0 ]; then
  echo "[launcher] $(date '+%F %T %z') ❌ DQ 门未通过 (exit=$gate_rc)，中断后续冻结。" >&2
  echo "[launcher] 见 data/dq_gate_result.json 与 dq_check_result(status=fail)；清理脏数据后重跑。" >&2
  exit "$gate_rc"
fi
echo "[launcher] $(date '+%F %T %z') ✅ DQ 门通过，可继续冻结：node scripts/a7b-freeze-main.js"

echo "[launcher] $(date '+%F %T %z') 全部完成"
