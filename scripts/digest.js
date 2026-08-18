#!/usr/bin/env node
// =====================================================================
// digest.js — P2-A5 清洗定稿：raw.db (1h/1d 原始数据) → research.db.pool_axis (Std 定稿)
//
// 职责（一步，含建表 + 清洗 + lineage）：
//   1. 补建 research.db.pool_axis 定稿表（D1-A 分库：与 dashboard.db 遗留 pool_axis
//      同名不同库，二者独立，dashboard.db 绝不打开/修改）+ schema_version v3。
//   2. 读 raw.db 两张源表 raw_pool_hour_data / raw_pool_day_data，清洗后写
//      research.db.pool_axis，同事务写 lineage（Raw→Std 跳）。
//   3. 幂等：CREATE TABLE IF NOT EXISTS + UNIQUE(pool_id,timeframe,time) + INSERT OR REPLACE，
//      重跑不重复累加。
//
// 清洗规则（见 P2-A5 任务）：
//   a. 时间归一：1h 取 period_start_unix，1d 取 date（两列均已秒级），timeframe 标 '1h'/'1d'。
//      ingested_at 是毫秒级来源锚点，不进定稿表。
//   b. sqrt_price 转价格：sqrtPriceX96 是 Q64.96 定点数，price = 10^(d1-d0) / (sqrtPriceX96 / 2^96)^2
//      （= token0/token1 人类可读池价，与 The Graph close 字段同向、量级一致）。
//      用 BigInt 精确除（禁 parseFloat，会爆精度）。sqrt_price 列保留 Q64.96 原值字符串。
//   c. liquidity：L 大整数存 TEXT 保精度，禁 parseFloat/Number。
//   d. 去重：同 (pool_id, timeframe, time) 保留最新 ingested_at 的一行，UNIQUE 兜底。
//   e. 缺口：不补零不填充，保持稀疏，逐池打印缺口数。
//   f. lineage：Raw→Std 跳，transform 枚举如实记，transform_ver='v1'，ds_id='DS-v1'。
//
// 铁律：只做 A5 清洗+建表+lineage；不 spawn 子代理；不做 A6；不写 dashboard.db/defi.db；
//       不碰（不修改）遗留 token_meta 表（只读其 token0/token1 decimals 用于 price 换算）。
// =====================================================================

const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RAW_DB = path.join(DATA_DIR, 'raw.db');        // 只读源
const RESEARCH_DB = path.join(DATA_DIR, 'research.db'); // 落库目标（Std 定稿）

// Q64.96 常量（2^96）
const Q96 = 79228162514264337593543950336n;
const Q192 = Q96 * Q96;
const SCALE = 10n ** 18n; // price 转 float 前放大 1e18，保留足够小数位

const DS_ID = 'DS-v1';
const TRANSFORM_VER = 'v1';

// ─── 价格换算：sqrtPriceX96（BigInt 字符串）→ token0/token1 人类可读价（REAL） ───
// 公式：price = 10^(d1-d0) / (sqrtPriceX96 / 2^96)^2
//       = 10^(d1-d0) * 2^192 / sqrtPriceX96^2
// 说明：sqrtPriceX96 = sqrt(token1_raw/token0_raw) * 2^96（Uniswap V3 Q64.96）。
//       (sp/2^96)^2 = token1_raw/token0_raw（wei 级比值，含精度差）；
//       乘 10^(d1-d0) 后取倒数 = token0/token1 的人类价格，与 The Graph close 同向。
//       全程 BigInt 精确除，仅在最后一步转 Number 存 REAL 列（相对误差 ~1e-16，可忽略）。
function x96ToPrice(spStr, d0, d1) {
  if (spStr == null || spStr === '') return null;
  let sp;
  try {
    sp = BigInt(String(spStr).trim());
  } catch (e) {
    return null;
  }
  if (sp <= 0n) return null; // sqrt_price='0' 或无价格（无交易期）→ 无价
  if (d0 == null || d1 == null) return null; // 缺 decimals 无法换算，置空（如实记录）

  const dExp = d1 - d0;
  let num = Q192 * SCALE;
  let den = sp * sp;
  if (dExp >= 0) {
    for (let i = 0; i < dExp; i++) num *= 10n;
  } else {
    for (let i = 0; i < -dExp; i++) den *= 10n;
  }
  const scaled = num / den; // price * 1e18（整数部分）
  return Number(scaled) / Number(SCALE);
}

