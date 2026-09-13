#!/bin/sh
# 全局保活：采集器 + 服务 + 隧道 + OpenClaw Gateway，挂了秒级重启
# 2026-08-11: 新增 OpenClaw Gateway 自愈
DIR=$(dirname "$0")
LOG="/tmp/supervisor.log"

log() { echo "[$(date '+%H:%M:%S')] $1" >> "$LOG"; }

# 保活列表（2026-08-10: rt-daemon.js 是 eth-monitor.js/rss-fetcher.js/whale-monitor.js 的调度 daemon）
# whale-monitor.js 已改为瞬态 one-shot，由 rt-daemon.js 30s spawn，不再独立保活
PROCS="rt-daemon.js binance-fetcher.js jin10-scraper.js monitor.js price-alert.js source-monitor.js"

# server.js 单独管（需要传 cwd）
check_server() {
  if ! pgrep -f "node server.js" > /dev/null 2>&1; then
    log "🔄 server.js 挂了，重启..."
    cd "$DIR" && nohup node server.js > /tmp/server-v2.log 2>&1 &
    sleep 2
    if pgrep -f "node server.js" > /dev/null 2>&1; then
      log "✅ server.js restarted"
    else
      log "❌ server.js 重启失败"
    fi
  fi
}

# quant-server 数据中心保活
check_quant() {
  if ! pgrep -f "node quant-server.js" > /dev/null 2>&1; then
    log "🔄 quant-server.js 挂了，重启..."
    # 先释放端口避免 EADDRINUSE（旧进程 TCP 可能未完全关闭）
    fuser -k 3002/tcp 2>/dev/null; sleep 2
    cd "$DIR" && nohup node quant-server.js > /tmp/quant-3002.log 2>&1 &
    sleep 2
    if pgrep -f "node quant-server.js" > /dev/null 2>&1; then
      log "✅ quant-server.js restarted"
    else
      log "❌ quant-server.js 重启失败"
    fi
  fi
}

# cloudflared 隧道保活
check_tunnel() {
  if ! pgrep cloudflared > /dev/null 2>&1; then
    log "🔄 cloudflared 隧道挂了，重启..."
    nohup cloudflared tunnel --url http://localhost:8080 --no-autoupdate > /tmp/cloudflared.log 2>&1 &
    sleep 3
    local url=$(grep -oP 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' /tmp/cloudflared.log 2>/dev/null | tail -1)
    log "✅ 隧道重启: ${url:-waiting...}"
  fi
}

# 🆕 OpenClaw Gateway 自愈（2026-08-11）
check_openclaw() {
  if ! pgrep -f "node.*openclaw.*gateway" > /dev/null 2>&1; then
    log "🔄 OpenClaw Gateway 挂了，重启..."
    nohup /usr/bin/node /usr/lib/node_modules/openclaw/dist/index.js gateway --port 8443 > /tmp/openclaw-gateway.log 2>&1 &
    sleep 5
    if pgrep -f "node.*openclaw.*gateway" > /dev/null 2>&1; then
      log "✅ OpenClaw Gateway restarted"
    else
      log "❌ OpenClaw Gateway 重启失败"
    fi
  fi
}

# 采集器日志落盘目录（2026-09-13 新增：修复日志进黑洞导致故障潜伏 41h）
mkdir -p "$DIR/logs"

while true; do
  # 采集器
  for script in $PROCS; do
    if ! pgrep -f "node $script" > /dev/null 2>&1; then
      log "🔄 $script 挂了，重启..."
      if [ "$script" = "binance-fetcher.js" ]; then
        cd "$DIR" && nohup node "$script" daemon >> "$DIR/logs/${script%.js}.log" 2>&1 &
      else
        cd "$DIR" && nohup node "$script" >> "$DIR/logs/${script%.js}.log" 2>&1 &
      fi
      sleep 1
    fi
  done

  # server.js
  check_server
  check_quant

  # cloudflared 隧道
  check_tunnel

  # 🆕 OpenClaw Gateway 自愈
  check_openclaw

  sleep 10
done
