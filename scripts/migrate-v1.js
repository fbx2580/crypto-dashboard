// ─── migrate-v1.js — A1 建表打地基 ───
// 任务：按 P2.4-scope.md §2 建出 raw.db + research.db 的初始 schema，并写 schema_version v1 记录。
// 铁律：纯建表，不跑回拉、不改采集脚本、不写数据、不碰 dashboard.db / defi.db。
//
// 库布局（v1.1 分库方案 A / D1-A）：
//   raw.db      （data/raw.db，新建）     → 5 张 append-only raw_* 表（R1~R5）
//   research.db （data/research.db，新建） → 5 张 Std 定稿表（S1~S5）+ 3 张元数据表（X1~X3）
//   dashboard.db / defi.db                 → 遗留库，本脚本绝不打开/修改
//
// 幂等：全部 CREATE TABLE IF NOT EXISTS + 建索引 IF NOT EXISTS；schema_version v1 行带防重守卫。
// 运行：node scripts/migrate-v1.js

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RAW_DB = path.join(DATA_DIR, 'raw.db');
const RESEARCH_DB = path.join(DATA_DIR, 'research.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ─────────────────────────────────────────────────────────────
// Raw 层 DDL（data/raw.db · 5 张 append-only）
// 来源锚点统一四列：source / source_ts / raw_payload_hash / ingested_at
// liquidity / sqrt_price 存 TEXT（X96 字符串，不 parseFloat 避免精度丢失）
// ─────────────────────────────────────────────────────────────
const rawDdl = [
  {
    table: 'R1 raw_pool_hour_data',
    sql: `CREATE TABLE IF NOT EXISTS raw_pool_hour_data (
      pool_id TEXT NOT NULL,
      period_start_unix INTEGER NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume_usd REAL,
      tvl_usd REAL,
      fees_usd REAL,
      liquidity TEXT,
      sqrt_price TEXT,
      source TEXT NOT NULL,
      source_ts INTEGER,
      raw_payload_hash TEXT,
      ingested_at INTEGER
    )`,
  },
  {
    table: 'R2 raw_pool_day_data',
    sql: `CREATE TABLE IF NOT EXISTS raw_pool_day_data (
      pool_id TEXT NOT NULL,
      date INTEGER NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume_usd REAL,
      tvl_usd REAL,
      fees_usd REAL,
      liquidity TEXT,
      sqrt_price TEXT,
      source TEXT NOT NULL,
      source_ts INTEGER,
      raw_payload_hash TEXT,
      ingested_at INTEGER
    )`,
  },
  {
    table: 'R3 raw_ohlcv',
    sql: `CREATE TABLE IF NOT EXISTS raw_ohlcv (
      pool_id TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume_usd REAL,
      source TEXT NOT NULL,
      source_ts INTEGER,
      raw_payload_hash TEXT,
      ingested_at INTEGER
    )`,
  },
  {
    table: 'R4 raw_pool_snapshot',
    sql: `CREATE TABLE IF NOT EXISTS raw_pool_snapshot (
      pool_id TEXT NOT NULL,
      pool_address TEXT,
      dex TEXT,
      network TEXT,
      base TEXT,
      quote TEXT,
      fee_tier TEXT,
      price_usd REAL,
      tvl_usd REAL,
      volume_24h_usd REAL,
      tx_24h INTEGER,
      unique_addresses INTEGER,
      source TEXT NOT NULL,
      snapshot_ts INTEGER,
      source_ts INTEGER,
      raw_payload_hash TEXT,
      ingested_at INTEGER
    )`,
  },
  {
    table: 'R5 raw_token_price',
    sql: `CREATE TABLE IF NOT EXISTS raw_token_price (
      token_address TEXT NOT NULL,
      price_usd REAL,
      time INTEGER NOT NULL,
      source TEXT NOT NULL,
      source_ts INTEGER,
      raw_payload_hash TEXT,
      ingested_at INTEGER
    )`,
  },
];

const rawIndexDdl = [
  `CREATE INDEX IF NOT EXISTS idx_raw_pool_hour_pool_time ON raw_pool_hour_data(pool_id, period_start_unix);`,
  `CREATE INDEX IF NOT EXISTS idx_raw_pool_day_pool_date ON raw_pool_day_data(pool_id, date);`,
  `CREATE INDEX IF NOT EXISTS idx_raw_ohlcv_pool_tf_time ON raw_ohlcv(pool_id, timeframe, time);`,
  `CREATE INDEX IF NOT EXISTS idx_raw_pool_snapshot_pool_ts ON raw_pool_snapshot(pool_id, snapshot_ts);`,
  `CREATE INDEX IF NOT EXISTS idx_raw_token_price_addr_time ON raw_token_price(token_address, time);`,
];

// ─────────────────────────────────────────────────────────────
// Std 层 DDL（data/research.db · 5 张定稿表 S1~S5）
// ─────────────────────────────────────────────────────────────
const stdDdl = [
  {
    table: 'S1 id_mapping',
    sql: `CREATE TABLE IF NOT EXISTS id_mapping (
      canonical_0x TEXT PRIMARY KEY,
      gecko_id TEXT,
      native_id TEXT,
      dex TEXT,
      network TEXT,
      created_at INTEGER
    )`,
  },
  {
    table: 'S2 price_minute',
    sql: `CREATE TABLE IF NOT EXISTS price_minute (
      pool_id TEXT NOT NULL,
      time INTEGER NOT NULL,
      close REAL,
      high REAL,
      low REAL,
      UNIQUE (pool_id, time)
    )`,
  },
  {
    table: 'S3 token_price',
    sql: `CREATE TABLE IF NOT EXISTS token_price (
      token_address TEXT NOT NULL,
      time INTEGER NOT NULL,
      price_usd REAL,
      UNIQUE (token_address, time)
    )`,
  },
  {
    table: 'S4 pool_universe',
    sql: `CREATE TABLE IF NOT EXISTS pool_universe (
      pool_id TEXT PRIMARY KEY,
      pool_address TEXT,
      dex TEXT,
      network TEXT,
      base TEXT,
      quote TEXT,
      fee_tier TEXT,
      first_snapshot_ts INTEGER,
      last_snapshot_ts INTEGER,
      status TEXT
    )`,
  },
  {
    table: 'S5 dataset_version',
    sql: `CREATE TABLE IF NOT EXISTS dataset_version (
      ds_id TEXT PRIMARY KEY,
      kind TEXT,
      db_path TEXT,
      table_name TEXT,
      pool_filter TEXT,
      min_ts INTEGER,
      max_ts INTEGER,
      row_count INTEGER,
      checksum TEXT,
      frozen_by TEXT,
      created_at INTEGER,
      notes TEXT
    )`,
  },
];

// ─────────────────────────────────────────────────────────────
// 元数据层 DDL（data/research.db · 3 张 X1~X3）
// ─────────────────────────────────────────────────────────────
const metaDdl = [
  {
    table: 'X1 lineage',
    sql: `CREATE TABLE IF NOT EXISTS lineage (
      lineage_id INTEGER PRIMARY KEY AUTOINCREMENT,
      ds_id TEXT,
      source_layer TEXT,
      source_table TEXT,
      source_field TEXT,
      transform TEXT,
      transform_ver TEXT,
      target_layer TEXT,
      target_table TEXT,
      target_field TEXT,
      created_at INTEGER
    )`,
  },
  {
    table: 'X2 schema_version',
    sql: `CREATE TABLE IF NOT EXISTS schema_version (
      schema_version_id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT,
      schema_ver TEXT,
      prev_ver TEXT,
      change_type TEXT,
      change_detail TEXT,
      ddl_snapshot TEXT,
      applied_at INTEGER,
      applied_by TEXT
    )`,
  },
  {
    table: 'X3 dq_check_result',
    sql: `CREATE TABLE IF NOT EXISTS dq_check_result (
      dq_id INTEGER PRIMARY KEY AUTOINCREMENT,
      dq_run_id TEXT,
      ds_id TEXT,
      check_type TEXT,
      table_name TEXT,
      field_name TEXT,
      pool_id TEXT,
      metric_name TEXT,
      metric_value REAL,
      threshold REAL,
      status TEXT,
      checked_at INTEGER,
      notes TEXT
    )`,
  },
];

const researchIndexDdl = [
  `CREATE INDEX IF NOT EXISTS idx_lineage_ds ON lineage(ds_id);`,
  `CREATE INDEX IF NOT EXISTS idx_schema_version_table ON schema_version(table_name, schema_ver);`,
  `CREATE INDEX IF NOT EXISTS idx_dq_check_ds_type ON dq_check_result(ds_id, check_type);`,
  `CREATE INDEX IF NOT EXISTS idx_pool_universe_status ON pool_universe(status);`,
];

// ─────────────────────────────────────────────────────────────
// 执行
// ─────────────────────────────────────────────────────────────
function openDb(file, label) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  console.log(`[open] ${label} = ${file}`);
  return db;
}

