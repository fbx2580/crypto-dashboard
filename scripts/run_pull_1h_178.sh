#!/usr/bin/env bash
# =====================================================================
# run_pull_1h_178.sh — 178 缺池 1h 线补拉（4 组 chain×protocol 顺序执行）
# 后台运行：cd /root/.openclaw/workspace/crypto-dashboard && \
#           nohup bash scripts/run_pull_1h_178.sh > /tmp/pull_1h_178.log 2>&1 &
# 说明：不加 --reset，脚本自带断点续跑，自动跳过已试跑的 v3-eth 2 池。
# =====================================================================
set -u

cd /root/.openclaw/workspace/crypto-dashboard

echo "=============================================================="
echo "[START] $(date '+%Y-%m-%d %H:%M:%S %Z') 178 池 1h 线全量拉取开始"
echo "=============================================================="

# ── 组 1/4：eth / uniswap-v3（72 池，已试跑 2 池，断点续跑自动跳过）──
echo ""
echo "===== [组 1/4] eth/uniswap-v3 @ $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
node scripts/pull_candidate_hourly.js --chain eth --protocol uniswap-v3 --subgraph-id 5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV
echo "  ↪ 组 1/4 退出码=$?"

# ── 组 2/4：bsc / uniswap-v3（12 池）──
echo ""
echo "===== [组 2/4] bsc/uniswap-v3 @ $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
node scripts/pull_candidate_hourly.js --chain bsc --protocol uniswap-v3 --subgraph-id F85MNzUGYqgSHSHRGgeVMNsdnW1KtZSVgFULumXRZTw2
echo "  ↪ 组 2/4 退出码=$?"

# ── 组 3/4：eth / uniswap-v4（87 池）──
echo ""
echo "===== [组 3/4] eth/uniswap-v4 @ $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
node scripts/pull_candidate_hourly.js --chain eth --protocol uniswap-v4 --subgraph-id DiYPVdygkfjDWhbxGSqAQxwBKmfKnkWQojqeM2rkLb3G
echo "  ↪ 组 3/4 退出码=$?"

# ── 组 4/4：bsc / uniswap-v4（7 池）──
echo ""
echo "===== [组 4/4] bsc/uniswap-v4 @ $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
node scripts/pull_candidate_hourly.js --chain bsc --protocol uniswap-v4 --subgraph-id EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX
echo "  ↪ 组 4/4 退出码=$?"

echo ""
echo "=============================================================="
echo "[DONE] $(date '+%Y-%m-%d %H:%M:%S %Z') 全部 4 组拉取结束"
echo "=============================================================="
