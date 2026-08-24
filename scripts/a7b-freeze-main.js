#!/usr/bin/env node
// =====================================================================
// a7b-freeze-main.js — P0-2 主数据版本化 + checksum + 冻结（方案 1 执行）
//
// 职责（对 pool_daily / pool_hourly / pool_universe 三张生产主表）：
//   0) 【DQ 门闩前置】冻结前先读 data/dq_gate_result.json，若 ok!=true 则拒绝冻结并 exit 1。
//   1) 按主键排序导出「内容字段」（排除 ingested_at / dq_flag 落库元数据列）
//      → 管道 sha256sum 算内容指纹（SHA-256，64 hex）。
//   2) 写 dataset_version 3 行（ds_id = 'DS-main:{table_name}'，kind='freeze'，
//      含 checksum / row_count / min_ts / max_ts，hash_cmd 完整写进 notes 保证可复现）。
//   3) 建冻结快照表 pool_*_frozen_v1（CREATE TABLE ... AS SELECT *，忠实全量复制）。
//
// 铁律：只新增 *_frozen_v1 快照表 + 写 dataset_version；严禁动任何现有业务数据行；
//       不改 a7-freeze.js 原脚本。
// 幂等：dataset_version 用 INSERT OR REPLACE（ds_id 主键）；快照表先 DROP IF EXISTS 再建，
//       重跑安全；checksum 由「外部 sqlite3 CLI 排序导出 → sha256sum」实时计算，可复现。
//
// 用法：
//   node scripts/a7b-freeze-main.js            # 完整冻结：DQ 门闩前置 + 算 checksum + 写版本 + 建快照
//   node scripts/a7b-freeze-main.js --verify   # 只重算 checksum，与 dataset_version 比对（不触发门闩）
// =====================================================================

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RESEARCH_DB = path.join(DATA_DIR, 'research.db');
const GATE_RESULT_FILE = path.join(DATA_DIR, 'dq_gate_result.json');

const FROZEN_BY = 'developer';
const KIND = 'freeze';

// ─── 三表元信息：内容字段（排除 ingested_at/dq_flag）+ 主键排序 + 时间列 ───
// 注意：content_cols 顺序 = 哈希导出顺序，直接决定 checksum，改动需重冻。
const TABLES = {
  pool_daily: {
    timeCol: 'date',
    orderBy: 'chain, canonical_address, date',
    snapshot: 'pool_daily_frozen_v1',
    contentCols: [
      'chain', 'protocol', 'canonical_address', 'date',
      'volume_usd', 'fees_usd', 'tvl_usd', 'close', 'open', 'high', 'low',
      'token0_price', 'token1_price', 'tx_count',
    ],
  },
  pool_hourly: {
    timeCol: 'hour',
    orderBy: 'chain, canonical_address, hour',
    snapshot: 'pool_hourly_frozen_v1',
    contentCols: [
      'chain', 'protocol', 'canonical_address', 'hour',
      'open', 'high', 'low', 'close',
      'volume_usd', 'fees_usd', 'tvl_usd',
      'tx_count', 'token0_price', 'token1_price', 'liquidity',
    ],
  },
  pool_universe: {
    timeCol: 'created_at_timestamp',
    orderBy: 'chain, canonical_address',
    snapshot: 'pool_universe_frozen_v1',
    contentCols: [
      'chain', 'canonical_address', 'protocol', 'fee_tier', 'token0', 'token1',
      'token0_symbol', 'token1_symbol', 'token0_decimals', 'token1_decimals',
      'volume_usd', 'fees_usd', 'tvl_usd', 'tx_count', 'liquidity', 'sqrt_price',
      'stage', 'status', 'drop_reason', 'created_at_timestamp',
    ],
  },
};

// ─── DQ 门闩前置：冻结前必须读到「DQ 门已通过」的结论，否则拒绝冻结 ───
function checkGateLatch() {
  let gate;
  try {
    gate = JSON.parse(fs.readFileSync(GATE_RESULT_FILE, 'utf8'));
  } catch (e) {
    console.error(`❌ 拒绝冻结：未找到 DQ 门结论文件 ${GATE_RESULT_FILE}`);
    console.error(`   请先运行 node scripts/dq-gate.js 生成门闩结论（跑在 pull 之后、冻结之前）。`);
    process.exit(1);
  }
  if (gate.ok !== true) {
    console.error(`❌ 拒绝冻结：DQ 门未通过（ok=${gate.ok}）`);
    const fails = (gate.failed || [])
      .map((f) => `${f.check_type}=${f.metric_value}（threshold=${f.threshold}）`)
      .join('; ');
    console.error(`   阻断项：${fails || '（见 dq_gate_result.json）'}`);
    console.error(`   请先用独立清脏脚本清理脏数据，再重跑 dq-gate.js 直到 ok=true 才能冻结。`);
    process.exit(1);
  }
  console.log(`✅ DQ 门已通过（run_id=${gate.run_id}，checked_at=${gate.checked_at}），允许冻结。`);
}

// ─── 构造可复现 hash_cmd（与 a7-freeze 同款：.mode tabs + .nullvalue NULL + 排序 SELECT → sha256sum） ───
function buildHashCmd(table, meta) {
  const select = `SELECT ${meta.contentCols.join(', ')} FROM ${table} ORDER BY ${meta.orderBy};`;
  return `(echo '.mode tabs'; echo '.nullvalue NULL'; echo '${select}') | sqlite3 -readonly ${RESEARCH_DB} | sha256sum`;
}

