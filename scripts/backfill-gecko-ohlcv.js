#!/usr/bin/env node
// =====================================================================
// GeckoTerminal OHLCV 历史回补（价格/量层）
//
// 职责（数据层最后一块，见 DEFI_QUANT_DATA_INGESTION_PLAN.md）：
//   - 从 dashboard.db.pool_meta 取 33 个 uniswap_v3/ethereum 池（同一批
//     The Graph 已回补 tvl/fees 的池，pool_id 严格对齐，可直接 join）。
//   - 逐池拉 Gecko OHLCV：
//       日级 day   → 近 180 天（用 before_timestamp 向后翻页）
//       小时级 hour → 近 30 天（控制请求量，避免刷爆限流）
//   - UPSERT 到 dashboard.db.pool_axis，但【只更新】open/high/low/close/volume_usd，
//     绝不覆盖 tvl_usd/fees_usd/turnover（保留 The Graph 已写值）。
//
// 幂等：pool_axis 有 UNIQUE(pool_id,timeframe,time)，重复回补不会产生重复行。
// 只改 crypto-dashboard 项目内文件，不碰 defi.db、不碰部署/nginx/cron。
// =====================================================================

const axios = require('axios');
const path = require('path');

// 复用 db/index.js（dashboard.db 主库连接 + WAL + 被动 checkpoint）
const db = require('../db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 归一化工具 ───
// join key：小写 + 补 0x 前缀（与 pool_meta.pool_id / The Graph Pool.id 对齐）
function toPoolKey(address) {
  if (!address) return '';
  let a = String(address).trim().toLowerCase();
  if (!a.startsWith('0x')) a = '0x' + a;
  return a;
}

// Gecko 网络名：pool_meta.network 用 'ethereum'，Gecko 端点用 'eth'
function toGeckoNetwork(network) {
  const n = String(network || '').toLowerCase();
  return n === 'ethereum' || n === 'eth' ? 'eth' : n;
}

function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// ─── UPSERT（只动 OHLCV 五列，绝不碰 tvl/fees/turnover） ───
const upsertOhlcv = db.prepare(`
  INSERT INTO pool_axis (pool_id, timeframe, time, open, high, low, close, volume_usd)
  VALUES (@pool_id, @timeframe, @time, @open, @high, @low, @close, @volume_usd)
  ON CONFLICT(pool_id, timeframe, time) DO UPDATE SET
    open = excluded.open,
    high = excluded.high,
    low = excluded.low,
    close = excluded.close,
    volume_usd = excluded.volume_usd
`);

// ─── 池清单来源：pool_meta（与 The Graph 同一批 33 池） ───
function getPoolList() {
  return db.prepare(`
    SELECT pool_id, pool_address, dex, network, base, quote, fee_tier
    FROM pool_meta
    WHERE dex = 'uniswap_v3' AND network = 'ethereum'
    ORDER BY pool_id
  `).all();
}

// ─── Gecko OHLCV 单次请求 + 429/5xx 退避 ───
function ohlcvUrl(poolKey, network, tf) {
  return `https://api.geckoterminal.com/api/v2/networks/${toGeckoNetwork(network)}/pools/${toPoolKey(poolKey)}/ohlcv/${tf}`;
}

async function geckoGet(url, params, retries = 6) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await axios.get(url, {
        params,
        timeout: 30000,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      });
      return res.data;
    } catch (e) {
      lastErr = e;
      const status = e.response ? e.response.status : 0;
      if (status === 429 || status === 403 || status === 502 || status === 503 || status === 504) {
        const retryAfter = parseInt(
          (e.response && e.response.headers && e.response.headers['retry-after']) || '0',
          10
        );
        const wait = retryAfter > 0
          ? retryAfter * 1000
          : Math.min(60000, 1000 * Math.pow(2, attempt));
        await sleep(wait + Math.random() * 400);
        continue;
      }
      if (status === 404) {
        // 池不存在（Gecko 无此池）→ 直接抛，不重试
        throw new Error('404 池不存在');
      }
      if (attempt < retries) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
    }
  }
  throw lastErr || new Error('Gecko 请求失败');
}

// ─── 逐 time 桶归一化：ohlcv_list 项 = [ts, open, high, low, close, volume_usd] ───
function normalizeList(list) {
  const rows = [];
  for (const item of list || []) {
    const ts = parseInt(item[0], 10);
    if (!Number.isFinite(ts)) continue;
    rows.push({
      time: ts,
      open: num(item[1]),
      high: num(item[2]),
      low: num(item[3]),
      close: num(item[4]),
      volume_usd: num(item[5]),
    });
  }
  return rows;
}

// 拉取单池单粒度的 OHLCV，向后翻页直到覆盖 maxDepthSeconds 或数据耗尽。
// Gecko 返回降序（最新在前），before_timestamp 语义为「<= 该 ts」（含边界），
// 翻页用 before = 本页最老 ts - 1 取严格更老，配合 Map 去重防御边界重复。
async function fetchOhlcv(poolKey, network, tf, maxDepthSeconds, opts = {}) {
  const limit = Math.min(opts.limit || 1000, 1000);
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - maxDepthSeconds;
  const map = new Map();
  let before = null;
  const maxPages = opts.maxPages || 100;

  for (let p = 0; p < maxPages; p++) {
    const params = { aggregate: '1', limit: String(limit) };
    if (before != null) params.before_timestamp = String(before);

    const data = await geckoGet(ohlcvUrl(poolKey, network, tf), params);
    const list = (data && data.data && data.data.attributes && data.data.attributes.ohlcv_list) || [];
    const rows = normalizeList(list);

    let newCount = 0;
    for (const r of rows) {
      if (!map.has(r.time)) {
        map.set(r.time, r);
        newCount++;
      }
    }
    if (rows.length === 0) break;           // 数据耗尽
    if (newCount === 0) break;              // 全是重复，说明翻页到头
    if (rows.length < limit) break;         // 不足一页 → 已到最老数据

    // 下一轮游标：本页最老 ts - 1（严格更老，避免含边界重复）
    const oldest = rows[rows.length - 1].time;
    if (oldest <= cutoff) break;            // 已覆盖所需窗口，提前结束
    if (before != null && oldest >= before) break; // 游标未前进，防御死循环
    before = oldest - 1;
  }

  // 只保留窗口内（time >= cutoff）的桶，按时间升序返回
  return Array.from(map.values())
    .filter((r) => r.time >= cutoff)
    .sort((a, b) => a.time - b.time);
}

