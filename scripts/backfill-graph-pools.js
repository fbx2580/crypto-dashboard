#!/usr/bin/env node
// =====================================================================
// The Graph (Uniswap V3 / Ethereum) 历史数据回补 → raw.db 追加表
//
// 职责（P2-A4-2a，方案 1，见 DEFI_QUANT_DATA_INGESTION_PLAN.md）：
//   - 从 defi.db.defi_pools 取 dex='uniswap_v3' AND network='ethereum' 的
//     distinct 池地址清单（仅作池清单来源，defi_pools 保留不动，只读）。
//   - 逐池拉 The Graph poolDayDatas（日级，全历史）+ poolHourDatas（小时级，近 N 天）
//   - append-only INSERT 到 raw.db 的 raw_pool_day_data（日级）与
//     raw_pool_hour_data（小时级），带 4 个来源锚点：
//       source='thegraph' / source_ts=该桶时间戳 / ingested_at=Date.now() /
//       raw_payload_hash=对拉取行 JSON 做 sha256 取前 16 位。
//
// append-only：只 INSERT，绝不 UPSERT / DELETE / UPDATE（原始数据不可变）。
// liquidity / sqrt_price 为 X96 定点数（BigInt 序列化字符串），存 TEXT 原样，
// 禁止 parseFloat / Number（会精度丢失）。
// 只改 crypto-dashboard 项目内文件，不写 defi.db、不写 dashboard.db。
// =====================================================================

const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const graph = require('../modules/thegraph');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DEFI_DB_PATH = path.join(DATA_DIR, 'defi.db');   // 只读池清单来源
const RAW_DB_PATH = path.join(DATA_DIR, 'raw.db');     // append-only 落库目标

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 来源锚点常量
const SOURCE = 'thegraph';

// raw.db 连接与预编译 INSERT 语句（懒加载：dry-run 不打开 raw.db，避免任何写副作用）
let _rawDb = null;
let _insertHour = null;
let _insertDay = null;

function rawConn() {
  if (!_rawDb) {
    _rawDb = new Database(RAW_DB_PATH);
    _rawDb.pragma('journal_mode = WAL');
    _rawDb.pragma('synchronous = NORMAL');

    // append-only：纯 INSERT，无 ON CONFLICT / UPDATE / DELETE
    _insertHour = _rawDb.prepare(`
      INSERT INTO raw_pool_hour_data (
        pool_id, period_start_unix, open, high, low, close, volume_usd, tvl_usd, fees_usd,
        liquidity, sqrt_price, source, source_ts, raw_payload_hash, ingested_at
      ) VALUES (
        @pool_id, @period_start_unix, @open, @high, @low, @close, @volume_usd, @tvl_usd, @fees_usd,
        @liquidity, @sqrt_price, @source, @source_ts, @raw_payload_hash, @ingested_at
      )
    `);

    _insertDay = _rawDb.prepare(`
      INSERT INTO raw_pool_day_data (
        pool_id, date, open, high, low, close, volume_usd, tvl_usd, fees_usd,
        liquidity, sqrt_price, source, source_ts, raw_payload_hash, ingested_at
      ) VALUES (
        @pool_id, @date, @open, @high, @low, @close, @volume_usd, @tvl_usd, @fees_usd,
        @liquidity, @sqrt_price, @source, @source_ts, @raw_payload_hash, @ingested_at
      )
    `);
  }
  return { db: _rawDb, insertHour: _insertHour, insertDay: _insertDay };
}