// ─── 实时计算 checksum（数据经管道流给 sha256sum，不进 Node 内存） ───
function computeChecksum(table, meta) {
  const cmd = buildHashCmd(table, meta);
  const out = execSync(cmd, { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  const hex = out.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(`checksum 解析失败（${table}）：${out.slice(0, 200)}`);
  }
  return { hex, cmd };
}

// ─── 从库取真实 row_count / min_ts / max_ts ───
function tableStats(db, table, meta) {
  const rowCount = db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
  const ts = db.prepare(`SELECT MIN(${meta.timeCol}) mn, MAX(${meta.timeCol}) mx FROM ${table}`).get();
  return { row_count: rowCount, min_ts: ts.mn, max_ts: ts.mx };
}

function dsIdFor(table) {
  return `DS-main:${table}`;
}

function main() {
  const verify = process.argv.includes('--verify');

  if (verify) {
    // ─── 验证模式：重算 checksum 与已写 dataset_version 比对，不动快照/元数据 ───
    const db = new Database(RESEARCH_DB, { readonly: true });
    let ok = true;
    for (const [table, meta] of Object.entries(TABLES)) {
      const { hex, cmd } = computeChecksum(table, meta);
      const row = db.prepare(`SELECT checksum, row_count FROM dataset_version WHERE ds_id = ? AND kind = ?`)
        .get(dsIdFor(table), KIND);
      if (!row) {
        console.log(`❌ ${table}: 无 dataset_version 记录（${dsIdFor(table)}），未冻结`);
        ok = false;
        continue;
      }
      const match = row.checksum === hex;
      console.log(`${match ? '✅' : '❌'} ${table}: checksum ${match ? '一致' : '不一致'}`);
      console.log(`     stored  = ${row.checksum}`);
      console.log(`     recomputed = ${hex}`);
      if (!match) ok = false;
    }
    db.close();
    console.log(`\nVERIFY ${ok ? 'PASS' : 'FAIL'}`);
    process.exit(ok ? 0 : 1);
  }

  // ─── 完整冻结流程 ───
  console.log(`=== a7b-freeze-main 冻结开始 ${new Date().toISOString()} ===`);
  console.log(`db = ${RESEARCH_DB}`);

  // 0) DQ 门闩前置：读 data/dq_gate_result.json，ok!=true 则拒绝冻结并 exit 1
  checkGateLatch();

  // 1) 先算三表 checksum（只读顺序扫描，约 2 分钟）
  const checksums = {};
  for (const [table, meta] of Object.entries(TABLES)) {
    const t0 = Date.now();
    console.log(`\n[1/3] 计算 ${table} checksum ...`);
    checksums[table] = computeChecksum(table, meta);
    console.log(`      ${checksums[table].hex}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  // 2) 开写库连接：写 dataset_version + 建快照
  const db = new Database(RESEARCH_DB);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  const NOW = Math.floor(Date.now() / 1000);

  const insertDs = db.prepare(`
    INSERT OR REPLACE INTO dataset_version
      (ds_id, kind, db_path, table_name, pool_filter, min_ts, max_ts, row_count, checksum, frozen_by, created_at, notes)
    VALUES
      (@ds_id, @kind, @db_path, @table_name, @pool_filter, @min_ts, @max_ts, @row_count, @checksum, @frozen_by, @created_at, @notes)
  `);

  for (const [table, meta] of Object.entries(TABLES)) {
    const stats = tableStats(db, table, meta);
    const c = checksums[table];
    const notes =
      `hash_cmd: ${c.cmd} | fields(${meta.contentCols.length}): ${meta.contentCols.join(', ')} ` +
      `| 排除 ingested_at,dq_flag 落库元数据列 | time_col=${meta.timeCol} | order_by=${meta.orderBy} | snapshot=${meta.snapshot}`;
    insertDs.run({
      ds_id: dsIdFor(table),
      kind: KIND,
      db_path: RESEARCH_DB,
      table_name: table,
      pool_filter: null,
      min_ts: stats.min_ts,
      max_ts: stats.max_ts,
      row_count: stats.row_count,
      checksum: c.hex,
      frozen_by: FROZEN_BY,
      created_at: NOW,
      notes,
    });
    console.log(`\n[2/3] dataset_version 已写 ${dsIdFor(table)} | rows=${stats.row_count} | min=${stats.min_ts} | max=${stats.max_ts}`);
  }

  // 3) 建冻结快照表（先 DROP 再 CTAS，保证重跑幂等）
  for (const [table, meta] of Object.entries(TABLES)) {
    const t0 = Date.now();
    console.log(`\n[3/3] 建冻结快照 ${meta.snapshot} <- ${table} ...`);
    db.exec(`DROP TABLE IF EXISTS ${meta.snapshot};`);
    db.exec(`CREATE TABLE ${meta.snapshot} AS SELECT * FROM ${table};`);
    const snapCount = db.prepare(`SELECT COUNT(*) c FROM ${meta.snapshot}`).get().c;
    const srcCount = db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
    console.log(`      ${meta.snapshot} rows=${snapCount} (源表=${srcCount}) ${snapCount === srcCount ? '✅ 一致' : '⚠ 不一致'} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  // ─── 汇总输出 ───
  console.log(`\n=== dataset_version 汇总 ===`);
  for (const r of db.prepare(`SELECT ds_id, table_name, row_count, min_ts, max_ts, checksum FROM dataset_version WHERE ds_id LIKE 'DS-main:%' ORDER BY ds_id`).all()) {
    console.log(`${r.ds_id} | ${r.table_name} | rows=${r.row_count} | min=${r.min_ts} | max=${r.max_ts} | ${r.checksum}`);
  }
  console.log(`\n=== 冻结快照表 ===`);
  for (const r of db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_frozen_v1' ORDER BY name`).all()) {
    console.log(r.name);
  }
  db.close();
  console.log(`\nDONE ${new Date().toISOString()}`);
}

main();
