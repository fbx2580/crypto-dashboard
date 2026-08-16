#!/usr/bin/env node
// =====================================================================
// The Graph (Uniswap V3 / Ethereum) 增量更新任务
//
// 常驻定时（见 DEFI_QUANT_DATA_INGESTION_PLAN.md 第 10 节第 5 步）：
//   - 小时级：每 5 分钟拉「最近 2 小时」poolHourDatas → UPSERT pool_axis(timeframe='1h')
//   - 日级：每 1 小时拉「当日」poolDayDatas → UPSERT pool_axis(timeframe='1d')
//   - UPSERT 天然幂等：最近桶值未定型时下一轮覆盖更新（subgraph 索引延迟容忍）。
//
// 用法：
//   node scripts/incr-graph-pools.js --once     # 单次跑一遍即退出（用于测试/联调）
//   node scripts/incr-graph-pools.js            # 常驻循环（小时 5min / 日 1h）
//   node scripts/incr-graph-pools.js --interval-hours 5 --interval-days 60
//
// 说明：本脚本只做增量 UPSERT，不做部署（不碰 cron/supervisor/nginx），
//       是否由 supervisor 托管由 COO/ops 决定。
// =====================================================================

const Database = require('better-sqlite3');
const path = require('path');
const graph = require('../modules/thegraph');
const db = require('../db');   // dashboard.db 主库（WAL + 被动 checkpoint 已随 require 生效）

const DATA_DIR = path.join(__dirname, '..', 'data');
const DEFI_DB_PATH = path.join(DATA_DIR, 'defi.db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
    volume_usd = excluded.volume_usd, tvl_usd = excluded.tvl_usd,
    fees_usd = excluded.fees_usd, turnover = excluded.turnover
`);

// 池清单（最新快照，仅 uniswap_v3/ethereum）
function getPoolList() {
  const ddb = new Database(DEFI_DB_PATH, { readonly: true, fileMustExist: true });
  try {
    return ddb.prepare(`
      SELECT d.pool_address, d.base, d.quote, d.fee_tier
      FROM defi_pools d
      JOIN (
        SELECT pool_address, MAX(id) AS mid
        FROM defi_pools WHERE dex='uniswap_v3' AND network='ethereum' GROUP BY pool_address
      ) t ON d.id = t.mid
    `).all();
  } catch (e) {
    return [];
  } finally {
    try { ddb.close(); } catch (e) {}
  }
}

let inFlight = null; // 防并发：一次只允许一轮增量在飞

function upsertRows(poolKey, pool, timeframe, rows) {
  const now = Math.floor(Date.now() / 1000);
  const write = db.transaction(() => {
    upsertMeta.run({
      pool_id: poolKey, pool_address: poolKey, dex: 'uniswap_v3', network: 'ethereum',
      base: pool.base || '', quote: pool.quote || '', fee_tier: pool.fee_tier || null, now,
    });
    for (const r of rows) {
      upsertAxis.run({
        pool_id: poolKey, timeframe, time: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd, tvl_usd: r.tvl_usd, fees_usd: r.fees_usd,
        turnover: (r.tvl_usd && r.tvl_usd > 0) ? r.volume_usd / r.tvl_usd : null,
      });
    }
  });
  write();
}

// 单轮增量：小时（近 2h）+ 日（当日）
async function runOnce(pools) {
  const now = Math.floor(Date.now() / 1000);
  const hourGte = now - 2 * 3600;                 // 近 2 小时
  const dayGte = Math.floor(now / 86400) * 86400; // 当日 UTC 0 点

  let hourTotal = 0;
  let dayTotal = 0;
  let ok = 0;
  let fail = 0;

  for (const pool of pools) {
    const poolKey = graph.toPoolKey(pool.pool_address);
    try {
      const hourRows = await graph.fetchPoolHourDatas(poolKey, hourGte, {});
      const dayRows = await graph.fetchPoolDayDatas(poolKey, dayGte, {});
      upsertRows(poolKey, pool, '1h', hourRows);
      upsertRows(poolKey, pool, '1d', dayRows);
      hourTotal += hourRows.length;
      dayTotal += dayRows.length;
      ok++;
    } catch (e) {
      fail++;
    }
  }
  return { ok, fail, hourTotal, dayTotal, ts: Date.now() };
}

async function tick(pools) {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const r = await runOnce(pools);
    console.log(`[${new Date().toISOString()}] 增量: 池 ok=${r.ok} fail=${r.fail} hour=${r.hourTotal} day=${r.dayTotal}`);
    return r;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

async function main(opts) {
  const intervalHours = (opts.intervalHours || 5) * 60 * 1000;   // 小时级周期，缺省 5 分钟
  const intervalDays = (opts.intervalDays || 60) * 60 * 1000;    // 日级周期，缺省 1 小时
  const pools = getPoolList();
  if (pools.length === 0) {
    console.log('⚠ 未找到 uniswap_v3/ethereum 池，无法增量。请先跑 backfill-graph-pools.js');
  }

  console.log(`🔁 The Graph 增量任务启动 | 池数=${pools.length} | 小时级每 ${intervalHours / 60000}min | 日级每 ${intervalDays / 60000}min`);

  if (opts.once) {
    const r = await tick(pools);
    console.log(`单次增量完成: ${JSON.stringify(r)}`);
    return;
  }

  // 常驻：启动即各跑一次，之后小时级/日级独立周期
  tick(pools).catch(() => {});
  const hTimer = setInterval(() => tick(pools).catch(() => {}), intervalHours);
  const dTimer = setInterval(async () => {
    // 日级单独跑（只拉当日 day 桶）
    if (inFlight) return;
    inFlight = (async () => {
      const now = Math.floor(Date.now() / 1000);
      const dayGte = Math.floor(now / 86400) * 86400;
      let dayTotal = 0, ok = 0, fail = 0;
      for (const pool of pools) {
        const poolKey = graph.toPoolKey(pool.pool_address);
        try {
          const rows = await graph.fetchPoolDayDatas(poolKey, dayGte, {});
          upsertRows(poolKey, pool, '1d', rows);
          dayTotal += rows.length; ok++;
        } catch (e) { fail++; }
      }
      console.log(`[${new Date().toISOString()}] 日级增量: ok=${ok} fail=${fail} day=${dayTotal}`);
    })();
    try { await inFlight; } finally { inFlight = null; }
  }, intervalDays);

  if (hTimer.unref) hTimer.unref();
  if (dTimer.unref) dTimer.unref();

  // 保活：常驻进程不退出（server 场景由 supervisor 托管；独立运行时也保持）
  await new Promise(() => {});
}

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
  const has = (name) => args.includes(`--${name}`);
  return {
    once: has('once'),
    intervalHours: get('interval-hours') != null ? parseInt(get('interval-hours'), 10) : 5,
    intervalDays: get('interval-days') != null ? parseInt(get('interval-days'), 10) : 60,
  };
}

if (require.main === module) {
  main(parseArgs()).catch((e) => { console.error('✗ 增量任务异常:', e.message); process.exit(1); });
}

module.exports = { runOnce, getPoolList, tick };
