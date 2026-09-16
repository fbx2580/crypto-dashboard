#!/bin/sh
# 回滚脚本 — 策略中台重构 2026-09-17
# 用法：sh rollback.sh          （回滚到改前版本）
#       sh rollback.sh --check  （只校验当前文件与备份 sha256 是否一致）
set -e
DIR=/root/.openclaw/workspace/crypto-dashboard
BK=$DIR/backup/strategy-center-2026-09-17
SRC_H=$BK/index.html.bak.20260916T162616Z
SRC_J=$BK/quant-strategy.js.bak.20260916T162616Z
TGT_H=$DIR/public/index.html
TGT_J=$DIR/public/quant-strategy.js

if [ ! -f "$SRC_H" ] || [ ! -f "$SRC_J" ]; then echo "备份缺失，拒绝回滚"; exit 1; fi

if [ "$1" = "--check" ]; then
  echo "== 备份 sha256 =="
  sha256sum "$SRC_H" "$SRC_J"
  echo "== 现文件 sha256 =="
  sha256sum "$TGT_H" "$TGT_J"
  exit 0
fi

cp -p "$TGT_H" "$TGT_H.bak.prerollback.$(date -u +%Y%m%dT%H%M%SZ)"
cp -p "$TGT_J" "$TGT_J.bak.prerollback.$(date -u +%Y%m%dT%H%M%SZ)"
cp -p "$SRC_H" "$TGT_H"
cp -p "$SRC_J" "$TGT_J"
echo "已回滚 index.html / quant-strategy.js → 2026-09-16T162616Z 版本"
echo "注：public/strategy-board.json 为新增只读文案件，回滚时留下不影响（旧 JS 不 fetch 它）"
sha256sum "$TGT_H" "$TGT_J"
