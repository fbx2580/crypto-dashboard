#!/usr/bin/env bash
# =====================================================================
# run_pull_5m_history.sh — 559 池 5m K线 全生命周期历史补全（eth 组 + bsc 组 顺序执行）
#
# 数据源 Birdeye /defi/v3/ohlcv/pair type=5m；写 pool_5m_birdeye.db.pool_5m（UPSERT 幂等）。
# 拉数脚本自带：429 指数退避 / 断点续跑(state) / 连续 2 次熔断。
# 本脚本只做「顺序跑 eth → bsc」，不加 --reset（断点续跑，重复启动自动跳过已完成池）。
#
# 后台启动：
#   cd /root/.openclaw/workspace/crypto-dashboard && \
#   nohup bash scripts/run_pull_5m_history.sh > /tmp/pull_5m_history.log 2>&1 &
#
# 进度查询：
#   tail -f /tmp/pull_5m_history.log                       # 总日志（本脚本 + 子进程镜像）
#   tail -f data/pull_5m_history_eth.log                   # eth 组子脚本日志
#   tail -f data/pull_5m_history_bsc.log                   # bsc 组子脚本日志
#   cat data/pull_5m_history_eth_state.json                # eth 断点 state
#   cat data/pull_5m_history_bsc_state.json                # bsc 断点 state
# =====================================================================
set -u

cd /root/.openclaw/workspace/crypto-dashboard

# ── 防重复启动：检测是否有本脚本或同名拉数脚本在跑（本脚本自身 PID 除外）──
SELF=$$
if pgrep -f 'run_pull_5m_history.sh' | grep -v "^${SELF}$" >/dev/null 2>&1; then
  echo "[ABORT] 检测到已有 run_pull_5m_history.sh 在跑，避免重复，退出。"
  exit 1
fi
if pgrep -f 'pull_5m_history.js' >/dev/null 2>&1; then
  echo "[ABORT] 检测到已有 pull_5m_history.js 在跑，避免重复，退出。"
  exit 1
fi

echo "=============================================================="
echo "[START] $(date '+%Y-%m-%d %H:%M:%S %Z') 559 池 5m 线全量历史补全开始"
echo "  pid=${SELF} | eth(330) → bsc(230) 顺序执行"
echo "=============================================================="

OVERALL=0

# ── 组 1/2：eth（330 池，补全起点 2022-11-18）──
echo ""
echo "===== [组 1/2] eth @ $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
node scripts/pull_5m_history.js --chain eth
RC=$?
echo "  ↪ 组 1/2 eth 退出码=${RC}"
[ $RC -ne 0 ] && OVERALL=1

# ── 组 2/2：bsc（230 池，补全起点 2023-03-15）──
echo ""
echo "===== [组 2/2] bsc @ $(date '+%Y-%m-%d %H:%M:%S %Z') ====="
node scripts/pull_5m_history.js --chain bsc
RC=$?
echo "  ↪ 组 2/2 bsc 退出码=${RC}"
[ $RC -ne 0 ] && OVERALL=1

echo ""
echo "=============================================================="
echo "[DONE] $(date '+%Y-%m-%d %H:%M:%S %Z') 全部拉取结束（OVERALL=${OVERALL}）"
echo "=============================================================="

exit $OVERALL
