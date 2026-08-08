#!/bin/bash
# supervisor 看门狗：确保 supervisor.sh 始终存活
# cron: * * * * * /bin/bash /root/.openclaw/workspace/crypto-dashboard/watchdog.sh

if ! pgrep -f "bash supervisor.sh" > /dev/null 2>&1; then
  echo "[$(date)] ⚠️ supervisor.sh 挂了，重启..." >> /tmp/watchdog.log
  cd /root/.openclaw/workspace/crypto-dashboard
  nohup bash supervisor.sh > /dev/null 2>&1 &
  echo "[$(date)] ✅ supervisor restarted PID=$!" >> /tmp/watchdog.log
fi
