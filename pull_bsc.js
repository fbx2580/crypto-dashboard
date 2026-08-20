#!/usr/bin/env node
// =====================================================================
// pull_bsc.js — BSC 单链全量池枚举 → research.db.pool_universe
//
// 定位：双源漏斗 层1 第一步。全量枚举 The Graph PancakeSwap V3 (BSC)
//       全部池子，边拉边 UPSERT 落库，供后续 Gecko 富快照判假量。
//
// 硬性要求实现：
//   ① 双稳定币判断 = 「稳定币地址 Set 简单比对」
//      token0 ∈ 白名单 AND token1 ∈ 白名单 → 标记剔除（drop_reason='双稳定币'），
//      不做任何复杂逻辑。
//   ② The Graph 分页 1000/页 + 429/5xx 指数退避（尊重 Retry-After）。
//   ③ 边拉边写库：每页一个事务 UPSERT（ON CONFLICT 幂等）。
//   ④ 断点续跑：data/pull_bsc_state.json 记录已拉 cursor（last_id），
//      重启后 id_gt 续跑，不重不漏。
//
// 方案1（2026-08-20）：子图 derivedUSD 虚高（1e9~1e13）导致 volume_usd/
//   tvl_usd/fees_usd 为坏价。新增 6 个「原始 token 量」字段（子图已除 decimals，
//   值为正确数量）：volumeToken0/1、totalValueLockedToken0/1、collectedFeesToken0/1。
//   落库为 volume_token0/1、tvl_token0/1、fees_token0/1（TEXT 保精度）。
//   旧 volume_usd/tvl_usd/fees_usd 坏价列【保留不动】，只加列不删列。
//
// 用法：
//   node pull_bsc.js                  # 全量拉（默认，直到拉空）
//   node pull_bsc.js --pages 1        # 只拉 1 页（试跑验证）
//   node pull_bsc.js --reset          # 清空断点，从头拉
//   node pull_bsc.js --log-every 10   # 每 10 页打印一次进度
//
// 免责：只读 The Graph（POST GraphQL）+ 写 research.db.pool_universe。
//       不碰 Gecko、不拉历史序列、不删除任何既有行。
// =====================================================================

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

// ─── 常量 ───
const CHAIN = 'bsc';
const PROTOCOL = 'pancakeswap-v3';
const SUBGRAPH_ID = 'Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ';
const KEY_PATH = path.join(__dirname, 'secrets', 'thegraph.key');
const DB_PATH = path.join(__dirname, 'data', 'research.db');
const STATE_PATH = path.join(__dirname, 'data', 'pull_bsc_state.json');
const PAGE_SIZE = 1000;
const MAX_RETRIES = 8;

// 稳定币白名单（BSC，地址统一小写）。简单 Set 比对，禁止复杂逻辑。
const STABLE_WHITELIST = new Set([
  '0x55d398326f99059ff775485246999027b3197955', // USDT (BEP-20)
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC (Binance-Peg)
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
  '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409', // FDUSD
  '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', // DAI
  '0x14016e85a25aeb13065688cafb43044c2ef86784', // TUSD
]);

// 6 个原始 token 量字段（方案1）：子图已除 decimals，TEXT 原样保精度
const RAW_TOKEN_COLS = [
  ['volume_token0', 'TEXT'],
  ['volume_token1', 'TEXT'],
  ['tvl_token0', 'TEXT'],
  ['tvl_token1', 'TEXT'],
  ['fees_token0', 'TEXT'],
  ['fees_token1', 'TEXT'],
];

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
    pages: get('pages') != null ? parseInt(get('pages'), 10) : Infinity,
    reset: has('reset'),
    logEvery: get('log-every') != null ? parseInt(get('log-every'), 10) : 1,
    help: has('help') || has('-h'),
  };
}

// ─── 密钥 / endpoint ───
function readKey() {
  const raw = fs.readFileSync(KEY_PATH, 'utf8').trim();
  if (!raw) throw new Error('The Graph key 为空：' + KEY_PATH);
  return raw;
}
const KEY = readKey();
const ENDPOINT = `https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${SUBGRAPH_ID}`;

