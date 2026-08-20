#!/usr/bin/env node
// =====================================================================
// fix-pool-usd.js — P2-B2-2 修复 pool_universe 坏价美元（volume/tvl/fees）
//
// 背景：research.db.pool_universe（21 列，BSC 约 9 万池）里 volume_usd /
//       tvl_usd / fees_usd 是坏价（虚高 1e9~1e13 倍，MAX 1e16~1e19）。
//       根因：The Graph PancakeSwap V3 子图的派生 token 价格断裂，导致
//       volumeUSD / feesUSD / totalValueLockedUSD 天文数字。
//
// 修复规则（照方案执行，不新增列、不建新值表、不删表/行）：
//   ① 原位覆盖 volume_usd / tvl_usd / fees_usd 三列。
//   ② 分层：tx_count>=100 头部池接 Gecko 真价；tx_count<100 池三列记 0。
//   ③ 白名单 9 token 零调用钉价（见下方 WHITELIST）——作为 token 价格
//      基础设施存在；USDT/USDC/BUSD/FDUSD/DAI/TUSD = $1，WBNB/ETH/BTCB
//      走币安现货。⚠ 注意：pool_universe 只存了 V3 集中流动性 liquidity
//      与 sqrt_price，**没有** reserve0/reserve1 原始数量，无法从 token 价
//      反推 volume/tvl；故 volume/tvl/fees 的真值一律取 Gecko 逐池字段，
//      白名单价格仅作为标注/备用（不用于编造金额）。
//   ④ fees_usd = volume_usd(修复后) × (CAST(fee_tier AS REAL)/1e6)，
//      fee_tier 为 TEXT（"500"=0.05%）。
//   ⑤ Gecko 批量列表接口，每页请求 + 限流 ~5-6 req/min + 429/Retry-After 退避。
//   ⑥ 覆盖前备份坏价到 pool_universe_usd_backup_bad。
//   ⑦ 打标到 pool_usd_price_source，来源值 whitelist/gecko/binance/coingecko/zero。
//
// 用法：
//   node scripts/fix-pool-usd.js --pages 1        # 试跑：只处理 Gecko 前 1 页
//   node scripts/fix-pool-usd.js --pages 5        # 试跑：前 5 页（约 100 池）
//   node scripts/fix-pool-usd.js --full           # 全量（后台跑，下一步才用）
//   node scripts/fix-pool-usd.js --full --tail    # 全量 + 顺带把死池/长尾清零
//   node scripts/fix-pool-usd.js --pages 1 --dry-run   # 只拉不写（演练）
//
// 幂等：备份表 INSERT OR IGNORE（首次抓原坏价，重跑不覆盖）；打标表 UPSERT；
//       pool_universe 只 UPDATE 三列值。可重复执行。
// =====================================================================

const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

const CHAIN = 'bsc';
const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const GECKO_LIST_URL =
  'https://api.geckoterminal.com/api/v2/networks/bsc/dexes/pancakeswap-v3-bsc/pools';

// 限流：约 5-6 req/min → 请求间隔 11s（与既有 _probe_gecko_pages.js 一致）
const REQUEST_INTERVAL_MS = 11000;
const MAX_RETRIES = 6;
const HTTP_TIMEOUT_MS = 30000;

