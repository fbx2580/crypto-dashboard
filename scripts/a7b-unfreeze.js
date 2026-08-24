#!/usr/bin/env node
// =====================================================================
// a7b-unfreeze.js — P0-2 主数据解冻（方案 1，与 a7b-freeze-main.js 配对）
//
// 职责：解除某表（或全部三表）的冻结态：
//   1) 删冻结快照表 pool_*_frozen_v1（DROP TABLE IF EXISTS）
//   2) 删 dataset_version 中对应 ds_id = 'DS-main:{table}' 的 freeze 行
//   —— 之后该表的 5 个已知 writer 冻结守卫会放行（恢复增量 UPSERT）。
//
// 铁律：只删 *_frozen_v1 快照表 + dataset_version 的 DS-main:* 元数据行；
//       严禁碰 pool_daily / pool_hourly / pool_universe 业务表及其它元数据。
//
// 用法：
//   node scripts/a7b-unfreeze.js --table pool_daily   # 解冻单表
//   node scripts/a7b-unfreeze.js --table pool_hourly --table pool_universe
//   node scripts/a7b-unfreeze.js --all                # 解冻全部三表
// =====================================================================

const path = require('path');
const Database = require('better-sqlite3');

const RESEARCH_DB = path.join(__dirname, '..', 'data', 'research.db');

const TABLES = {
  pool_daily: { snapshot: 'pool_daily_frozen_v1' },
  pool_hourly: { snapshot: 'pool_hourly_frozen_v1' },
  pool_universe: { snapshot: 'pool_universe_frozen_v1' },
};

function dsIdFor(table) {
  return `DS-main:${table}`;
}

function main() {
  const args = process.argv.slice(2);
  let tables = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--table' && args[i + 1]) {
      tables.push(args[++i]);
    } else if (args[i] === '--all') {
      tables = Object.keys(TABLES);
    }
  }
  if (tables.length === 0) {
    console.log('用法: node a7b-unfreeze.js --table <table> [--table <table> ...] | --all');
    console.log('可选表: ' + Object.keys(TABLES).join(', '));
    process.exit(2);
  }

  const db = new Database(RESEARCH_DB);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  for (const table of tables) {
    const meta = TABLES[table];
    if (!meta) {
      console.log(`⚠ 未知表 ${table}，跳过（可选: ${Object.keys(TABLES).join(', ')}）`);
      continue;
    }
    const dsId = dsIdFor(table);
    const hadDs = db.prepare(`SELECT 1 FROM dataset_version WHERE ds_id = ?`).get(dsId);
    const hadSnap = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?`).get(meta.snapshot);

    db.exec(`DROP TABLE IF EXISTS ${meta.snapshot};`);
    const del = db.prepare(`DELETE FROM dataset_version WHERE ds_id = ?`).run(dsId);

    console.log(`✅ 解冻 ${table}: 快照 ${meta.snapshot} ${hadSnap ? '已删' : '(本无)'} | dataset_version ${del.changes} 行已删${hadDs ? '' : '（本无）'}`);
  }

  db.close();
  console.log('DONE');
}

main();
