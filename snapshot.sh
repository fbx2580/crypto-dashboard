#!/bin/bash
# quant-snapshot.sh — atomic snapshot of ROI data for persistence
# Called by cron every 5 minutes
# Writes one JSON line to /data/daily-snapshots.json (append-only)

set -euo pipefail
SNAPSHOT_FILE="/data/daily-snapshots.json"
TEMP_FILE="/data/.daily-snapshots.tmp"

# Ensure data dir exists
mkdir -p /data

# Fetch ROI endpoint (timeout 10s, fail gracefully)
DATA=$(curl -s --max-time 10 http://localhost:3002/api/agent/roi 2>/dev/null || true)

if [ -z "$DATA" ] || ! echo "$DATA" | jq empty 2>/dev/null; then
  echo "[snapshot] $(date -u +%Y-%m-%dT%H:%M:%SZ) WARN: ROI endpoint returned empty or invalid JSON, skipping" >&2
  exit 0
fi

# Build snapshot line: one JSON object per line
SNAPSHOT=$(echo "$DATA" | jq -c '{
  date: (now | strftime("%Y-%m-%dT%H:%MZ")),
  tasks: (.tasks | length),
  ranking: .ranking
}')

# Atomic append: write to temp → mv (prevent partial writes)
cp "$SNAPSHOT_FILE" "$TEMP_FILE" 2>/dev/null || true
echo "$SNAPSHOT" >> "$TEMP_FILE"
mv "$TEMP_FILE" "$SNAPSHOT_FILE"

echo "[snapshot] $(date -u +%Y-%m-%dT%H:%M:%SZ) OK: $(echo "$SNAPSHOT" | jq -r '"tasks=\(.tasks) agents=\(.ranking | length)"')" >&2