// ─── GraphQL 单页拉取 + 429/5xx 指数退避 ───
async function fetchPage(lastId) {
  // 首页无 cursor：省略 where，避免 id_gt:null 被 subgraph 拒绝
  const whereClause = lastId ? 'where: { id_gt: $lastId }' : '';
  const query = `
    query($lastId: String, $first: Int!) {
      pools(first: $first, ${whereClause}, orderBy: id, orderDirection: asc) {
        id feeTier liquidity sqrtPrice volumeUSD feesUSD totalValueLockedUSD txCount createdAtTimestamp
        volumeToken0 volumeToken1 totalValueLockedToken0 totalValueLockedToken1 collectedFeesToken0 collectedFeesToken1
        token0 { id symbol decimals }
        token1 { id symbol decimals }
      }
    }`;

  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.post(
        ENDPOINT,
        { query, variables: { lastId, first: PAGE_SIZE } },
        { timeout: 60000, headers: { 'Content-Type': 'application/json' } }
      );
      const body = res.data;
      if (body && Array.isArray(body.errors) && body.errors.length > 0) {
        const msg = JSON.stringify(body.errors);
        // bad indexers：The Graph 网关瞬时故障，可退避重试
        if (/bad indexers/i.test(msg)) {
          throw Object.assign(new Error('GraphQL error: ' + msg), { __retryable: true });
        }
        // 其它 GraphQL 错误（语法/参数/不支持）：非重试，立刻抛，避免空烧重试
        throw new Error('GraphQL error: ' + msg);
      }
      return (body && body.data && body.data.pools) || [];
    } catch (e) {
      lastErr = e;
      const status = e.response ? e.response.status : 0;
      const retryable = e.__retryable === true;
      // 429 / 5xx / 403 网关限流 / bad indexers → 指数退避 + 尊重 Retry-After
      if (retryable || status === 429 || status === 403 || status === 500 || status === 502 || status === 503 || status === 504) {
        const retryAfter = parseInt((e.response && e.response.headers && e.response.headers['retry-after']) || '0', 10);
        const wait = retryAfter > 0
          ? retryAfter * 1000
          : Math.min(60000, 1000 * Math.pow(2, attempt));
        process.stderr.write(`  [retry] attempt ${attempt + 1}/${MAX_RETRIES + 1} (status=${status || 'bad-indexers'}), wait ${Math.round(wait)}ms\n`);
        await sleep(wait + Math.random() * 400);
        continue;
      }
      // 非重试错误：立刻抛
      throw e;
    }
  }
  throw lastErr || new Error('The Graph 请求失败（重试耗尽）');
}