// 原始行 JSON → sha256 前 16 位（hex）
// 说明：thegraph.js 已把 BigInt 定点数 liquidity/sqrt_price 原样保留为字符串、
// 其余数值 parseFloat 归一化；此处对「落库前拿到的行对象」做哈希，作为该桶
// 来源 payload 的稳定指纹（同桶同内容 → 同 hash）。
function hashPayload(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

// ─── 池清单来源：defi_pools 最新快照（每池取最新一行，只读） ───
function getPoolList() {
  const ddb = new Database(DEFI_DB_PATH, { readonly: true, fileMustExist: true });
  try {
    const rows = ddb.prepare(`
      SELECT d.pool_address, d.base, d.quote, d.fee_tier, d.name
      FROM defi_pools d
      JOIN (
        SELECT pool_address, MAX(id) AS mid
        FROM defi_pools
        WHERE dex = 'uniswap_v3' AND network = 'ethereum'
        GROUP BY pool_address
      ) t ON d.id = t.mid
      ORDER BY d.pool_address
    `).all();
    return rows.map((r) => ({
      pool_address: r.pool_address,
      base: r.base,
      quote: r.quote,
      fee_tier: r.fee_tier,
      name: r.name,
    }));
  } finally {
    try { ddb.close(); } catch (e) {}
  }
}

// 单池回补：返回 { poolKey, dayCount, hourCount }
async function backfillOne(pool, opts) {
  const poolKey = graph.toPoolKey(pool.pool_address);
  const now = Math.floor(Date.now() / 1000);
  const ingestedAt = Date.now();
  const hourGte = now - (opts.hoursDays || 7) * 86400;

  // 日级：全历史（gte=0）
  const dayRows = await graph.fetchPoolDayDatas(poolKey, 0, {});
  // 小时级：近 N 天
  const hourRows = await graph.fetchPoolHourDatas(poolKey, hourGte, {});

  const { db, insertHour, insertDay } = rawConn();
  const write = db.transaction(() => {
    for (const r of dayRows) {
      insertDay.run({
        pool_id: poolKey,
        date: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
        tvl_usd: r.tvl_usd,
        fees_usd: r.fees_usd,
        liquidity: r.liquidity,      // 字符串，原样（禁止 parseFloat）
        sqrt_price: r.sqrt_price,    // 字符串，原样（禁止 parseFloat）
        source: SOURCE,
        source_ts: r.time,           // 该桶时间戳（date）
        raw_payload_hash: hashPayload(r),
        ingested_at: ingestedAt,
      });
    }
    for (const r of hourRows) {
      insertHour.run({
        pool_id: poolKey,
        period_start_unix: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
        tvl_usd: r.tvl_usd,
        fees_usd: r.fees_usd,
        liquidity: r.liquidity,      // 字符串，原样（禁止 parseFloat）
        sqrt_price: r.sqrt_price,    // 字符串，原样（禁止 parseFloat）
        source: SOURCE,
        source_ts: r.time,           // 该桶时间戳（periodStartUnix）
        raw_payload_hash: hashPayload(r),
        ingested_at: ingestedAt,
      });
    }
  });
  write();

  return { poolKey, dayCount: dayRows.length, hourCount: hourRows.length };
}

// ─── 主流程 ───
async function run(opts = {}) {
  const sleepMs = Number.isFinite(opts.sleep) ? opts.sleep : 300;
  const hoursDays = Number.isFinite(opts.hoursDays) && opts.hoursDays > 0 ? opts.hoursDays : 7;

  // 1) 池清单（只读 defi.db）
  let pools = getPoolList();
  if (opts.pools) {
    const wanted = new Set(
      opts.pools.split(',').map((s) => s.trim()).filter(Boolean).map((s) => graph.toPoolKey(s))
    );
    pools = pools.filter((p) => wanted.has(graph.toPoolKey(p.pool_address)));
  }

  console.log(`\n📡 The Graph 历史数据回补（Uniswap V3 / Ethereum）→ raw.db 追加`);
  console.log('-'.repeat(60));
  console.log(`  池清单来源: defi.db.defi_pools (dex=uniswap_v3 AND network=ethereum, 只读)`);
  console.log(`  待回补池数: ${pools.length}`);
  console.log(`  日级: 全历史 (gte=0) | 小时级: 近 ${hoursDays} 天`);
  console.log(`  落库: raw.db.raw_pool_day_data + raw_pool_hour_data (append-only INSERT)`);
  console.log(`  来源锚点: source=${SOURCE} | source_ts=桶时间戳 | ingested_at=Date.now() | raw_payload_hash=sha256前16位`);
  console.log(`  请求间隔: ${sleepMs}ms`);
  console.log('-'.repeat(60));

  if (pools.length === 0) {
    console.log('⚠ 未找到任何 uniswap_v3/ethereum 池（defi_pools 为空或过滤条件无命中）');
    return { pools: [], results: [] };
  }

  if (opts.dryRun) {
    pools.forEach((p) => {
      console.log(`  [dry-run] ${graph.toPoolKey(p.pool_address)}  ${(p.name || '')}  fee=${p.fee_tier || '?'}  ${p.base || ''}/${p.quote || ''}`);
    });
    console.log(`\n[dry-run] 未打开 raw.db、未拉取、未写入。`);
    return { pools, results: [] };
  }

  // 2) 逐池回补
  const { db } = rawConn();
  const beforeDay = db.prepare('SELECT COUNT(*) c FROM raw_pool_day_data').get().c;
  const beforeHour = db.prepare('SELECT COUNT(*) c FROM raw_pool_hour_data').get().c;
  const t0 = Date.now();
  const results = [];

  for (const pool of pools) {
    let r = null;
    let error = null;
    try {
      r = await backfillOne(pool, { hoursDays });
      console.log(`  ✓ ${r.poolKey}  day=${r.dayCount}  hour=${r.hourCount}  (${(pool.name || '')})`);
    } catch (e) {
      error = e.message;
      console.log(`  ✗ ${graph.toPoolKey(pool.pool_address)}  ${error}`);
    }
    results.push({ pool: pool.pool_address, ...(r || {}), error });
    await sleep(sleepMs);
  }

  const afterDay = db.prepare('SELECT COUNT(*) c FROM raw_pool_day_data').get().c;
  const afterHour = db.prepare('SELECT COUNT(*) c FROM raw_pool_hour_data').get().c;
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  const okCount = results.filter((x) => !x.error).length;
  const failCount = results.filter((x) => x.error).length;
  const totalDay = results.reduce((s, x) => s + (x.dayCount || 0), 0);
  const totalHour = results.reduce((s, x) => s + (x.hourCount || 0), 0);

  console.log('\n' + '-'.repeat(60));
  console.log(`✅ 回补完成`);
  console.log(`  成功池: ${okCount} | 失败池: ${failCount}`);
  console.log(`  日级条数: ${totalDay} | 小时级条数: ${totalHour} | 合计: ${totalDay + totalHour}`);
  console.log(`  raw_pool_day_data 行数: ${beforeDay} → ${afterDay}（净增 ${afterDay - beforeDay}）`);
  console.log(`  raw_pool_hour_data 行数: ${beforeHour} → ${afterHour}（净增 ${afterHour - beforeHour}）`);
  console.log(`  耗时: ${elapsed}s`);
  console.log('-'.repeat(60) + '\n');

  return { pools, results, beforeDay, afterDay, beforeHour, afterHour, elapsed };
}

// ─── CLI ───
function parseArgs() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const has = (name) => args.includes(`--${name}`);
  const sleepRaw = get('sleep');
  const hoursRaw = get('hours-days');
  return {
    pools: get('pools'),
    sleep: sleepRaw != null ? parseInt(sleepRaw, 10) : 300,
    hoursDays: hoursRaw != null ? parseInt(hoursRaw, 10) : 7,
    dryRun: has('dry-run'),
  };
}

function printHelp() {
  console.log(`
用法: node scripts/backfill-graph-pools.js [选项]

选项:
  --pools 0x88e6...,0x11b8...  仅回补指定池（逗号分隔，可带/不带 0x），缺省=全部 uniswap_v3/ethereum 池
  --hours-days 7               小时级回补近 N 天，缺省 7
  --sleep 300                  每池之间的请求间隔毫秒，缺省 300
  --dry-run                    只打印池清单与计划，不打开 raw.db、不拉取、不写入
  --help                       显示本帮助

示例:
  node scripts/backfill-graph-pools.js --dry-run
  node scripts/backfill-graph-pools.js --pools 0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640
`);
}

if (require.main === module) {
  const args = parseArgs();
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
  } else {
    run(args).catch((e) => {
      console.error('✗ 回补异常终止:', e.message);
      process.exit(1);
    });
  }
}

module.exports = { run, getPoolList, backfillOne, hashPayload };