function execAll(db, ddlItems, label) {
  for (const item of ddlItems) {
    db.exec(item.sql);
    console.log(`[ddl]  ${label} :: ${item.table}  ✓`);
  }
}

function finalize(db) {
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
}

// ── 1. raw.db ──
const raw = openDb(RAW_DB, 'raw.db');
execAll(raw, rawDdl, 'raw');
for (const idx of rawIndexDdl) raw.exec(idx);
finalize(raw);

// ── 2. research.db ──
const research = openDb(RESEARCH_DB, 'research.db');
execAll(research, stdDdl, 'std');
execAll(research, metaDdl, 'meta');
for (const idx of researchIndexDdl) research.exec(idx);

// ── 3. schema_version v1 行 ──
// ddl_snapshot 记录全部 DDL（raw 表 + research 表 + 索引）
const ddlSnapshot = {
  schema_ver: '1',
  scope: 'P2.4-scope.md §2 (A1 建表打地基)',
  raw_db: RAW_DB,
  research_db: RESEARCH_DB,
  tables: {
    raw: rawDdl.map((t) => ({ table: t.table, ddl: t.sql })),
    research_std: stdDdl.map((t) => ({ table: t.table, ddl: t.sql })),
    research_meta: metaDdl.map((t) => ({ table: t.table, ddl: t.sql })),
  },
  indexes: { raw: rawIndexDdl, research: researchIndexDdl },
};

