#!/bin/bash
# 证书到期巡检 + 日志大小巡检（作为 hourly cron）
# cron: 0 * * * * /bin/bash /root/.openclaw/workspace/crypto-dashboard/cert-check.sh

LOG="/tmp/health-check.log"
ALERTS=""

# 证书到期检查（acme.sh）
CERT_INFO=$(/root/.acme.sh/acme.sh --list 2>/dev/null | tail -1)
if echo "$CERT_INFO" | grep -q "tuhasen.top"; then
  RENEW_DATE=$(echo "$CERT_INFO" | awk '{print $NF}')
  DAYS_LEFT=$(( ($(date -d "$RENEW_DATE" +%s) - $(date +%s)) / 86400 ))
  if [ "$DAYS_LEFT" -lt 30 ]; then
    ALERTS="${ALERTS}⚠️ 证书 ${DAYS_LEFT} 天后到期\n"
  fi
fi

# 日志大小巡检
for f in /tmp/server.log /tmp/server-v2.log /tmp/quant-3002.log /tmp/supervisor.log /tmp/quality.log /tmp/social-sentiment.log /tmp/auto-git.log; do
  if [ -f "$f" ]; then
    SIZE=$(du -sm "$f" 2>/dev/null | cut -f1)
    if [ "$SIZE" -gt 100 ]; then
      ALERTS="${ALERTS}⚠️ 日志过大: $(basename $f) ${SIZE}MB\n"
    fi
  fi
done

if [ -n "$ALERTS" ]; then
  MSG="🔧 TUHASEN 系统巡检\n$(date '+%Y-%m-%d %H:%M:%S')\n${ALERTS}"
  echo -e "$MSG" >> "$LOG"
  echo -e "$MSG" >> /tmp/tuhasen-alerts.log
fi
