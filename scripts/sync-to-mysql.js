#!/usr/bin/env node
/**
 * sync-to-mysql.js
 * ------------------------------------------------------------------
 * 用途：把 SQLite 的 research.db 全量同步到 MySQL research_mirror（只读镜像库）。
 *
 * 设计要点：
 *   1. 只读打开 research.db（better-sqlite3 readonly），绝不写源库。
 *   2. 用本机 root + socket 连 MySQL（auth_socket，无密码），写 research_mirror。
 *      不碰 reader 账号、不改 MySQL 认证配置。
 *   3. 幂等 UPSERT：INSERT ... ON DUPLICATE KEY UPDATE，依赖各表 UNIQUE/PK 键，
 *      重复运行不会重复累加行。
 *   4. 类型映射：SQLite TEXT→MySQL TEXT、INTEGER→BIGINT、REAL→DOUBLE。
 *      关键字段 liquidity / sqrt_price 是超长数字字符串，强制 TEXT 原样保存，严禁转数值。
 *      （作为键的 TEXT 列改用 VARCHAR(255)，因为 MySQL 的 TEXT 不能直接做键）
 *   5. 建表 + 灌数后自动自验：各表行数 SQLite vs MySQL 对照 + pool_axis 字符串全量比对。
 * ------------------------------------------------------------------
 */
'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const mysql = require('mysql2/promise');

const ROOT = path.resolve(__dirname, '..');
const SQLITE_PATH = path.join(ROOT, 'data', 'research.db');
const SCHEMA_SQL_PATH = path.join(__dirname, 'sync-schema.sql');

const MYSQL_CONF = {
  socketPath: '/var/run/mysqld/mysqld.sock',
  user: 'root',
  database: 'research_mirror',
  charset: 'utf8mb4',
  timezone: 'Z',
  // 与 varchar 键 + utf8mb4 匹配，避免 collation 报错
};

const BATCH_SIZE = 1000;

