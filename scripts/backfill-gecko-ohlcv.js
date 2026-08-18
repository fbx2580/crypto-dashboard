#!/usr/bin/env node
// =====================================================================
// GeckoTerminal OHLCV minute 历史回补 → raw.db.raw_ohlcv（append-only）
// （P2-A6 第 1 步：分钟线唯一免费源 = Gecko OHLCV minute，aggregate=5）
//
// 职责：
//   - 从 research.db.pool_universe 取 MVP 池清单（uniswap_v3/ethereum，3 池），
//     地址从库读，禁止硬编码池地址。
//   - 逐池拉 Gecko OHLCV minute（aggregate=5 → 5m 桶），before_timestamp 向后翻页。
//   - append-only INSERT 到 raw.db.raw_ohlcv，存「原始 Gecko 方向」（base/quote），
//     方向归一放到 digest 层（digest-a6-price.js），绝不在回拉层归一。
//   - 四锚点：source='gecko' / source_ts=桶时间戳 / ingested_at=Date.now() /
//     raw_payload_hash=对拉取行 JSON 做 sha256 取前 16 位（照抄 backfill-graph-pools.js 模式）。
//
// append-only：只 INSERT，绝不 UPSERT / DELETE / UPDATE（原始数据不可变）。
// 限流：Gecko 约 5-6 req/min → 每页请求间 sleep（--sleep，缺省 11000ms）。
// 只改 crypto-dashboard 项目内文件，不写 dashboard.db / defi.db / research.db 其它表。
// =====================================================================

const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RESEARCH_DB_PATH = path.join(DATA_DIR, 'research.db'); // 只读池清单来源
const RAW_DB_PATH = path.join(DATA_DIR, 'raw.db');           // append-only 落库目标

const SOURCE = 'gecko';
const TIMEFRAME = '5m';
const AGGREGATE = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 归一化工具 ───
// join key：小写 + 补 0x 前缀（与 pool_universe.pool_id / Gecko pool address 对齐）
function toPoolKey(address) {
  if (!address) return '';
  let a = String(address).trim().toLowerCase();
  if (!a.startsWith('0x')) a = '0x' + a;
  return a;
}

// Gecko 网络名：pool_universe.network 用 'ethereum'，Gecko 端点用 'eth'
function toGeckoNetwork(network) {
  const n = String(network || '').toLowerCase();
  return n === 'ethereum' || n === 'eth' ? 'eth' : n;
}

