#!/bin/sh
# 回滚: 恢复 index.html 到本次修复前状态
set -e
DEST=/root/.openclaw/workspace/crypto-dashboard/public/index.html
SRC=/root/.openclaw/workspace/crypto-dashboard/backup/ticker-quote-fix-2026-09-17/index.html.bak
cp "$SRC" "$DEST"
echo "rolled back: $DEST <- $SRC"
sha256sum "$DEST"