// 防御性桶对齐：floor(ts / interval) * interval
function alignBucket(ts, interval) {
  return Math.floor(ts / interval) * interval;
}

function openResearch() {
  const db = new Database(RESEARCH_DB);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  return db;
}

function openRawReadonly() {
  const db = new Database(RAW_DB, { readonly: true, fileMustExist: true });
  return db;
}

// ─── 第 1 步：补建定稿表 + schema_version v3（幂等） ───
function ensureSchema(research) {
  const ddl = `CREATE TABLE IF NOT EXISTS pool_axis (
      pool_id TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL, high REAL, low REAL, close REAL,
      volume_usd REAL, tvl_usd REAL, fees_usd REAL,
      liquidity TEXT,
      sqrt_price TEXT,
      price REAL,
      UNIQUE(pool_id, timeframe, time)
    )`;
  const idx = `CREATE INDEX IF NOT EXISTS idx_pool_axis_pool_tf_time ON pool_axis(pool_id, timeframe, time)`;
  research.exec(ddl);
  research.exec(idx);

  // schema_version v3（防重守卫：同 schema_ver='3' + change_type='create' 只写一次）
  const existing = research
    .prepare(`SELECT COUNT(*) AS c FROM schema_version WHERE schema_ver = '3' AND change_type = 'create'`)
    .get();
  let wroteSchema = false;
  if (existing.c === 0) {
    const ddlSnapshot = JSON.stringify(
      {
        schema_ver: '3',
        scope: 'P2-A5 清洗定稿：补建 research.db.pool_axis Std 定稿表（1h/1d 对齐轴）',
        db: RESEARCH_DB,
        note:
          'D1-A 分库：research.db.pool_axis 与 dashboard.db 遗留 pool_axis 同名不同库、彼此独立。' +
          '时变字段 open/high/low/close/volume_usd/tvl_usd/fees_usd + liquidity(TEXT) + sqrt_price(TEXT) + price(REAL, 由 sqrtPriceX96 换算)。',
        ddl,
        index: idx,
      },
      null,
      2
    );
    research
      .prepare(
        `INSERT INTO schema_version
          (table_name, schema_ver, prev_ver, change_type, change_detail, ddl_snapshot, applied_at, applied_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'pool_axis',
        '3',
        '2',
        'create',
        'P2-A5 补建 research.db.pool_axis 定稿表（1h/1d 对齐轴，UNIQUE(pool_id,timeframe,time)），补 A1 架构缺口',
        ddlSnapshot,
        Math.floor(Date.now() / 1000),
        'digest'
      );
    wroteSchema = true;
  }
  return { wroteSchema, ddl };
}

// ─── 读 token_meta 的 token0/token1 decimals（只读，不改表） ───
function loadDecimals(research) {
  const map = {};
  const rows = research
    .prepare(`SELECT pool_id, position, decimals FROM token_meta`)
    .all();
  for (const r of rows) {
    if (!map[r.pool_id]) map[r.pool_id] = { token0: null, token1: null };
    if (r.position === 'token0') map[r.pool_id].token0 = r.decimals;
    else if (r.position === 'token1') map[r.pool_id].token1 = r.decimals;
  }
  return map;
}

// ─── 读源表 + 去重（同 pool+time 保留最新 ingested_at） ───
function loadSource(raw, table, timeCol) {
  const rows = raw.prepare(`SELECT * FROM ${table}`).all();
  const map = new Map();
  for (const r of rows) {
    const key = `${r.pool_id}|${r[timeCol]}`;
    const prev = map.get(key);
    if (!prev || (r.ingested_at || 0) > (prev.ingested_at || 0)) {
      map.set(key, r);
    }
  }
  return Array.from(map.values());
}

// ─── lineage 记录生成 ───
function lineageRows(sourceTable, timeField, created_at) {
  const passFields = ['open', 'high', 'low', 'close', 'volume_usd', 'tvl_usd', 'fees_usd'];
  const rows = [];
  // 时间对齐
  rows.push({
    ds_id: DS_ID, source_layer: 'raw', source_table: sourceTable, source_field: timeField,
    transform: 'time_align', transform_ver: TRANSFORM_VER,
    target_layer: 'std', target_table: 'pool_axis', target_field: 'time', created_at,
  });
  // 数值透传
  for (const f of passFields) {
    rows.push({
      ds_id: DS_ID, source_layer: 'raw', source_table: sourceTable, source_field: f,
      transform: 'passthrough', transform_ver: TRANSFORM_VER,
      target_layer: 'std', target_table: 'pool_axis', target_field: f, created_at,
    });
  }
  // 大整数定点数保精度（TEXT 原样）
  rows.push({
    ds_id: DS_ID, source_layer: 'raw', source_table: sourceTable, source_field: 'liquidity',
    transform: 'preserve_text', transform_ver: TRANSFORM_VER,
    target_layer: 'std', target_table: 'pool_axis', target_field: 'liquidity', created_at,
  });
  rows.push({
    ds_id: DS_ID, source_layer: 'raw', source_table: sourceTable, source_field: 'sqrt_price',
    transform: 'preserve_text', transform_ver: TRANSFORM_VER,
    target_layer: 'std', target_table: 'pool_axis', target_field: 'sqrt_price', created_at,
  });
  // sqrt_price → price（Q64.96 转十进制）
  rows.push({
    ds_id: DS_ID, source_layer: 'raw', source_table: sourceTable, source_field: 'sqrt_price',
    transform: 'x96_to_price', transform_ver: TRANSFORM_VER,
    target_layer: 'std', target_table: 'pool_axis', target_field: 'price', created_at,
  });
  // 去重（表级操作）
  rows.push({
    ds_id: DS_ID, source_layer: 'raw', source_table: sourceTable, source_field: null,
    transform: 'dedup', transform_ver: TRANSFORM_VER,
    target_layer: 'std', target_table: 'pool_axis', target_field: null, created_at,
  });
  return rows;
}

// ─── 缺口统计：expected = (max-min)/interval + 1，gaps = expected - actual ───
function gapStats(times, interval) {
  if (times.length === 0) return { min: null, max: null, expected: 0, actual: 0, gaps: 0, gapPct: 0 };
  const min = Math.min(...times);
  const max = Math.max(...times);
  const expected = Math.floor((max - min) / interval) + 1;
  const actual = times.length;
  const gaps = Math.max(0, expected - actual);
  const gapPct = expected > 0 ? (gaps / expected) * 100 : 0;
  return { min, max, expected, actual, gaps, gapPct };
}

// ─── 主流程 ───
function run() {
  const t0 = Date.now();
  const raw = openRawReadonly();
  const research = openResearch();

  // 第 1 步：建表 + schema_version
  const { wroteSchema } = ensureSchema(research);

  // decimals（只读 token_meta）
  const decimals = loadDecimals(research);

  // 预编译写入语句
  const insertAxis = research.prepare(`
    INSERT OR REPLACE INTO pool_axis
      (pool_id, timeframe, time, open, high, low, close, volume_usd, tvl_usd, fees_usd,
       liquidity, sqrt_price, price)
    VALUES
      (@pool_id, @timeframe, @time, @open, @high, @low, @close, @volume_usd, @tvl_usd, @fees_usd,
       @liquidity, @sqrt_price, @price)
  `);
  const insertLineage = research.prepare(`
    INSERT INTO lineage
      (ds_id, source_layer, source_table, source_field, transform, transform_ver,
       target_layer, target_table, target_field, created_at)
    VALUES
      (@ds_id, @source_layer, @source_table, @source_field, @transform, @transform_ver,
       @target_layer, @target_table, @target_field, @created_at)
  `);

  const created_at = Math.floor(Date.now() / 1000);

  // 第 2 步：读源 + 清洗
  const hourRows = loadSource(raw, 'raw_pool_hour_data', 'period_start_unix');
  const dayRows = loadSource(raw, 'raw_pool_day_data', 'date');

  // 预处理成定稿记录
  const axisRecords = [];
  for (const r of hourRows) {
    const meta = decimals[r.pool_id];
    axisRecords.push({
      pool_id: r.pool_id,
      timeframe: '1h',
      time: alignBucket(r.period_start_unix, 3600),
      open: r.open, high: r.high, low: r.low, close: r.close,
      volume_usd: r.volume_usd, tvl_usd: r.tvl_usd, fees_usd: r.fees_usd,
      liquidity: r.liquidity == null ? null : String(r.liquidity),
      sqrt_price: r.sqrt_price == null ? null : String(r.sqrt_price),
      price: x96ToPrice(r.sqrt_price, meta && meta.token0, meta && meta.token1),
    });
  }
  for (const r of dayRows) {
    const meta = decimals[r.pool_id];
    axisRecords.push({
      pool_id: r.pool_id,
      timeframe: '1d',
      time: alignBucket(r.date, 86400),
      open: r.open, high: r.high, low: r.low, close: r.close,
      volume_usd: r.volume_usd, tvl_usd: r.tvl_usd, fees_usd: r.fees_usd,
      liquidity: r.liquidity == null ? null : String(r.liquidity),
      sqrt_price: r.sqrt_price == null ? null : String(r.sqrt_price),
      price: x96ToPrice(r.sqrt_price, meta && meta.token0, meta && meta.token1),
    });
  }

  // lineage 记录
  const lin = [
    ...lineageRows('raw_pool_hour_data', 'period_start_unix', created_at),
    ...lineageRows('raw_pool_day_data', 'date', created_at),
  ];

  // 单事务写 pool_axis + lineage（同事务，保证血缘与数据原子一致）
  const writeAll = research.transaction(() => {
    for (const rec of axisRecords) insertAxis.run(rec);
    for (const l of lin) insertLineage.run(l);
  });
  writeAll();

  // 汇总统计（按池 × timeframe）
  const poolIds = Array.from(new Set(axisRecords.map((r) => r.pool_id))).sort();
  const statRows = research
    .prepare(`SELECT pool_id, timeframe, time FROM pool_axis`)
    .all();

  console.log('\n' + '='.repeat(64));
  console.log('🧼 digest 清洗定稿：raw.db → research.db.pool_axis');
  console.log('='.repeat(64));
  console.log(`  源: raw.db (raw_pool_hour_data + raw_pool_day_data)`);
  console.log(`  目标: research.db.pool_axis (Std 定稿, UNIQUE(pool_id,timeframe,time))`);
  console.log(`  schema_version v3 写入: ${wroteSchema ? '✓ 新增' : '已存在(跳过)'}`);
  console.log(`  lineage 写入条数: ${lin.length}`);
  console.log(`  去重前源行数: hour=${hourRows.length} day=${dayRows.length}`);
  console.log(`  定稿总行数: ${axisRecords.length}`);
  console.log('-'.repeat(64));

  // 每池每 timeframe 行数 + 缺口
  for (const pid of poolIds) {
    for (const tf of ['1h', '1d']) {
      const times = statRows.filter((r) => r.pool_id === pid && r.timeframe === tf).map((r) => r.time).sort((a, b) => a - b);
      const interval = tf === '1h' ? 3600 : 86400;
      const g = gapStats(times, interval);
      const short = pid.slice(0, 14);
      console.log(
        `  ${pid}  tf=${tf}  行数=${times.length}  缺口=${g.gaps}` +
        (g.expected > 0 ? ` (${g.gapPct.toFixed(1)}%)` : '') +
        `  范围=${g.min != null ? new Date(g.min * 1000).toISOString().slice(0, 10) : '-'}` +
        ` ~ ${g.max != null ? new Date(g.max * 1000).toISOString().slice(0, 10) : '-'}`
      );
    }
  }

  // price 非空率 + liquidity 保精度抽样
  const priceStat = research
    .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN price IS NOT NULL THEN 1 ELSE 0 END) AS nn FROM pool_axis`)
    .get();
  console.log('-'.repeat(64));
  console.log(
    `  price 非空率: ${priceStat.nn}/${priceStat.total}` +
    (priceStat.total > 0 ? ` (${((priceStat.nn / priceStat.total) * 100).toFixed(2)}%)` : '')
  );

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`  耗时: ${elapsed}s`);
  console.log('='.repeat(64) + '\n');

  research.pragma('wal_checkpoint(TRUNCATE)');
  research.close();
  raw.close();

  return { schemaVersionWrote: wroteSchema, lineageCount: lin.length, totalRows: axisRecords.length };
}

if (require.main === module) {
  try {
    run();
  } catch (e) {
    console.error('✗ digest 异常终止:', e && e.message ? e.message : e);
    console.error(e);
    process.exit(1);
  }
}

module.exports = { run, x96ToPrice, alignBucket };
