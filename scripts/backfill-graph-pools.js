#!/usr/bin/env node
// =====================================================================
// The Graph (Uniswap V3 / Ethereum) 历史数据回补
//
// 职责（方案 1，见 DEFI_QUANT_DATA_INGESTION_PLAN.md）：
//   - 从 defi.db.defi_pools 取 dex='uniswap_v3' AND network='ethereum' 的
//     distinct 池地址清单（仅作池清单来源，defi_pools 保留不动）。
//   - 逐池拉 The Graph poolDayDatas（日级，全历史）+ poolHourDatas（小时级，近 N 天）
//   - UPSERT 到 dashboard.db 的 pool_axis（时变历史）+ pool_meta（静态身份）。
//
// 幂等：pool_axis 有 UNIQUE(pool_id, timeframe, time)，重复回补不会产生重复行。
// 只改 crypto-dashboard 项目内文件，不碰 defi.db 其它表、不碰 dashboard.db 其它表。
// =====================================================================

const path = require('path');
const Database = require('better-sqlite3');
const graph = require('../modules/thegraph');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DEFI_DB_PATH = path.join(DATA_DIR, 'defi.db');

// 复用 db/index.js（dashboard.db 主库连接 + 建表 + WAL + 被动 checkpoint）
const db = require('../db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 预编译 UPSERT 语句 ───
const upsertMeta = db.prepare(`
  INSERT INTO pool_meta (pool_id, pool_address, dex, network, base, quote, fee_tier, created_at, first_seen_at, last_seen_at)
  VALUES (@pool_id, @pool_address, @dex, @network, @base, @quote, @fee_tier, @now, @now, @now)
  ON CONFLICT(pool_id) DO UPDATE SET
    pool_address = excluded.pool_address,
    dex = excluded.dex,
    network = excluded.network,
    base = excluded.base,
    quote = excluded.quote,
    fee_tier = excluded.fee_tier,
    last_seen_at = excluded.last_seen_at
`);

const upsertAxis = db.prepare(`
  INSERT INTO pool_axis (pool_id, timeframe, time, open, high, low, close, volume_usd, tvl_usd, fees_usd, turnover)
  VALUES (@pool_id, @timeframe, @time, @open, @high, @low, @close, @volume_usd, @tvl_usd, @fees_usd, @turnover)
  ON CONFLICT(pool_id, timeframe, time) DO UPDATE SET
    open = excluded.open,
    high = excluded.high,
    low = excluded.low,
    close = excluded.close,
    volume_usd = excluded.volume_usd,
    tvl_usd = excluded.tvl_usd,
    fees_usd = excluded.fees_usd,
    turnover = excluded.turnover
`);

// ─── 池清单来源：defi_pools 最新快照（每池取最新一行） ───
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
  const hourGte = now - (opts.hoursDays || 7) * 86400;

  // 日级：全历史（gte=0）
  const dayRows = await graph.fetchPoolDayDatas(poolKey, 0, {});
  // 小时级：近 N 天
  const hourRows = await graph.fetchPoolHourDatas(poolKey, hourGte, {});

  const write = db.transaction(() => {
    upsertMeta.run({
      pool_id: poolKey,
      pool_address: poolKey,          // 带 0x 前缀的小写地址，展示友好
      dex: 'uniswap_v3',
      network: 'ethereum',
      base: pool.base || '',
      quote: pool.quote || '',
      fee_tier: pool.fee_tier || null,
      now,
    });

    for (const r of dayRows) {
      upsertAxis.run({
        pool_id: poolKey,
        timeframe: '1d',
        time: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
        tvl_usd: r.tvl_usd,
        fees_usd: r.fees_usd,
        turnover: (r.tvl_usd && r.tvl_usd > 0) ? r.volume_usd / r.tvl_usd : null,
      });
    }
    for (const r of hourRows) {
      upsertAxis.run({
        pool_id: poolKey,
        timeframe: '1h',
        time: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
        tvl_usd: r.tvl_usd,
        fees_usd: r.fees_usd,
        turnover: (r.tvl_usd && r.tvl_usd > 0) ? r.volume_usd / r.tvl_usd : null,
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

  // 1) 池清单
  let pools = getPoolList();
  if (opts.pools) {
    const wanted = new Set(
      opts.pools.split(',').map((s) => s.trim()).filter(Boolean).map((s) => graph.toPoolKey(s))
    );
    pools = pools.filter((p) => wanted.has(graph.toPoolKey(p.pool_address)));
  }

  console.log(`\n📡 The Graph 历史数据回补（Uniswap V3 / Ethereum）`);
  console.log('-'.repeat(60));
  console.log(`  池清单来源: defi.db.defi_pools (dex=uniswap_v3 AND network=ethereum)`);
  console.log(`  待回补池数: ${pools.length}`);
  console.log(`  日级: 全历史 (gte=0) | 小时级: 近 ${hoursDays} 天`);
  console.log(`  落库: dashboard.db.pool_meta + pool_axis (UPSERT 幂等)`);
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
    return { pools, results: [] };
  }

  // 2) 逐池回补
  const before = db.prepare('SELECT COUNT(*) c FROM pool_axis').get().c;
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

  const after = db.prepare('SELECT COUNT(*) c FROM pool_axis').get().c;
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  const okCount = results.filter((x) => !x.error).length;
  const failCount = results.filter((x) => x.error).length;
  const totalDay = results.reduce((s, x) => s + (x.dayCount || 0), 0);
  const totalHour = results.reduce((s, x) => s + (x.hourCount || 0), 0);

  console.log('\n' + '-'.repeat(60));
  console.log(`✅ 回补完成`);
  console.log(`  成功池: ${okCount} | 失败池: ${failCount}`);
  console.log(`  日级条数: ${totalDay} | 小时级条数: ${totalHour} | 合计: ${totalDay + totalHour}`);
  console.log(`  pool_axis 行数: ${before} → ${after}（净增 ${after - before}）`);
  console.log(`  耗时: ${elapsed}s`);
  console.log('-'.repeat(60) + '\n');

  return { pools, results, before, after, elapsed };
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
  --dry-run                    只打印池清单与计划，不实际拉取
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

module.exports = { run, getPoolList, backfillOne };