// ─── 数值归一化 ───
function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
function int(v) {
  if (v == null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}
function str(v) {
  if (v == null || v === '') return null;
  return String(v);
}

// ─── 断点 state ───
function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}
function saveState(state) {
  state.updated_at = Math.floor(Date.now() / 1000);
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// ─── 双稳定币判断（核心：Set 简单比对） ───
function isDualStable(token0, token1) {
  return STABLE_WHITELIST.has(token0) && STABLE_WHITELIST.has(token1);
}

// ─── 幂等补列：6 个原始 token 量字段（TEXT 保精度） ───
function ensureRawTokenColumns(db) {
  const existing = new Set(
    db.prepare(`PRAGMA table_info(pool_universe)`).all().map((c) => c.name)
  );
  const added = [];
  for (const [col, type] of RAW_TOKEN_COLS) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE pool_universe ADD COLUMN ${col} ${type}`);
      added.push(col);
    }
  }
  if (added.length > 0) {
    console.log(`  [ALTER TABLE] pool_universe 新增列: ${added.join(', ')}`);
    recordRawTokenSchema(db, added);
  } else {
    console.log(`  [ALTER TABLE] 6 个原始量列均已存在，无需新增`);
  }
  return added;
}

function recordRawTokenSchema(db, addedCols) {
  const appliedAt = Math.floor(Date.now() / 1000);
  const exists = db.prepare(
    `SELECT COUNT(*) AS c FROM schema_version
     WHERE table_name='pool_universe' AND schema_ver='4' AND change_type='add_column'`
  ).get().c;
  if (exists > 0) {
    console.log('  [schema_version] pool_universe v4 add_column 已记录，跳过重复写入');
    return;
  }
  const ddl = addedCols.map((c) => `ALTER TABLE pool_universe ADD COLUMN ${c} TEXT`).join(';\n');
  const snapshot = {
    schema_ver: '4',
    scope: '方案1：pool_universe 增加 6 个原始 token 量字段（子图 volumeToken0/1、totalValueLockedToken0/1、collectedFeesToken0/1，已除 decimals）',
    db: DB_PATH,
    ddl,
  };
  db.prepare(
    `INSERT INTO schema_version
       (table_name, schema_ver, prev_ver, change_type, change_detail, ddl_snapshot, applied_at, applied_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'pool_universe',
    '4',
    '3',
    'add_column',
    `方案1：pool_universe 新增原始量字段 ${addedCols.join(', ')}（TEXT，替代坏价 derivedUSD 的判断依据；旧 volume_usd/tvl_usd/fees_usd 保留）`,
    JSON.stringify(snapshot, null, 2),
    appliedAt,
    'pull_bsc'
  );
  console.log(`  [schema_version] pool_universe :: v4 add_column (${addedCols.join(', ')}) ✓`);
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help) {
    console.log(`
用法: node pull_bsc.js [选项]
  --pages N        只拉 N 页（试跑验证），缺省=全量
  --reset          清空断点，从头拉
  --log-every N    每 N 页打印一次进度，缺省 1
  --help           帮助
`);
    return;
  }

  // 建库连接 + 预编译 UPSERT（幂等）
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  // 幂等建表（表已存在则跳过；字段与 18 号数据契约对齐 + 方案1 6 原始量列）
  db.exec(`
    CREATE TABLE IF NOT EXISTS pool_universe (
      chain TEXT NOT NULL,
      canonical_address TEXT NOT NULL,
      protocol TEXT NOT NULL,
      fee_tier TEXT,
      token0 TEXT,
      token1 TEXT,
      token0_symbol TEXT,
      token1_symbol TEXT,
      token0_decimals INTEGER,
      token1_decimals INTEGER,
      volume_usd REAL,
      fees_usd REAL,
      tvl_usd REAL,
      volume_token0 TEXT,
      volume_token1 TEXT,
      tvl_token0 TEXT,
      tvl_token1 TEXT,
      fees_token0 TEXT,
      fees_token1 TEXT,
      tx_count INTEGER,
      liquidity TEXT,
      sqrt_price TEXT,
      stage INTEGER,
      status TEXT,
      drop_reason TEXT,
      created_at_timestamp INTEGER,
      ingested_at INTEGER,
      PRIMARY KEY (chain, canonical_address)
    );
  `);

  // 已有表补 6 列（幂等，只加列不删列）
  ensureRawTokenColumns(db);

  const upsert = db.prepare(`
    INSERT INTO pool_universe (
      chain, canonical_address, protocol, fee_tier, token0, token1,
      token0_symbol, token1_symbol, token0_decimals, token1_decimals,
      volume_usd, fees_usd, tvl_usd,
      volume_token0, volume_token1, tvl_token0, tvl_token1, fees_token0, fees_token1,
      tx_count, liquidity, sqrt_price,
      stage, status, drop_reason, created_at_timestamp, ingested_at
    ) VALUES (
      @chain, @canonical_address, @protocol, @fee_tier, @token0, @token1,
      @token0_symbol, @token1_symbol, @token0_decimals, @token1_decimals,
      @volume_usd, @fees_usd, @tvl_usd,
      @volume_token0, @volume_token1, @tvl_token0, @tvl_token1, @fees_token0, @fees_token1,
      @tx_count, @liquidity, @sqrt_price,
      @stage, @status, @drop_reason, @created_at_timestamp, @ingested_at
    )
    ON CONFLICT(chain, canonical_address) DO UPDATE SET
      protocol = excluded.protocol,
      fee_tier = excluded.fee_tier,
      token0 = excluded.token0,
      token1 = excluded.token1,
      token0_symbol = excluded.token0_symbol,
      token1_symbol = excluded.token1_symbol,
      token0_decimals = excluded.token0_decimals,
      token1_decimals = excluded.token1_decimals,
      volume_usd = excluded.volume_usd,
      fees_usd = excluded.fees_usd,
      tvl_usd = excluded.tvl_usd,
      volume_token0 = excluded.volume_token0,
      volume_token1 = excluded.volume_token1,
      tvl_token0 = excluded.tvl_token0,
      tvl_token1 = excluded.tvl_token1,
      fees_token0 = excluded.fees_token0,
      fees_token1 = excluded.fees_token1,
      tx_count = excluded.tx_count,
      liquidity = excluded.liquidity,
      sqrt_price = excluded.sqrt_price,
      stage = excluded.stage,
      status = excluded.status,
      drop_reason = excluded.drop_reason,
      created_at_timestamp = excluded.created_at_timestamp,
      ingested_at = excluded.ingested_at
  `);

  // 断点恢复
  let state = opts.reset ? null : loadState();
  if (opts.reset && fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH);

  if (state && state.done) {
    console.log(`✅ 上次已拉完（pulled=${state.pulled}, dual_stable=${state.dual_stable}）。如需重拉请 --reset。`);
    db.close();
    return;
  }

  const lastId = state && state.last_id ? state.last_id : null;
  const pulled = (state && state.pulled) || 0;
  const dualStableCount = (state && state.dual_stable) || 0;
  const pagesDone = (state && state.pages) || 0;

  console.log('='.repeat(70));
  console.log(`📡 BSC 全量池枚举 → research.db.pool_universe`);
  console.log(`  chain=${CHAIN}  protocol=${PROTOCOL}  subgraph=${SUBGRAPH_ID}`);
  console.log(`  分页=${PAGE_SIZE}/页 | 429 指数退避 | UPSERT 幂等 | 断点续跑`);
  console.log(`  方案1：新增 6 原始 token 量字段（volume/tvl/fees Token0+Token1，TEXT）`);
  console.log(`  稳定币白名单(${STABLE_WHITELIST.size} 个): ${[...STABLE_WHITELIST].join(', ')}`);
  console.log(`  续跑起点: ${lastId ? lastId : '(从头开始)'} | 已拉 ${pulled} 池 | 已标双稳定币 ${dualStableCount}`);
  console.log('='.repeat(70));

  const ingestedAt = Math.floor(Date.now() / 1000);
  let cursor = lastId;
  let pageCount = pagesDone;
  let totalPulled = pulled;
  let totalDualStable = dualStableCount;
  let finished = false;

  const beforeRows = db.prepare("SELECT COUNT(*) c FROM pool_universe WHERE chain='bsc'").get().c;
  const t0 = Date.now();

  while (pageCount < opts.pages) {
    const batch = await fetchPage(cursor);

    if (batch.length === 0) {
      finished = true;
      break;
    }

    // 边拉边写：单页一个事务
    let pageDualStable = 0;
    const writeTx = db.transaction((rows) => {
      for (const p of rows) {
        const t0id = (p.token0 && p.token0.id) || '';
        const t1id = (p.token1 && p.token1.id) || '';
        const dual = isDualStable(t0id.toLowerCase(), t1id.toLowerCase());
        if (dual) pageDualStable++;

        upsert.run({
          chain: CHAIN,
          canonical_address: (p.id || '').toLowerCase(),
          protocol: PROTOCOL,
          fee_tier: str(p.feeTier),
          token0: t0id.toLowerCase(),
          token1: t1id.toLowerCase(),
          token0_symbol: str(p.token0 && p.token0.symbol),
          token1_symbol: str(p.token1 && p.token1.symbol),
          token0_decimals: int(p.token0 && p.token0.decimals),
          token1_decimals: int(p.token1 && p.token1.decimals),
          volume_usd: num(p.volumeUSD),
          fees_usd: num(p.feesUSD),
          tvl_usd: num(p.totalValueLockedUSD),
          volume_token0: str(p.volumeToken0),
          volume_token1: str(p.volumeToken1),
          tvl_token0: str(p.totalValueLockedToken0),
          tvl_token1: str(p.totalValueLockedToken1),
          fees_token0: str(p.collectedFeesToken0),
          fees_token1: str(p.collectedFeesToken1),
          tx_count: int(p.txCount),
          liquidity: str(p.liquidity),
          sqrt_price: str(p.sqrtPrice),
          stage: 1,
          status: dual ? '剔除' : '保留',
          drop_reason: dual ? '双稳定币' : null,
          created_at_timestamp: int(p.createdAtTimestamp),
          ingested_at: ingestedAt,
        });
      }
    });
    writeTx(batch);

    // 推进 cursor（本页最后一个 id，严格 id_gt 保证不重不漏）
    cursor = (batch[batch.length - 1].id || '').toLowerCase();
    pageCount++;
    totalPulled += batch.length;
    totalDualStable += pageDualStable;

    // 每页都落断点
    saveState({
      chain: CHAIN,
      subgraph_id: SUBGRAPH_ID,
      last_id: cursor,
      pulled: totalPulled,
      dual_stable: totalDualStable,
      pages: pageCount,
      done: false,
    });

    if (pageCount % opts.logEvery === 0 || batch.length < PAGE_SIZE) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `  [page ${pageCount}] pulled=${totalPulled} (+${batch.length}) dual_stable=${totalDualStable} (+${pageDualStable}) cursor=${cursor} elapsed=${elapsed}s`
      );
    }

    // 页间轻微间隔，降低触发网关限流概率
    if (batch.length === PAGE_SIZE) await sleep(250);
  }

  // 收尾：标记完成
  if (finished) {
    saveState({ chain: CHAIN, subgraph_id: SUBGRAPH_ID, last_id: cursor, pulled: totalPulled, dual_stable: totalDualStable, pages: pageCount, done: true });
  }

  const afterRows = db.prepare("SELECT COUNT(*) c FROM pool_universe WHERE chain='bsc'").get().c;
  const kept = db.prepare("SELECT COUNT(*) c FROM pool_universe WHERE chain='bsc' AND status='保留'").get().c;
  const dropped = db.prepare("SELECT COUNT(*) c FROM pool_universe WHERE chain='bsc' AND status='剔除' AND drop_reason='双稳定币'").get().c;

  console.log('\n' + '-'.repeat(70));
  console.log(`🏁 结束（${finished ? '全量拉完' : `达页数上限 ${opts.pages}`}）`);
  console.log(`  本次净增: ${afterRows - beforeRows} 行 | 全库 BSC 池总数: ${afterRows}`);
  console.log(`  保留: ${kept} | 双稳定币剔除: ${dropped}`);
  console.log(`  累计拉取: ${totalPulled} | 断点 cursor: ${cursor || '(无)'}`);
  console.log(`  耗时: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log('-'.repeat(70));

  db.close();
}

// 优雅退出：SIGINT/SIGTERM 时当前页断点已在每页后落盘，直接退出即可
process.on('SIGINT', () => { process.exit(0); });
process.on('SIGTERM', () => { process.exit(0); });

if (require.main === module) {
  const opts = parseArgs(process.argv);
  main(opts).catch((e) => {
    console.error('✗ 拉数异常终止:', e.message);
    process.exit(1);
  });
}

module.exports = { fetchPage, isDualStable, STABLE_WHITELIST };