function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// 原始行 JSON → sha256 前 16 位（hex）。同桶同内容 → 同 hash。
function hashPayload(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

// raw.db 连接与预编译 INSERT（懒加载：dry-run 不打开 raw.db，避免任何写副作用）
let _rawDb = null;
let _insertOhlcv = null;
function rawConn() {
  if (!_rawDb) {
    _rawDb = new Database(RAW_DB_PATH);
    _rawDb.pragma('journal_mode = WAL');
    _rawDb.pragma('synchronous = NORMAL');

    // append-only：纯 INSERT，无 ON CONFLICT / UPDATE / DELETE
    _insertOhlcv = _rawDb.prepare(`
      INSERT INTO raw_ohlcv (
        pool_id, timeframe, time, open, high, low, close, volume_usd,
        source, source_ts, raw_payload_hash, ingested_at
      ) VALUES (
        @pool_id, @timeframe, @time, @open, @high, @low, @close, @volume_usd,
        @source, @source_ts, @raw_payload_hash, @ingested_at
      )
    `);
  }
  return { db: _rawDb, insertOhlcv: _insertOhlcv };
}

// ─── 池清单来源：research.db.pool_universe（MVP 3 池，只读） ───
function getPoolList() {
  const rdb = new Database(RESEARCH_DB_PATH, { readonly: true, fileMustExist: true });
  try {
    return rdb.prepare(`
      SELECT pool_id, pool_address, dex, network, base, quote, fee_tier,
             base_address, quote_address
      FROM pool_universe
      WHERE dex = 'uniswap_v3' AND network = 'ethereum'
      ORDER BY pool_id
    `).all();
  } finally {
    try { rdb.close(); } catch (e) {}
  }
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
// minute 分支：tf='minute' → aggregate=5（5m 桶）。页间 sleep 对齐 ~5-6 req/min 限流。
async function fetchOhlcv(poolKey, network, tf, maxDepthSeconds, opts = {}) {
  const limit = Math.min(opts.limit || 1000, 1000);
  const aggregate = tf === 'minute' ? String(opts.aggregate || AGGREGATE) : '1';
  const sleepMs = Number.isFinite(opts.sleepMs) ? opts.sleepMs : 0;
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - maxDepthSeconds;
  const map = new Map();
  let before = null;
  const maxPages = opts.maxPages || 1000;

  for (let p = 0; p < maxPages; p++) {
    const params = { aggregate, limit: String(limit) };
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

    // 页间限流（~5-6 req/min）
    if (sleepMs > 0) await sleep(sleepMs);
  }

  // 只保留窗口内（time >= cutoff）的桶，按时间升序返回
  return Array.from(map.values())
    .filter((r) => r.time >= cutoff)
    .sort((a, b) => a.time - b.time);
}

// 单池回补：minute 级（aggregate=5）→ raw_ohlcv append-only
async function backfillOne(pool, opts) {
  const poolKey = toPoolKey(pool.pool_id || pool.pool_address);
  const network = pool.network || 'ethereum';
  const minuteDepth = (opts.minutesDays || 180) * 86400;

  const rows = await fetchOhlcv(poolKey, network, 'minute', minuteDepth, opts);
  const ingestedAt = Date.now();

  const { db, insertOhlcv } = rawConn();
  const write = db.transaction(() => {
    for (const r of rows) {
      insertOhlcv.run({
        pool_id: poolKey,
        timeframe: TIMEFRAME,
        time: r.time,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume_usd: r.volume_usd,
        source: SOURCE,
        source_ts: r.time,                 // 该桶时间戳
        raw_payload_hash: hashPayload(r),
        ingested_at: ingestedAt,
      });
    }
  });
  write();

  return { poolKey, minuteCount: rows.length };
}

// ─── 主流程 ───
async function run(opts = {}) {
  const sleepMs = Number.isFinite(opts.sleep) ? opts.sleep : 11000;
  const minutesDays = Number.isFinite(opts.minutesDays) && opts.minutesDays > 0 ? opts.minutesDays : 180;
  const aggregate = Number.isFinite(opts.aggregate) && opts.aggregate > 0 ? opts.aggregate : AGGREGATE;

  let pools = getPoolList();
  if (opts.pools) {
    const wanted = new Set(
      opts.pools.split(',').map((s) => s.trim()).filter(Boolean).map((s) => toPoolKey(s))
    );
    pools = pools.filter((p) => wanted.has(toPoolKey(p.pool_id)));
  }

  console.log(`\n📡 GeckoTerminal OHLCV minute 历史回补（分钟线层）→ raw.db.raw_ohlcv`);
  console.log('-'.repeat(60));
  console.log(`  池清单来源: research.db.pool_universe (uniswap_v3/ethereum)`);
  console.log(`  待回补池数: ${pools.length}`);
  console.log(`  分钟级: 近 ${minutesDays} 天 | aggregate=${aggregate}（5m 桶）`);
  console.log(`  落库: raw.db.raw_ohlcv（append-only INSERT，存原始 Gecko 方向）`);
  console.log(`  来源锚点: source=${SOURCE} | source_ts=桶时间戳 | ingested_at=Date.now() | raw_payload_hash=sha256前16位`);
  console.log(`  请求间隔: ${sleepMs}ms（~${(60000 / Math.max(sleepMs, 1)).toFixed(1)} req/min）`);
  console.log('-'.repeat(60));

  if (pools.length === 0) {
    console.log('⚠ 未找到任何 uniswap_v3/ethereum 池（pool_universe 为空或过滤条件无命中）');
    return { pools: [], results: [] };
  }

  if (opts.dryRun) {
    pools.forEach((p) => {
      console.log(`  [dry-run] ${toPoolKey(p.pool_id)}  ${p.base || ''}/${p.quote || ''}  fee=${p.fee_tier || '?'}`);
    });
    console.log(`\n[dry-run] 未打开 raw.db、未拉取、未写入。`);
    return { pools, results: [] };
  }

  const { db } = rawConn();
  const before = db.prepare('SELECT COUNT(*) c FROM raw_ohlcv').get().c;
  const t0 = Date.now();
  const results = [];

  for (const pool of pools) {
    let r = null;
    let error = null;
    try {
      r = await backfillOne(pool, { minutesDays, limit: opts.limit, sleepMs, aggregate });
      console.log(`  ✓ ${r.poolKey}  minute=${r.minuteCount}  (${pool.base || ''}/${pool.quote || ''})`);
    } catch (e) {
      error = e.message;
      console.log(`  ✗ ${toPoolKey(pool.pool_id)}  ${error}`);
    }
    results.push({ pool: toPoolKey(pool.pool_id), ...(r || {}), error });
    await sleep(sleepMs);
  }

  const after = db.prepare('SELECT COUNT(*) c FROM raw_ohlcv').get().c;
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  const okCount = results.filter((x) => !x.error).length;
  const failCount = results.filter((x) => x.error).length;
  const totalMinute = results.reduce((s, x) => s + (x.minuteCount || 0), 0);

  console.log('\n' + '-'.repeat(60));
  console.log(`✅ 回补完成`);
  console.log(`  成功池: ${okCount} | 失败池: ${failCount}`);
  console.log(`  分钟级条数: ${totalMinute}`);
  console.log(`  raw_ohlcv 行数: ${before} → ${after}（净增 ${after - before}）`);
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
    sleep: int(get('sleep'), 11000),
    minutesDays: int(get('minutes-days'), 180),
    aggregate: int(get('aggregate'), AGGREGATE),
    limit: int(get('limit'), 1000),
    dryRun: has('dry-run'),
  };
}

function printHelp() {
  console.log(`
用法: node scripts/backfill-gecko-ohlcv.js [选项]

选项:
  --pools 0x88e6...,0xe055...  仅回补指定池（逗号分隔，可带/不带 0x），缺省=全部 pool_universe 池
  --minutes-days 180           分钟级回补近 N 天，缺省 180
  --aggregate 5                OHLCV aggregate 分钟数（5 → 5m 桶），缺省 5
  --limit 1000                 单页条数（<=1000），缺省 1000
  --sleep 11000                每页请求间隔毫秒（对齐 ~5-6 req/min），缺省 11000
  --dry-run                    只打印池清单与计划，不打开 raw.db、不拉取、不写入
  --help                       显示本帮助

示例:
  node scripts/backfill-gecko-ohlcv.js --dry-run
  node scripts/backfill-gecko-ohlcv.js --pools 0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640 --limit 5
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

module.exports = { run, getPoolList, backfillOne, fetchOhlcv, toPoolKey, hashPayload };