const appliedAt = Math.floor(Date.now() / 1000);
const existing = research
  .prepare(`SELECT COUNT(*) AS c FROM schema_version WHERE schema_ver = '1' AND change_type = 'create'`)
  .get();

if (existing.c === 0) {
  research
    .prepare(
      `INSERT INTO schema_version
        (table_name, schema_ver, prev_ver, change_type, change_detail, ddl_snapshot, applied_at, applied_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'ALL_TABLES',
      '1',
      null,
      'create',
      'A1 初始建表：raw.db 5 表(R1~R5) + research.db 5 表(S1~S5) + 3 元数据表(X1~X3)，共 13 张表',
      JSON.stringify(ddlSnapshot, null, 2),
      appliedAt,
      'migrate-v1'
    );
  console.log(`[ddl]  schema_version :: v1 (change_type=create)  ✓`);
} else {
  console.log(`[ddl]  schema_version :: v1 已存在，跳过重复写入`);
}

finalize(research);

// ── 4. 汇总输出 ──
console.log('\n===== migrate-v1 完成 =====');
console.log('raw.db     → 5 张 raw_* 表');
console.log('research.db→ 5 张 Std 表 + 3 张元数据表 = 8 张');
console.log('schema_version v1 行已写入 research.db');
console.log('未触碰 data/dashboard.db / data/defi.db（遗留库保持只读）');