// ------------------------------------------------------------------
// 表定义：table / columns(顺序) / conflictKey(幂等冲突键) / ddl
// columns 顺序与 SQLite SELECT * 的列顺序一致，保证灌数一一对应。
// ------------------------------------------------------------------
const TABLES = [
  {
    table: 'id_mapping',
    columns: ['canonical_0x', 'gecko_id', 'native_id', 'dex', 'network', 'created_at'],
    conflictKey: ['canonical_0x'],
    ddl: `CREATE TABLE IF NOT EXISTS \`id_mapping\` (
  \`canonical_0x\` VARCHAR(255) NOT NULL,
  \`gecko_id\` TEXT,
  \`native_id\` TEXT,
  \`dex\` TEXT,
  \`network\` TEXT,
  \`created_at\` BIGINT,
  PRIMARY KEY (\`canonical_0x\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'price_minute',
    columns: ['pool_id', 'time', 'close', 'high', 'low'],
    conflictKey: ['pool_id', 'time'],
    ddl: `CREATE TABLE IF NOT EXISTS \`price_minute\` (
  \`pool_id\` VARCHAR(255) NOT NULL,
  \`time\` BIGINT NOT NULL,
  \`close\` DOUBLE,
  \`high\` DOUBLE,
  \`low\` DOUBLE,
  UNIQUE KEY \`uq_pool_time\` (\`pool_id\`, \`time\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'token_price',
    columns: ['token_address', 'time', 'price_usd'],
    conflictKey: ['token_address', 'time'],
    ddl: `CREATE TABLE IF NOT EXISTS \`token_price\` (
  \`token_address\` VARCHAR(255) NOT NULL,
  \`time\` BIGINT NOT NULL,
  \`price_usd\` DOUBLE,
  UNIQUE KEY \`uq_token_time\` (\`token_address\`, \`time\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'pool_universe',
    columns: ['chain', 'canonical_address', 'protocol', 'fee_tier', 'token0', 'token1',
      'token0_symbol', 'token1_symbol', 'token0_decimals', 'token1_decimals', 'volume_usd',
      'fees_usd', 'tvl_usd', 'volume_token0', 'volume_token1', 'tvl_token0', 'tvl_token1',
      'fees_token0', 'fees_token1', 'tx_count', 'liquidity', 'sqrt_price', 'stage', 'status',
      'drop_reason', 'created_at_timestamp', 'ingested_at'],
    conflictKey: ['chain', 'canonical_address'],
    ddl: `CREATE TABLE IF NOT EXISTS \`pool_universe\` (
  \`chain\` VARCHAR(255) NOT NULL,
  \`canonical_address\` VARCHAR(255) NOT NULL,
  \`protocol\` TEXT,
  \`fee_tier\` TEXT,
  \`token0\` TEXT,
  \`token1\` TEXT,
  \`token0_symbol\` TEXT,
  \`token1_symbol\` TEXT,
  \`token0_decimals\` BIGINT,
  \`token1_decimals\` BIGINT,
  \`volume_usd\` DOUBLE,
  \`fees_usd\` DOUBLE,
  \`tvl_usd\` DOUBLE,
  \`volume_token0\` TEXT,
  \`volume_token1\` TEXT,
  \`tvl_token0\` TEXT,
  \`tvl_token1\` TEXT,
  \`fees_token0\` TEXT,
  \`fees_token1\` TEXT,
  \`tx_count\` BIGINT,
  \`liquidity\` TEXT,
  \`sqrt_price\` TEXT,
  \`stage\` BIGINT,
  \`status\` TEXT,
  \`drop_reason\` TEXT,
  \`created_at_timestamp\` BIGINT,
  \`ingested_at\` BIGINT,
  PRIMARY KEY (\`chain\`, \`canonical_address\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'dataset_version',
    columns: ['ds_id', 'kind', 'db_path', 'table_name', 'pool_filter', 'min_ts', 'max_ts',
      'row_count', 'checksum', 'frozen_by', 'created_at', 'notes'],
    conflictKey: ['ds_id'],
    ddl: `CREATE TABLE IF NOT EXISTS \`dataset_version\` (
  \`ds_id\` VARCHAR(255) NOT NULL,
  \`kind\` TEXT,
  \`db_path\` TEXT,
  \`table_name\` TEXT,
  \`pool_filter\` TEXT,
  \`min_ts\` BIGINT,
  \`max_ts\` BIGINT,
  \`row_count\` BIGINT,
  \`checksum\` TEXT,
  \`frozen_by\` TEXT,
  \`created_at\` BIGINT,
  \`notes\` TEXT,
  PRIMARY KEY (\`ds_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'lineage',
    columns: ['lineage_id', 'ds_id', 'source_layer', 'source_table', 'source_field',
      'transform', 'transform_ver', 'target_layer', 'target_table', 'target_field', 'created_at'],
    conflictKey: ['lineage_id'],
    ddl: `CREATE TABLE IF NOT EXISTS \`lineage\` (
  \`lineage_id\` BIGINT NOT NULL AUTO_INCREMENT,
  \`ds_id\` TEXT,
  \`source_layer\` TEXT,
  \`source_table\` TEXT,
  \`source_field\` TEXT,
  \`transform\` TEXT,
  \`transform_ver\` TEXT,
  \`target_layer\` TEXT,
  \`target_table\` TEXT,
  \`target_field\` TEXT,
  \`created_at\` BIGINT,
  PRIMARY KEY (\`lineage_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'schema_version',
    columns: ['schema_version_id', 'table_name', 'schema_ver', 'prev_ver', 'change_type',
      'change_detail', 'ddl_snapshot', 'applied_at', 'applied_by'],
    conflictKey: ['schema_version_id'],
    ddl: `CREATE TABLE IF NOT EXISTS \`schema_version\` (
  \`schema_version_id\` BIGINT NOT NULL AUTO_INCREMENT,
  \`table_name\` TEXT,
  \`schema_ver\` TEXT,
  \`prev_ver\` TEXT,
  \`change_type\` TEXT,
  \`change_detail\` TEXT,
  \`ddl_snapshot\` TEXT,
  \`applied_at\` BIGINT,
  \`applied_by\` TEXT,
  PRIMARY KEY (\`schema_version_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'dq_check_result',
    columns: ['dq_id', 'dq_run_id', 'ds_id', 'check_type', 'table_name', 'field_name',
      'pool_id', 'metric_name', 'metric_value', 'threshold', 'status', 'checked_at', 'notes'],
    conflictKey: ['dq_id'],
    ddl: `CREATE TABLE IF NOT EXISTS \`dq_check_result\` (
  \`dq_id\` BIGINT NOT NULL AUTO_INCREMENT,
  \`dq_run_id\` TEXT,
  \`ds_id\` TEXT,
  \`check_type\` TEXT,
  \`table_name\` TEXT,
  \`field_name\` TEXT,
  \`pool_id\` TEXT,
  \`metric_name\` TEXT,
  \`metric_value\` DOUBLE,
  \`threshold\` DOUBLE,
  \`status\` TEXT,
  \`checked_at\` BIGINT,
  \`notes\` TEXT,
  PRIMARY KEY (\`dq_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'token_meta',
    columns: ['pool_id', 'position', 'token_address', 'symbol', 'name', 'decimals',
      'network', 'dex', 'source', 'ingested_at'],
    conflictKey: ['pool_id', 'position'],
    ddl: `CREATE TABLE IF NOT EXISTS \`token_meta\` (
  \`pool_id\` VARCHAR(255) NOT NULL,
  \`position\` VARCHAR(255) NOT NULL,
  \`token_address\` VARCHAR(255) NOT NULL,
  \`symbol\` TEXT,
  \`name\` TEXT,
  \`decimals\` BIGINT,
  \`network\` TEXT,
  \`dex\` TEXT,
  \`source\` TEXT,
  \`ingested_at\` BIGINT,
  PRIMARY KEY (\`pool_id\`, \`position\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
  {
    table: 'pool_axis',
    columns: ['pool_id', 'timeframe', 'time', 'open', 'high', 'low', 'close',
      'volume_usd', 'tvl_usd', 'fees_usd', 'liquidity', 'sqrt_price', 'price'],
    conflictKey: ['pool_id', 'timeframe', 'time'],
    ddl: `CREATE TABLE IF NOT EXISTS \`pool_axis\` (
  \`pool_id\` VARCHAR(255) NOT NULL,
  \`timeframe\` VARCHAR(255) NOT NULL,
  \`time\` BIGINT NOT NULL,
  \`open\` DOUBLE,
  \`high\` DOUBLE,
  \`low\` DOUBLE,
  \`close\` DOUBLE,
  \`volume_usd\` DOUBLE,
  \`tvl_usd\` DOUBLE,
  \`fees_usd\` DOUBLE,
  \`liquidity\` TEXT,
  \`sqrt_price\` TEXT,
  \`price\` DOUBLE,
  UNIQUE KEY \`uq_pool_tf_time\` (\`pool_id\`, \`timeframe\`, \`time\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
  },
];

// ------------------------------------------------------------------
// 工具
// ------------------------------------------------------------------
function log(...args) {
  console.log(...args);
}

function buildSchemaSql() {
  const header = `-- research_mirror 建表 SQL（由 sync-to-mysql.js 生成）
-- 库：research_mirror  字符集：utf8mb4
-- 类型映射：SQLite TEXT→TEXT（键列用 VARCHAR(255)）、INTEGER→BIGINT、REAL→DOUBLE
-- 关键：liquidity / sqrt_price 用 TEXT 原样保存，严禁转数值（防精度丢失）
-- 注意：本文件由脚本自动生成，请勿手改；改表请在 sync-to-mysql.js 的 TABLES 里改。\n\n`;
  return header + TABLES.map((t) => t.ddl).join('\n\n') + '\n';
}

// 单表 UPSERT（分批，批量 INSERT ... ON DUPLICATE KEY UPDATE）
async function syncTable(sqlite, conn, def) {
  const cols = def.columns;
  const colList = cols.map((c) => '`' + c + '`').join(', ');
  const conflictSet = new Set(def.conflictKey);
  const updateCols = cols.filter((c) => !conflictSet.has(c));
  const updateStr = updateCols.map((c) => '`' + c + '` = VALUES(`' + c + '`)').join(', ');

  const rows = sqlite.prepare(`SELECT ${colList} FROM \`${def.table}\``).all();
  log(`[sync] ${def.table}: ${rows.length} 行（SQLite）`);

  if (rows.length === 0) {
    log(`[sync] ${def.table}: 空表，仅建表，跳过灌数`);
    return;
  }

  const sql =
    `INSERT INTO \`${def.table}\` (${colList}) VALUES ? ON DUPLICATE KEY UPDATE ${updateStr}`;

  await conn.beginTransaction();
  try {
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      const values = batch.map((r) => cols.map((c) => r[c]));
      await conn.query(sql, [values]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw new Error(`[sync] ${def.table} 灌数失败: ${err.message}`);
  }
  log(`[sync] ${def.table}: 完成（${rows.length} 行 UPSERT）`);
}

// 自验：各表行数对照
async function verifyCounts(sqlite, conn) {
  log('\n========== 自验：行数对照（SQLite vs MySQL） ==========');
  let allOk = true;
  const table = [];
  for (const def of TABLES) {
    const sc = sqlite.prepare(`SELECT COUNT(*) c FROM \`${def.table}\``).get().c;
    const [mr] = await conn.query(
      `SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema='research_mirror' AND table_name=?`,
      [def.table]
    );
    let mc = 0;
    if (mr[0].c > 0) {
      const [r] = await conn.query(`SELECT COUNT(*) c FROM \`${def.table}\``);
      mc = r[0].c;
    }
    const ok = Number(sc) === Number(mc);
    if (!ok) allOk = false;
    table.push({ t: def.table, sqlite: sc, mysql: mc, ok });
    log(`  ${def.table.padEnd(18)} SQLite=${String(sc).padStart(7)}  MySQL=${String(mc).padStart(7)}  ${ok ? 'OK' : '!! MISMATCH'}`);
  }
  return { allOk, table };
}

// 自验：pool_axis 的 liquidity / sqrt_price 字符串全量比对
async function verifyStrings(sqlite, conn) {
  log('\n========== 自验：pool_axis 字符串保精度比对 ==========');
  const keyCols = ['pool_id', 'timeframe', 'time'];
  const strCols = ['liquidity', 'sqrt_price'];

  const sRows = sqlite
    .prepare(`SELECT ${keyCols.concat(strCols).join(', ')} FROM pool_axis ORDER BY pool_id, timeframe, time`)
    .all();
  const [mRows] = await conn.query(
    `SELECT ${keyCols.concat(strCols).map((c) => '`' + c + '`').join(', ')} FROM \`pool_axis\` ORDER BY pool_id, timeframe, time`
  );

  if (sRows.length !== mRows.length) {
    log(`  !! 行数不一致 SQLite=${sRows.length} MySQL=${mRows.length}`);
    return false;
  }

  let mismatch = 0;
  const samples = [];
  const keyOf = (r) => keyCols.map((k) => String(r[k])).join('|');
  for (let i = 0; i < sRows.length; i++) {
    const s = sRows[i];
    const m = mRows[i];
    // 确保同一行（排序后逐行对齐）
    const sk = keyOf(s);
    const mk = keyOf(m);
    if (sk !== mk) {
      mismatch++;
      if (samples.length < 5) samples.push({ kind: 'key-order', sk, mk });
      continue;
    }
    for (const c of strCols) {
      // SQLite NULL vs MySQL NULL 都视为一致；其余必须逐字符相等
      const sv = s[c] === null ? null : String(s[c]);
      const mv = m[c] === null ? null : String(m[c]);
      if (sv !== mv) {
        mismatch++;
        if (samples.length < 5) samples.push({ kind: 'value', key: sk, col: c, sv: sv, mv: mv });
      }
    }
  }

  if (mismatch === 0) {
    log(`  OK：${sRows.length} 行 × ${strCols.length} 字段 逐字符一致（含 NULL）`);
    // 打印几条抽样供肉眼核对
    log('  抽样（前3条）:');
    for (const r of sRows.slice(0, 3)) {
      log(`    ${r.pool_id} | ${r.timeframe} | ${r.time} | liquidity=${r.liquidity} | sqrt_price=${r.sqrt_price}`);
    }
    return true;
  } else {
    log(`  !! 不一致 ${mismatch} 处，样例：`, JSON.stringify(samples, null, 2));
    return false;
  }
}

// ------------------------------------------------------------------
// 主流程
// ------------------------------------------------------------------
async function main() {
  // 写 schema 文件（单源生成）
  const schemaSql = buildSchemaSql();
  fs.writeFileSync(SCHEMA_SQL_PATH, schemaSql);
  log(`已生成建表 SQL：${SCHEMA_SQL_PATH}`);

  // 只读打开 SQLite 源
  const sqlite = new Database(SQLITE_PATH, { readonly: true, fileMustExist: true });
  log(`已只读打开 SQLite：${SQLITE_PATH}`);

  // root + socket 连 MySQL
  const conn = await mysql.createConnection(MYSQL_CONF);
  const [dbInfo] = await conn.query('SELECT DATABASE() d, CURRENT_USER() u');
  log(`已连接 MySQL：${dbInfo[0].u}，库=${dbInfo[0].d}`);

  try {
    // 1) 建表
    log('\n===== 建表 =====');
    for (const def of TABLES) {
      await conn.query(def.ddl);
    }
    log(`已确保 ${TABLES.length} 张表存在（utf8mb4）`);

    // 2) 灌数（幂等 UPSERT）
    log('\n===== 灌数 =====');
    for (const def of TABLES) {
      await syncTable(sqlite, conn, def);
    }

    // 3) 自验
    const { allOk: countsOk } = await verifyCounts(sqlite, conn);
    const stringsOk = await verifyStrings(sqlite, conn);

    log('\n========== 结果 ==========');
    if (countsOk && stringsOk) {
      log('✅ 同步成功：行数一致 + 字符串保精度一致');
    } else {
      log('❌ 自验未通过，请检查上方对照');
      process.exitCode = 1;
    }
  } finally {
    await conn.end();
    sqlite.close();
  }
}

main().catch((err) => {
  console.error('[FATAL]', err.message);
  console.error(err.stack);
  process.exit(1);
});