// 单池回补：日级 + 小时级
async function backfillOne(pool, opts) {
  const poolKey = toPoolKey(pool.pool_id || pool.pool_address);
  const network = pool.network || 'ethereum';
  const dayDepth = (opts.days || 180) * 86400;
  const hourDepth = (opts.hoursDays || 30) * 86400;

  const dayRows = await fetchOhlcv(poolKey, network, 'day', dayDepth, opts);
  const hourRows = await fetchOhlcv(poolKey, network, 'hour', hourDepth, opts);

  const write = db.transaction(() => {
    for (const r of dayRows) {
      upsertOhlcv.run({
        pool_id: poolKey, timeframe: '1d', time: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
      });
    }
    for (const r of hourRows) {
      upsertOhlcv.run({
        pool_id: poolKey, timeframe: '1h', time: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
      });
    }
  });
  write();

  return { poolKey, dayCount: dayRows.length, hourCount: hourRows.length };
}

// ─── 主流程 ───
async function run(opts = {}) {
  const sleepMs = Number.isFinite(opts.sleep) ? opts.sleep : 1200;
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 180;
  const hoursDays = Number.isFinite(opts.hoursDays) && opts.hoursDays > 0 ? opts.hoursDays : 30;

  let pools = getPoolList();
  if (opts.pools) {
    const wanted = new Set(
      opts.pools.split(',').map((s) => s.trim()).filter(Boolean).map((s) => toPoolKey(s))
    );
    pools = pools.filter((p) => wanted.has(toPoolKey(p.pool_id)));
  }

  console.log(`\n📡 GeckoTerminal OHLCV 历史回补（价格/量层）`);
  console.log('-'.repeat(60));
  console.log(`  池清单来源: dashboard.db.pool_meta (uniswap_v3/ethereum)`);
  console.log(`  待回补池数: ${pools.length}`);
  console.log(`  日级 day: 近 ${days} 天 | 小时级 hour: 近 ${hoursDays} 天`);
  console.log(`  落库: dashboard.db.pool_axis（UPSERT 仅更新 OHLCV，保留 tvl/fees）`);
  console.log(`  请求间隔: ${sleepMs}ms`);
  console.log('-'.repeat(60));

  if (pools.length === 0) {
    console.log('⚠ 未找到任何 uniswap_v3/ethereum 池（pool_meta 为空或过滤条件无命中）');
    return { pools: [], results: [] };
  }

  if (opts.dryRun) {
    pools.forEach((p) => {
      console.log(`  [dry-run] ${toPoolKey(p.pool_id)}  ${p.base || ''}/${p.quote || ''}  fee=${p.fee_tier || '?'}`);
    });
    return { pools, results: [] };
  }

  const before = db.prepare('SELECT COUNT(*) c FROM pool_axis').get().c;
  const t0 = Date.now();
  const results = [];

  for (const pool of pools) {
    let r = null;
    let error = null;
    try {
      r = await backfillOne(pool, { days, hoursDays, limit: opts.limit });
      console.log(`  ✓ ${r.poolKey}  day=${r.dayCount}  hour=${r.hourCount}  (${pool.base || ''}/${pool.quote || ''})`);
    } catch (e) {
      error = e.message;
      console.log(`  ✗ ${toPoolKey(pool.pool_id)}  ${error}`);
    }
    results.push({ pool: toPoolKey(pool.pool_id), ...(r || {}), error });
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
  const int = (v, d) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : d;
  };
  return {
    pools: get('pools'),
    sleep: int(get('sleep'), 1200),
    days: int(get('days'), 180),
    hoursDays: int(get('hours-days'), 30),
    limit: int(get('limit'), 1000),
    dryRun: has('dry-run'),
  };
}

function printHelp() {
  console.log(`
用法: node scripts/backfill-gecko-ohlcv.js [选项]

选项:
  --pools 0x88e6...,0x11b8...  仅回补指定池（逗号分隔，可带/不带 0x），缺省=全部 pool_meta 池
  --days 180                   日级回补近 N 天，缺省 180
  --hours-days 30              小时级回补近 N 天，缺省 30
  --limit 1000                 单页条数（<=1000），缺省 1000
  --sleep 1200                 每池之间的请求间隔毫秒，缺省 1200
  --dry-run                    只打印池清单与计划，不实际拉取
  --help                       显示本帮助

示例:
  node scripts/backfill-gecko-ohlcv.js --dry-run
  node scripts/backfill-gecko-ohlcv.js --pools 0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640,0xe0554a476a092703abdb3ef35c80e0d76d32939f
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

module.exports = { run, getPoolList, backfillOne, fetchOhlcv, toPoolKey };