// ─── 白名单 9 token（地址统一小写）───
// 稳定币 6 枚：零调用钉 $1
const STABLE_PEG = new Map([
  ['0x55d398326f99059ff775485246999027b3197955', { symbol: 'USDT', price: 1, src: 'whitelist' }],
  ['0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', { symbol: 'USDC', price: 1, src: 'whitelist' }],
  ['0xe9e7cea3dedca5984780bafc599bd69add087d56', { symbol: 'BUSD', price: 1, src: 'whitelist' }],
  ['0xc5f0f7b66764f6ec8c8dff7ba683102295e16409', { symbol: 'FDUSD', price: 1, src: 'whitelist' }],
  ['0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', { symbol: 'DAI', price: 1, src: 'whitelist' }],
  ['0x14016e85a25aeb13065688cafb43044c2ef86784', { symbol: 'TUSD', price: 1, src: 'whitelist' }],
]);
// 非稳定主流 3 枚：走币安现货
const BINANCE_PEG = new Map([
  ['0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', { symbol: 'WBNB', pair: 'BNBUSDT', src: 'binance' }],
  ['0x2170ed0880ac9a755fd29b2688956bd959f933f8', { symbol: 'ETH', pair: 'ETHUSDT', src: 'binance' }],
  ['0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c', { symbol: 'BTCB', pair: 'BTCUSDT', src: 'binance' }],
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 参数解析 ───
function parseArgs(argv) {
  const args = argv.slice(2);
  const get = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const has = (n) => args.includes(`--${n}`);
  return {
    pages: get('pages') != null ? parseInt(get('pages'), 10) : null,
    full: has('full'),
    tail: has('tail'),
    dryRun: has('dry-run'),
    help: has('help') || has('-h'),
  };
}

// ─── Gecko 请求（429/Retry-After/5xx 退避）───
async function geckoGet(url) {
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.get(url, {
        timeout: HTTP_TIMEOUT_MS,
        headers: { 'User-Agent': 'crypto-dashboard-fix/1.0' },
      });
      return res;
    } catch (err) {
      lastErr = err;
      const status = err.response ? err.response.status : 0;
      const retryable =
        status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      if (retryable && attempt < MAX_RETRIES) {
        const retryAfter = parseInt(
          (err.response && err.response.headers && err.response.headers['retry-after']) || '0',
          10
        );
        const waitMs = retryAfter > 0
          ? retryAfter * 1000
          : Math.min(60000, 1000 * Math.pow(2, attempt));
        process.stderr.write(
          `  [gecko] status=${status} 第${attempt + 1}次重试，退避 ${Math.round(waitMs)}ms\n`
        );
        await sleep(waitMs + Math.random() * 400);
        continue;
      }
      // 401/403/404 等非重试错误：抛出（由调用方决定跳过）
      throw err;
    }
  }
  throw lastErr || new Error('gecko 请求失败（重试耗尽）');
}

// ─── 币安现货价（WBNB/ETH/BTCB）───
async function fetchBinanceSpotPrices() {
  const out = new Map();
  const pairs = new Set([...BINANCE_PEG.values()].map((v) => v.pair));
  for (const pair of pairs) {
    try {
      const r = await axios.get(
        `https://api.binance.com/api/v3/ticker/price?symbol=${pair}`,
        { timeout: 15000 }
      );
      const p = parseFloat(r.data && r.data.price);
      if (Number.isFinite(p)) out.set(pair, p);
    } catch (e) {
      process.stderr.write(`  [binance] ${pair} 取价失败: ${e.message}\n`);
    }
    await sleep(300);
  }
  return out;
}

// ─── 白名单 token 价格解析（零调用优先；其余可扩展 coingecko）───
function resolveWhitelistPrice(addr, binanceSpot) {
  const a = String(addr || '').toLowerCase();
  if (STABLE_PEG.has(a)) return { ...STABLE_PEG.get(a) };
  if (BINANCE_PEG.has(a)) {
    const cfg = BINANCE_PEG.get(a);
    const p = binanceSpot.get(cfg.pair);
    return p != null ? { symbol: cfg.symbol, price: p, src: 'binance' } : null;
  }
  return null;
}

