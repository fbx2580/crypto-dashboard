#!/bin/bash
# TUHASEN P0 健康巡检脚本
# 原则：异常才推微信，正常静默
# cron: */5 * * * * /bin/bash /root/.openclaw/workspace/crypto-dashboard/health-check.sh

set -o pipefail
DIR="/root/.openclaw/workspace/crypto-dashboard"
LOG="/tmp/health-check.log"
ALERTS=""

log() { echo "[$(date '+%H:%M:%S')] $1" >> "$LOG"; }
alert() { ALERTS="${ALERTS}$1\n"; }

# ─── 1. 进程存活（7 核心进程） ───
# whale-monitor.js 已改为 rt-daemon.js 30s spawn 的瞬态 one-shot，不按常驻检查
PROCS="rt-daemon.js binance-fetcher.js jin10-scraper.js monitor.js price-alert.js source-monitor.js server.js quant-server.js"
for proc in $PROCS; do
  if ! pgrep -f "node $proc" > /dev/null 2>&1; then
    alert "❌ 进程挂掉: $proc"
  fi
done

# ─── 2. /api/status 健康（5 数据源） ───
STATUS=$(curl -s --max-time 5 http://127.0.0.1:3002/api/status 2>/dev/null)
if [ -z "$STATUS" ]; then
  alert "❌ /api/status 无响应（3002 挂了？）"
else
  FAILED=$(echo "$STATUS" | python3 -c "import json,sys; d=json.load(sys.stdin); print(','.join([c['name'] for c in d.get('checks',[]) if not c.get('ok')]))" 2>/dev/null)
  if [ -n "$FAILED" ]; then
    alert "⚠️ 数据源异常: $FAILED"
  fi
fi

# ─── 3. 端口监听 ───
for port in 3001 3002; do
  if ! ss -tlnp | grep -q ":${port} "; then
    alert "❌ 端口未监听: $port"
  fi
done

# ─── 4. nginx 存活 ───
if ! pgrep nginx > /dev/null 2>&1; then
  alert "❌ nginx 未运行"
fi

# ─── 5. 磁盘水位（每 15 分钟跑一次，通过 cron 控制频次） ───
# 仅在标记文件存在时执行（由另一个 cron 控制频次）
if [ -f /tmp/health-check-disk.flag ]; then
  DISK_PCT=$(df / | tail -1 | awk '{print $5}' | tr -d '%')
  if [ "$DISK_PCT" -gt 80 ]; then
    alert "⚠️ 磁盘使用率: ${DISK_PCT}%"
  fi
  DATA_SIZE=$(du -sm "$DIR/public/data" 2>/dev/null | cut -f1)
  if [ "$DATA_SIZE" -gt 500 ]; then
    alert "⚠️ data/ 目录: ${DATA_SIZE}MB"
  fi
  rm -f /tmp/health-check-disk.flag
fi

# ─── 6. 内存/负载（每 15 分钟） ───
if [ -f /tmp/health-check-mem.flag ]; then
  MEM_PCT=$(free | awk '/^Mem:/ {printf "%.0f", $3/$2*100}')
  if [ "$MEM_PCT" -gt 90 ]; then
    alert "⚠️ 内存使用率: ${MEM_PCT}%"
  fi
  LOAD=$(uptime | awk -F'load average:' '{print $2}' | awk '{print $1}' | tr -d ',')
  CORES=$(nproc)
  if [ "$(echo "$LOAD > $CORES * 0.8" | bc -l 2>/dev/null || echo 0)" = "1" ]; then
    alert "⚠️ 负载偏高: ${LOAD} (cores: ${CORES})"
  fi
  rm -f /tmp/health-check-mem.flag
fi

# ─── 7. 日志大小（每小时） ───
if [ -f /tmp/health-check-log.flag ]; then
  for f in /tmp/server.log /tmp/server-v2.log /tmp/quant-3002.log /tmp/supervisor.log /tmp/quality.log; do
    if [ -f "$f" ]; then
      SIZE=$(du -sm "$f" 2>/dev/null | cut -f1)
      if [ "$SIZE" -gt 100 ]; then
        alert "⚠️ 日志过大: $f (${SIZE}MB)"
      fi
    fi
  done
  rm -f /tmp/health-check-log.flag
fi

# ─── 推送告警 ───
if [ -n "$ALERTS" ]; then
  MSG="🚨 TUHASEN 巡检告警\n$(date '+%Y-%m-%d %H:%M:%S')\n${ALERTS}"
  echo -e "$MSG" >> "$LOG"
  # 告警已写入 /tmp/tuhasen-alerts.log（COO session 可监控此文件）
  echo -e "$MSG" >> /tmp/tuhasen-alerts.log
fi

# 心跳（有告警时跳过，避免"all clear"和告警同时出现）
if [ -z "$ALERTS" ]; then
  echo "[$(date '+%H:%M:%S')] ✅ all clear" >> "$LOG"
fi
