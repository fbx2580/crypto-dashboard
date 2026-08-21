#!/bin/bash
# ─── 数据库备份 v3：SQLite 官方在线备份 (VACUUM INTO) + gzip ───
# 每天 03:00 UTC（北京 11:00）执行，保留 7 天
#
# 修复说明（2026-08-21）：
#   - v2 用 `node -e` 内联 `return new Promise(...)`，Node v24 下 -e 顶层 return 非法，
#     自 2026-08-19 起每天 03:00 备份全部 FAIL。
#   - v3 改用系统 sqlite3 CLI 的 `VACUUM INTO`（SQLite 官方在线备份，边写边备不损坏）。
#     注意：research.db 是 WAL 模式且被多个流水线进程持续写入（~20MB/min），
#     用 `.backup` 会在热点页上不断重读导致 livelock（卡死不退），
#     故采用 `VACUUM INTO`（读事务内取一致性快照，WAL 下不阻塞写、不会 livelock）。
#   - 不用 cp 复制正在写入的库、不用 node -e dump。
#   - 新增 research.db（研究主库，387M+，此前被漏掉）。
set -uo pipefail

BACKUP_DIR="/root/backups/db"
DATE=$(date +%Y%m%d)
mkdir -p "$BACKUP_DIR"

cd /root/.openclaw/workspace/crypto-dashboard || { echo "[backup] cd failed"; exit 1; }

# 备份清单：研究主库 + 原有四个库（不存在/空库自动跳过，不中断）
DBS=(
  data/research.db
  data/dashboard.db
  public/data/data.db
  public/data/snapshots.db
  public/data/radar_tracking.db
)

FAIL=0
for db in "${DBS[@]}"; do
    if [ ! -f "$db" ]; then
        echo "[backup] SKIP (missing) $db"
        continue
    fi
    size=$(stat -c%s "$db" 2>/dev/null || echo 0)
    if [ "$size" -eq 0 ]; then
        echo "[backup] SKIP (empty 0B) $db"
        continue
    fi
    name=$(basename "$db" .db)
    raw="$BACKUP_DIR/${name}_${DATE}.db"
    out="$BACKUP_DIR/${name}_${DATE}.db.gz"
    rm -f "$raw"   # VACUUM INTO 要求目标文件不存在
    echo "[backup] backing up $db (${size} bytes) -> $out"
    if sqlite3 "$db" "VACUUM INTO '$raw'"; then
        if [ -s "$raw" ]; then
            gzip -f "$raw"
            if [ -s "$out" ]; then
                echo "[backup] OK $name -> $(du -h "$out" | cut -f1)"
            else
                echo "[backup] FAIL $db (gzip output empty)"
                FAIL=1
            fi
        else
            echo "[backup] FAIL $db (VACUUM INTO produced empty file)"
            FAIL=1
        fi
    else
        echo "[backup] FAIL $db (VACUUM INTO error)"
        FAIL=1
    fi
done

# 保留 7 天
find "$BACKUP_DIR" -name '*.db.gz' -mtime +7 -delete

echo "[backup] done $(date)"
exit $FAIL