// ─── 数值归一 ───
function toNum(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
// fee_tier TEXT（"500"）→ 费率实数（0.0005）；空/非法记 0
function feeRate(feeTier) {
  if (feeTier == null || feeTier === '') return 0;
  const n = parseFloat(feeTier);
  if (!Number.isFinite(n)) return 0;
  return n / 1e6;
}

// ─── 建备份表 / 打标表（幂等）───
function ensureTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pool_universe_usd_backup_bad (
      chain TEXT NOT NULL,
      canonical_address TEXT NOT NULL,
      volume_usd REAL,
      fees_usd REAL,
      tvl_usd REAL,
      backed_up_at INTEGER,
      PRIMARY KEY (chain, canonical_address)
    );
    CREATE TABLE IF NOT EXISTS pool_usd_price_source (
      chain TEXT NOT NULL,
      canonical_address TEXT NOT NULL,
      volume_src TEXT,
      tvl_src TEXT,
      fees_src TEXT,
      fixed_at INTEGER,
      PRIMARY KEY (chain, canonical_address)
    );
  `);
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help) {
    console.log(`
用法: node scripts/fix-pool-usd.js [选项]
  --pages N        只处理 Gecko 前 N 页（试跑验证），缺省=不处理
  --full           全量：持续翻页直到 Gecko 列表拉空/被限
  --tail           顺带把 tx_count<100 的死池/长尾三列清零（source=zero）
  --dry-run        只拉取计算，不写库（演练/校验）
  --help           帮助
`);
    return;
  }

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  ensureTables(db);

  // 预编译语句
  const backupStmt = db.prepare(`
    INSERT OR IGNORE INTO pool_universe_usd_backup_bad
      (chain, canonical_address, volume_usd, fees_usd, tvl_usd, backed_up_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const tagStmt = db.prepare(`
    INSERT INTO pool_usd_price_source
      (chain, canonical_address, volume_src, tvl_src, fees_src, fixed_at)
    VALUES (@chain, @canonical_address, @volume_src, @tvl_src, @fees_src, @fixed_at)
    ON CONFLICT(chain, canonical_address) DO UPDATE SET
      volume_src = excluded.volume_src,
      tvl_src = excluded.tvl_src,
      fees_src = excluded.fees_src,
      fixed_at = excluded.fixed_at
  `);
  const getRow = db.prepare(
    'SELECT * FROM pool_universe WHERE chain = ? AND canonical_address = ?'
  );
  const updateRow = db.prepare(
    'UPDATE pool_universe SET volume_usd = ?, fees_usd = ?, tvl_usd = ? WHERE chain = ? AND canonical_address = ?'
  );

  const now = () => Math.floor(Date.now() / 1000);

  // 白名单/币安价格基础设施（规则③）
  const binanceSpot = await fetchBinanceSpotPrices();
  const whitelistPrices = new Map();
  for (const addr of [...STABLE_PEG.keys(), ...BINANCE_PEG.keys()]) {
    const r = resolveWhitelistPrice(addr, binanceSpot);
    if (r) whitelistPrices.set(addr, r);
  }

  console.log('='.repeat(72));
  console.log('🔧 fix-pool-usd — P2-B2-2 修复坏价美元');
  console.log(`  DB=${DB_PATH}`);
  console.log(`  白名单钉价: 稳定币 $1 (${STABLE_PEG.size} 枚) + 币安现货 (${BINANCE_PEG.size} 枚)`);
  for (const [addr, r] of whitelistPrices) {
    console.log(`    - ${r.symbol.padEnd(5)} ${addr} = ${r.price} (${r.src})`);
  }
  console.log(`  模式: ${opts.dryRun ? 'DRY-RUN(不写库) ' : ''}${opts.full ? 'FULL' : (opts.pages ? `前 ${opts.pages} 页` : '无(仅建表)')}${opts.tail ? ' + 清零长尾' : ''}`);
  console.log('='.repeat(72));

  const stats = { pages: 0, fetched: 0, matched: 0, headFixed: 0, skippedTail: 0, notFound: 0, errors: 0, tailZeroed: 0 };
  const writtenAddrs = new Set();

  // 事务化写一个池
  const writeOne = db.transaction((row, volume, tvl, fees, vSrc, tSrc, fSrc) => {
    if (!opts.dryRun) {
      backupStmt.run(CHAIN, row.canonical_address, row.volume_usd, row.fees_usd, row.tvl_usd, now());
      updateRow.run(volume, fees, tvl, CHAIN, row.canonical_address);
      tagStmt.run({
        chain: CHAIN,
        canonical_address: row.canonical_address,
        volume_src: vSrc,
        tvl_src: tSrc,
        fees_src: fSrc,
        fixed_at: now(),
      });
    }
    writtenAddrs.add(row.canonical_address);
  });

  // ─── Gecko 列表翻页 ───
  const maxPages = opts.full ? Infinity : (opts.pages || 0);
  let page = 1;
  while (page <= maxPages) {
    const url = `${GECKO_LIST_URL}?page=${page}&per_page=100`;
    let res;
    try {
      res = await geckoGet(url);
    } catch (err) {
      const status = err.response ? err.response.status : 0;
      stats.errors++;
      process.stderr.write(`  ✗ page=${page} 拉取失败 (status=${status}): ${err.message}\n`);
      if (status === 401 || status === 403) {
        // 免费档翻页硬上限（约 10 页/200 池后 401），停止翻页
        process.stderr.write(`  [gecko] 命中免费档翻页上限(${status})，停止翻页。\n`);
        break;
      }
      await sleep(REQUEST_INTERVAL_MS);
      page++;
      continue;
    }

    const data = (res.data && res.data.data) || [];
    stats.pages++;
    stats.fetched += data.length;

    if (data.length === 0) break;

    for (const pool of data) {
      const a = pool.attributes || {};
      const addr = String(a.address || '').toLowerCase();
      if (!addr) continue;
      const row = getRow.get(CHAIN, addr);
      if (!row) {
        stats.notFound++;
        continue;
      }
      stats.matched++;

      // ② 分层：只有 tx_count>=100 头部池才接 Gecko 真价
      const tx = row.tx_count == null ? 0 : row.tx_count;
      if (tx < 100) {
        // Gecko 里也出现了长尾池：本试跑不处理（留给 --tail 全量清零）
        stats.skippedTail++;
        continue;
      }

      const volume = toNum(a.volume_usd && a.volume_usd.h24) ?? 0;
      const tvl = toNum(a.reserve_in_usd) ?? 0;
      const fee = feeRate(row.fee_tier);
      const fees = volume * fee;

      writeOne(row, volume, tvl, fees, 'gecko', 'gecko', 'gecko');
      stats.headFixed++;
    }

    console.log(`  [page ${page}] 返回 ${data.length} 池 | 累计已修复头部池 ${stats.headFixed}`);
    if (data.length === 0) break;
    await sleep(REQUEST_INTERVAL_MS);
    page++;
  }

  // ─── --tail：死池/长尾清零（source=zero）───
  if (opts.tail) {
    const tailRows = db.prepare(
      'SELECT * FROM pool_universe WHERE chain = ? AND (tx_count IS NULL OR tx_count < 100)'
    ).all(CHAIN);
    for (const row of tailRows) {
      writeOne(row, 0, 0, 0, 'zero', 'zero', 'zero');
      stats.tailZeroed++;
    }
    console.log(`  [tail] 清零长尾池 ${stats.tailZeroed} 个 (source=zero)`);
  }

  // ─── 汇总 ───
  const backupCount = db.prepare('SELECT COUNT(*) c FROM pool_universe_usd_backup_bad').get().c;
  const sourceCount = db.prepare('SELECT COUNT(*) c FROM pool_usd_price_source').get().c;
  const sourceBreakdown = db.prepare(
    'SELECT volume_src, COUNT(*) c FROM pool_usd_price_source GROUP BY volume_src ORDER BY c DESC'
  ).all();

  // 已处理池的 max(volume_usd)：用于验收"无 1e15+"（只看被写入的池）
  let maxWrittenVolume = null;
  if (writtenAddrs.size > 0) {
    const ph = writtenAddrs.size > 900
      ? Array.from(writtenAddrs).slice(0, 900)
      : Array.from(writtenAddrs);
    const q = db.prepare(
      `SELECT MAX(volume_usd) m FROM pool_universe WHERE chain='bsc' AND canonical_address IN (${ph.map(() => '?').join(',')})`
    );
    // 分批（每批 900 个以内）
    const batches = [];
    const all = Array.from(writtenAddrs);
    for (let i = 0; i < all.length; i += 900) batches.push(all.slice(i, i + 900));
    let mx = -Infinity;
    for (const b of batches) {
      const r = db.prepare(
        `SELECT MAX(volume_usd) m FROM pool_universe WHERE chain='bsc' AND canonical_address IN (${b.map(() => '?').join(',')})`
      ).get(...b);
      if (r.m != null) mx = Math.max(mx, r.m);
    }
    maxWrittenVolume = mx === -Infinity ? null : mx;
  }
  const overallMax = db.prepare("SELECT MAX(volume_usd) m FROM pool_universe WHERE chain='bsc'").get().m;

  console.log('\n' + '-'.repeat(72));
  console.log('📋 试跑/执行汇总');
  console.log(`  Gecko 翻页: ${stats.pages} 页 | 拉取 ${stats.fetched} 池 | 请求错误 ${stats.errors}`);
  console.log(`  匹配到 pool_universe: ${stats.matched} | 修复头部池(tx>=100): ${stats.headFixed}`);
  console.log(`  跳过(Gecko里也是长尾): ${stats.skippedTail} | 未匹配: ${stats.notFound} | 清零长尾: ${stats.tailZeroed}`);
  console.log(`  备份表行数: ${backupCount} | 打标表行数: ${sourceCount}`);
  console.log(`  打标分布: ${JSON.stringify(sourceBreakdown)}`);
  console.log(`  已写入池 max(volume_usd): ${maxWrittenVolume === null ? 'n/a' : maxWrittenVolume}`);
  console.log(`  全表 bsc max(volume_usd): ${overallMax}`);
  console.log('-'.repeat(72));

  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
}

if (require.main === module) {
  const opts = parseArgs(process.argv);
  main(opts).catch((err) => {
    console.error('✗ 异常终止:', err);
    process.exit(1);
  });
}

module.exports = { main, STABLE_PEG, BINANCE_PEG, feeRate, resolveWhitelistPrice };
