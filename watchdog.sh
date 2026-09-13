#!/bin/bash
# supervisor 看门狗：确保 supervisor.sh 始终存活
# cron: * * * * * /bin/bash /root/.openclaw/workspace/crypto-dashboard/watchdog.sh

if ! pgrep -f "bash supervisor.sh" > /dev/null 2>&1; then
  echo "[$(date)] ⚠️ supervisor.sh 挂了，重启..." >> /tmp/watchdog.log
  cd /root/.openclaw/workspace/crypto-dashboard
  nohup bash supervisor.sh > /dev/null 2>&1 &
  echo "[$(date)] ✅ supervisor restarted PID=$!" >> /tmp/watchdog.log
fi

# ─── exec-gateway 保活看护（2026-09-13 运维，**仅追加·先备份·可回滚**） ───
# 作用：确保本机保活脚本 /root/.openclaw/workspace-ops/scripts/exec-gateway-supervise.sh 常驻
#       （它再以 10s 轮询保活 127.0.0.1:3010 网关）。判活以 pidfile + ps 为准，避免 pgrep 子串误命中。
# 边界：只保进程存活，不重放任何请求；网关写路径仍需「令牌 + 服务器侧 arm」。
# 回滚（一行）：cp /root/.openclaw/workspace-ops/state/watchdog.sh.bak-20260913T173139Z /root/.openclaw/workspace/crypto-dashboard/watchdog.sh
GWSUP_PID=/root/.openclaw/workspace-ops/state/exec-gateway-supervise.pid
GWSUP_ALIVE=0
if [ -f "$GWSUP_PID" ]; then
  _p=$(cat "$GWSUP_PID" 2>/dev/null || echo 0)
  if [ -n "${_p:-}" ] && kill -0 "$_p" 2>/dev/null && ps -p "$_p" -o args= 2>/dev/null | grep -q "exec-gateway-supervise"; then
    GWSUP_ALIVE=1
  fi
fi
if [ "$GWSUP_ALIVE" != "1" ]; then
  echo "[$(date -u +%FT%TZ)] ⚠️ exec-gateway 保活脚本不在，拉起..." >> /tmp/watchdog.log
  nohup /bin/sh /root/.openclaw/workspace-ops/scripts/exec-gateway-supervise.sh > /dev/null 2>&1 &
  echo "[$(date -u +%FT%TZ)] ✅ exec-gateway-supervise restarted PID=$!" >> /tmp/watchdog.log
fi
