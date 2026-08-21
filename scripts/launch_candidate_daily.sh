#!/bin/bash
# =====================================================================
# launch_candidate_daily.sh — 后台启动 6 个候选池日线拉取进程（nohup setsid detach）
#
# 每个 chain×protocol 组合一个独立进程，各写各的日志 + 断点文件，
# stdout/stderr 重定向 /dev/null（脚本已自带落盘日志，避免重复）。
# PID 汇总写入 data/pull_daily_pids.txt。
# =====================================================================
set -u
cd "$(dirname "$0")/.." || exit 1

NODE="node"
SCRIPT="scripts/pull_candidate_daily.js"
PIDFILE="data/pull_daily_pids.txt"
: > "$PIDFILE"

launch() {
  local chain="$1" protocol="$2" subgraph="$3"
  local out="data/pull_daily_${chain}_${protocol}.log"
  echo "🚀 启动 ${chain}/${protocol} subgraph=${subgraph} → ${out}"
  # setsid detach + nohup，脚本自身落盘日志，stdout/stderr 丢弃
  setsid nohup "$NODE" "$SCRIPT" \
    --chain "$chain" --protocol "$protocol" --subgraph-id "$subgraph" \
    > /dev/null 2>&1 < /dev/null &
  local pid=$!
  echo "${chain} ${protocol} ${pid}" >> "$PIDFILE"
  echo "   PID=${pid}"
}

launch bsc uniswap-v3     G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K
launch bsc uniswap-v4     EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX
launch eth uniswap-v3     5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV
launch eth uniswap-v4     DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G
launch eth pancakeswap-v3 CJYGNhb7RvnhfBDjqpRnD3oxgyhibzc7fkAMa38YV3oS
launch bsc pancakeswap-v3 Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ

echo ""
echo "✅ 已启动 6 个进程，PID 清单："
cat "$PIDFILE"
