#!/usr/bin/env node
// =====================================================================
// pull_universe.js — 通用全量池枚举 → research.db.pool_universe
//
// 定位：双源漏斗 层1 第一步。全量枚举任意 chain×protocol 的 The Graph 子图
//       全部池子，边拉边 UPSERT 落库，供后续 Gecko 富快照判假量。
//
// 由 pull_bsc.js 改造而来：chain/protocol/subgraph/稳定币白名单全部参数化，
// 抗限流四件套（游标翻页 + 429/bad-indexers 指数退避 + UPSERT 幂等 + 断点续跑）
// 原样保留。
//
// 硬性要求实现：
//   ① 双稳定币判断 = 「稳定币地址 Set 简单比对」
//      token0 ∈ 白名单 AND token1 ∈ 白名单 → drop_reason='双稳定币'。
//   ② The Graph 分页 1000/页 + 429/5xx 指数退避（尊重 Retry-After）。
//   ③ 边拉边写库：每页一个事务 UPSERT（ON CONFLICT 幂等）。
//   ④ 断点续跑：state 文件记录 last_id（id_gt 游标），重启续跑不重不漏。
//   ⑤ 进度日志：每 N 页（默认 5）打一行，含已拉池数/百分比/已用时/预计剩余
//      （线性外推 ×1.5 buffer）/预计结束时间（北京 UTC+8 HH:MM）。
//
// 用法：
//   node pull_universe.js --chain bsc --protocol uniswap-v3 \
//     --subgraph-id G5MUbSBM7Nsrm9tH2tGQUiAF4SZDGf2qeo1xPLYjKr7K \
//     --stable-list 0x..,0x.. --count-entity factories
//   node pull_universe.js ... --pages 1       # 试跑 1 页
//   node pull_universe.js ... --reset         # 清空断点从头拉
//   node pull_universe.js ... --log-every 5   # 每 5 页打一次进度
//
// 免责：只读 The Graph（POST GraphQL）+ 写 research.db.pool_universe。
//       不碰 Gecko、不拉历史序列、不删除任何既有行。
// =====================================================================

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 参数解析 ───
function parseArgs(argv) {
  const args = argv.slice(2);
  const get = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const has = (n) => args.includes(`--${n}`);
  const v = get('stable-list');
  const stableList = v ? v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  return {
    chain: get('chain'),
    protocol: get('protocol'),
    subgraphId: get('subgraph-id'),
    stableList,
    countEntity: get('count-entity') || null, // 缺省按 protocol 推断（v4→poolManagers，否则 factories）
    state: get('state') || null,
    log: get('log') || null,
    pages: get('pages') != null ? parseInt(get('pages'), 10) : Infinity,
    pageSize: get('page-size') != null ? parseInt(get('page-size'), 10) : 1000,
    reset: has('reset'),
    logEvery: get('log-every') != null ? parseInt(get('log-every'), 10) : 5,
    help: has('help') || has('-h'),
  };
}

// ─── 路径常量 ───
const KEY_PATH = path.join(__dirname, 'secrets', 'thegraph.key');
const DB_PATH = path.join(__dirname, 'data', 'research.db');
const MAX_RETRIES = 8;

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

// ─── 日志：实时落盘 log 文件 + TTY 时同步 console 镜像 ───
let LOG_PATH = null;
const MIRROR_CONSOLE = true; // 始终镜像 console（nohup 时 stdout 重定向到 /dev/null 避免与落盘日志重复）
function log(line) {
  const out = line + '\n';
  if (LOG_PATH) {
    try { fs.appendFileSync(LOG_PATH, out); } catch (e) { /* 忽略写日志失败 */ }
  }
  if (MIRROR_CONSOLE) process.stdout.write(out);
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help || !opts.chain || !opts.protocol || !opts.subgraphId || !opts.stableList) {
    console.log(`
用法: node pull_universe.js [选项]
  --chain <bsc|eth>            链标识（落库 chain 字段）
  --protocol <uniswap-v3|...>  协议标识（落库 protocol 字段）
  --subgraph-id <id>           The Graph 子图 ID
  --stable-list <0x..,0x..>    稳定币白名单（逗号分隔，地址小写）
  --count-entity <entity>      总数字段实体（缺省按 protocol 推断：v4→poolManagers，否则 factories）
  --state <path>               断点文件（缺省 data/pull_{chain}_{protocol}_state.json）
  --log <path>                 进度日志文件（缺省 data/pull_{chain}_{protocol}.log）
  --pages N                    只拉 N 页（试跑验证），缺省=全量
  --page-size N                每页条数，缺省 1000
  --reset                      清空断点，从头拉
  --log-every N                每 N 页打一次进度，缺省 5
  --help                       帮助
`);
    if (!opts.help && (!opts.chain || !opts.protocol || !opts.subgraphId || !opts.stableList)) {
      console.error('✗ 缺少必需参数（--chain/--protocol/--subgraph-id/--stable-list）');
      process.exit(2);
    }
    return;
  }

  const CHAIN = opts.chain.toLowerCase();
  const PROTOCOL = opts.protocol.toLowerCase();
  const SUBGRAPH_ID = opts.subgraphId;
  const STABLE_WHITELIST = new Set(opts.stableList);
  const COUNT_ENTITY = opts.countEntity || (/v4/.test(PROTOCOL) ? 'poolManagers' : 'factories');
  const PAGE_SIZE = opts.pageSize;
  const STATE_PATH = opts.state || path.join(__dirname, 'data', `pull_${CHAIN}_${PROTOCOL}_state.json`);
  LOG_PATH = opts.log || path.join(__dirname, 'data', `pull_${CHAIN}_${PROTOCOL}.log`);

  // 读密钥
  const rawKey = fs.readFileSync(KEY_PATH, 'utf8').trim();
  if (!rawKey) throw new Error('The Graph key 为空：' + KEY_PATH);
  const ENDPOINT = `https://gateway.thegraph.com/api/${rawKey}/subgraphs/id/${SUBGRAPH_ID}`;

  // ─── 带退避的 GraphQL POST ───
  async function graphqlPost(query, variables) {
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await axios.post(
          ENDPOINT,
          { query, variables: variables || {} },
          { timeout: 60000, headers: { 'Content-Type': 'application/json' } }
        );
        const body = res.data;
        if (body && Array.isArray(body.errors) && body.errors.length > 0) {
          const msg = JSON.stringify(body.errors);
          if (/bad indexers/i.test(msg)) {
            throw Object.assign(new Error('GraphQL error: ' + msg), { __retryable: true });
          }
          throw new Error('GraphQL error: ' + msg);
        }
        return body;
      } catch (e) {
        lastErr = e;
        const status = e.response ? e.response.status : 0;
        const retryable = e.__retryable === true;
        if (retryable || status === 429 || status === 403 || status === 500 || status === 502 || status === 503 || status === 504) {
          const retryAfter = parseInt((e.response && e.response.headers && e.response.headers['retry-after']) || '0', 10);
          const wait = retryAfter > 0 ? retryAfter * 1000 : Math.min(60000, 1000 * Math.pow(2, attempt));
          log(`  [retry] attempt ${attempt + 1}/${MAX_RETRIES + 1} (status=${status || 'bad-indexers'}), wait ${Math.round(wait)}ms`);
          await sleep(wait + Math.random() * 400);
          continue;
        }
        throw e;
      }
    }
    throw lastErr || new Error('The Graph 请求失败（重试耗尽）');
  }

  // ─── 单页拉取（id_gt 游标，可指定每页条数）───
  async function fetchPageWithSize(lastId, first) {
    const whereClause = lastId ? 'where: { id_gt: $lastId }' : '';
    const query = `
      query($lastId: String, $first: Int!) {
        pools(first: $first, ${whereClause}, orderBy: id, orderDirection: asc) {
          id feeTier liquidity sqrtPrice volumeUSD feesUSD totalValueLockedUSD txCount createdAtTimestamp
          token0 { id symbol decimals }
          token1 { id symbol decimals }
        }
      }`;
    const body = await graphqlPost(query, { lastId, first });
    return (body && body.data && body.data.pools) || [];
  }

  // ─── 只查 id 的最小查询（token0/token1 实体缺失时，用于定位坏池 id）───
  async function fetchIdOnly(lastId, first) {
    const whereClause = lastId ? 'where: { id_gt: $lastId }' : '';
    const query = `
      query($lastId: String, $first: Int!) {
        pools(first: $first, ${whereClause}, orderBy: id, orderDirection: asc) { id }
      }`;
    const body = await graphqlPost(query, { lastId, first });
    return (body && body.data && body.data.pools) || [];
  }

  // ─── 判断是否为「null token」GraphQL 错误（token0/token1 关联 Token 实体缺失）───
  function isNullTokenError(e) {
    return !!(e && e.message && /Null value resolved for non-null field/.test(e.message));
  }

  // ─── 坏池黑名单文件（append 一行，去重）───
  const BADPOOLS_PATH = path.join(__dirname, 'data', `pull_${CHAIN}_${PROTOCOL}_badpools.txt`);
  function appendBadPool(id) {
    try {
      let existing = new Set();
      if (fs.existsSync(BADPOOLS_PATH)) {
        existing = new Set(fs.readFileSync(BADPOOLS_PATH, 'utf8').split('\n').map((x) => x.trim()).filter(Boolean));
      }
      if (!existing.has(id)) fs.appendFileSync(BADPOOLS_PATH, id + '\n');
    } catch (e) { /* 忽略写黑名单失败 */ }
  }

  // ─── 带容错的单页拉取：二分减半定位并跳过坏池───
  //     策略：page size 逐步减半（1000→500→250→…），直到减到 1 仍报
  //     null token 错误，则该池即坏池 → 记录 id 并跳过，cursor 前进。
  async function fetchGoodBatch(lastId, startSize) {
    let size = startSize;
    while (size >= 1) {
      try {
        const batch = await fetchPageWithSize(lastId, size);
        return { batch, skipped: null };
      } catch (e) {
        if (!isNullTokenError(e)) throw e;
        if (size === 1) {
          const ids = await fetchIdOnly(lastId, 1);
          if (ids.length === 0) return { batch: [], skipped: null };
          const badId = (ids[0].id || '').toLowerCase();
          appendBadPool(badId);
          log(`  ⚠ 坏池跳过（token0/token1 关联 Token 实体缺失）: ${badId}`);
          return { batch: [], skipped: badId };
        }
        const next = Math.floor(size / 2);
        log(`  [二分] null token 错误：page size ${size} → ${next} 重试（cursor=${lastId || '(头)'}）`);
        size = next;
      }
    }
    return { batch: [], skipped: null };
  }

  // ─── 总数查询（factory.poolCount 或 poolManagers.poolCount）───
  async function fetchTotal() {
    try {
      const query = `query { ${COUNT_ENTITY}(first: 1) { poolCount } }`;
      const body = await graphqlPost(query, {});
      const arr = body && body.data && body.data[COUNT_ENTITY];
      if (arr && arr.length > 0 && arr[0].poolCount != null) {
        const n = parseInt(arr[0].poolCount, 10);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    } catch (e) {
      log(`  ⚠ 总数查询失败（${COUNT_ENTITY}），进度将按「无总数」展示: ${e.message}`);
      return null;
    }
  }

  // ─── 断点 state ───
  function loadState() {
    try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (e) { return null; }
  }
  function saveState(state) {
    state.updated_at = Math.floor(Date.now() / 1000);
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  }

  function isDualStable(token0, token1) {
    return STABLE_WHITELIST.has(token0) && STABLE_WHITELIST.has(token1);
  }

  // ─── 建库 + UPSERT ───
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  // ─── 冻结守卫（P0-2）：pool_universe 处于 freeze 态则中止，避免 DO UPDATE 静默覆盖 ───
  {
    let _frozen = null;
    try { _frozen = db.prepare("SELECT checksum, created_at FROM dataset_version WHERE ds_id = ? AND kind = 'freeze'").get('DS-main:pool_universe'); } catch (_e) {}
    if (_frozen) {
      console.error('🛑 [freeze-guard] pool_universe 处于冻结态（DS-main:pool_universe，checksum=' + _frozen.checksum.slice(0, 16) + '…）。禁止 UPSERT/DO UPDATE 静默覆盖冻结数据。请先 node scripts/a7b-unfreeze.js --table pool_universe 解冻。');
      process.exit(3);
    }
  }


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

  const upsert = db.prepare(`
    INSERT INTO pool_universe (
      chain, canonical_address, protocol, fee_tier, token0, token1,
      token0_symbol, token1_symbol, token0_decimals, token1_decimals,
      volume_usd, fees_usd, tvl_usd,
      tx_count, liquidity, sqrt_price,
      stage, status, drop_reason, created_at_timestamp, ingested_at
    ) VALUES (
      @chain, @canonical_address, @protocol, @fee_tier, @token0, @token1,
      @token0_symbol, @token1_symbol, @token0_decimals, @token1_decimals,
      @volume_usd, @fees_usd, @tvl_usd,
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
      tx_count = excluded.tx_count,
      liquidity = excluded.liquidity,
      sqrt_price = excluded.sqrt_price,
      stage = excluded.stage,
      status = excluded.status,
      drop_reason = excluded.drop_reason,
      created_at_timestamp = excluded.created_at_timestamp,
      ingested_at = excluded.ingested_at
  `);

  // ─── 断点恢复 ───
  let state = opts.reset ? null : loadState();
  if (opts.reset && fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH);

  if (state && state.done) {
    log(`✅ 上次已拉完（pulled=${state.pulled}, dual_stable=${state.dual_stable}）。如需重拉请 --reset。`);
    db.close();
    return;
  }

  const lastId = state && state.last_id ? state.last_id : null;
  const pulled = (state && state.pulled) || 0;
  const dualStableCount = (state && state.dual_stable) || 0;
  const pagesDone = (state && state.pages) || 0;

  // ─── 总数 ───
  const total = await fetchTotal();

  log('='.repeat(70));
  log(`📡 ${CHAIN}/${PROTOCOL} 全量池枚举 → research.db.pool_universe`);
  log(`  chain=${CHAIN}  protocol=${PROTOCOL}  subgraph=${SUBGRAPH_ID}`);
  log(`  分页=${PAGE_SIZE}/页 | 429 指数退避 | UPSERT 幂等 | 断点续跑`);
  log(`  总数实体=${COUNT_ENTITY} | poolCount=${total != null ? total : '(拿不到，按无总数)'}`);
  log(`  稳定币白名单(${STABLE_WHITELIST.size} 个): ${[...STABLE_WHITELIST].join(', ')}`);
  log(`  续跑起点: ${lastId ? lastId : '(从头开始)'} | 已拉 ${pulled} 池 | 已标双稳定币 ${dualStableCount}`);
  log('='.repeat(70));

  const ingestedAt = Math.floor(Date.now() / 1000);
  let cursor = lastId;
  let pageCount = pagesDone;
  let totalPulled = pulled;
  let totalDualStable = dualStableCount;
  let finished = false;
  const startPulled = pulled;

  const beforeRows = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE chain=@c`).get({ c: CHAIN }).c;
  const t0 = Date.now();

  // ─── 进度行格式化 ───
  function progressLine() {
    const elapsed = (Date.now() - t0) / 1000;
    const hh = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60; return h > 0 ? `${h}h${m}m${ss}s` : m > 0 ? `${m}m${ss}s` : `${ss}s`; };
    const parts = [`[page ${pageCount}] 已拉=${totalPulled} 池`];
    if (total != null && total > 0) {
      const pct = ((totalPulled / total) * 100).toFixed(2);
      parts.push(`(${pct}%)`);
      const rate = elapsed > 0 ? (totalPulled - startPulled) / elapsed : 0; // 本运行速率（池/秒）
      const remainingPools = Math.max(0, total - totalPulled);
      if (rate > 0 && remainingPools > 0) {
        const etaSec = (remainingPools / rate) * 1.5; // ×1.5 buffer 覆盖限流退避
        const etaMs = Date.now() + etaSec * 1000;
        const bj = new Date(etaMs + 8 * 3600 * 1000); // 北京 UTC+8
        const HH = String(bj.getUTCHours()).padStart(2, '0');
        const MM = String(bj.getUTCMinutes()).padStart(2, '0');
        parts.push(`已用时=${hh(elapsed)}`, `预计剩余=${hh(etaSec)}`, `预计结束=${HH}:${MM} (北京)`);
      } else {
        parts.push(`已用时=${hh(elapsed)}`, `预计剩余=完成`, `预计结束=已收尾`);
      }
    } else {
      parts.push(`(无总数)`, `已用时=${hh(elapsed)}`);
    }
    return parts.join(' | ');
  }

  while (pageCount < opts.pages) {
    const r = await fetchGoodBatch(cursor, PAGE_SIZE);

    if (r.skipped) {
      // 跳过坏池：cursor 前进到坏池 id，id_gt 会自然跳过它
      cursor = r.skipped;
      continue;
    }

    const batch = r.batch;
    if (batch.length === 0) {
      finished = true;
      break;
    }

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

    cursor = (batch[batch.length - 1].id || '').toLowerCase();
    pageCount++;
    totalPulled += batch.length;
    totalDualStable += pageDualStable;

    saveState({
      chain: CHAIN,
      subgraph_id: SUBGRAPH_ID,
      last_id: cursor,
      pulled: totalPulled,
      dual_stable: totalDualStable,
      pages: pageCount,
      total,
      done: false,
    });

    if (pageCount % opts.logEvery === 0 || batch.length < PAGE_SIZE || pageCount === 1) {
      log(`  ${progressLine()}  cursor=${cursor}`);
    }

    if (batch.length === PAGE_SIZE) await sleep(250);
  }

  if (finished) {
    saveState({ chain: CHAIN, subgraph_id: SUBGRAPH_ID, last_id: cursor, pulled: totalPulled, dual_stable: totalDualStable, pages: pageCount, total, done: true });
  }

  const afterRows = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE chain=@c`).get({ c: CHAIN }).c;
  const kept = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE chain=@c AND status='保留'`).get({ c: CHAIN }).c;
  const dropped = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE chain=@c AND status='剔除' AND drop_reason='双稳定币'`).get({ c: CHAIN }).c;

  log('\n' + '-'.repeat(70));
  log(`🏁 结束（${finished ? '全量拉完' : `达页数上限 ${opts.pages}`}）`);
  log(`  本次净增: ${afterRows - beforeRows} 行 | 全库 ${CHAIN} 池总数: ${afterRows}`);
  log(`  保留: ${kept} | 双稳定币剔除: ${dropped}`);
  log(`  累计拉取: ${totalPulled} | 断点 cursor: ${cursor || '(无)'} | 子图总数: ${total != null ? total : '未知'}`);
  log(`  耗时: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  log('-'.repeat(70));

  db.close();
}

process.on('SIGINT', () => { process.exit(0); });
process.on('SIGTERM', () => { process.exit(0); });

if (require.main === module) {
  const opts = parseArgs(process.argv);
  main(opts).catch((e) => {
    console.error('✗ 拉数异常终止:', e.message);
    if (LOG_PATH) { try { fs.appendFileSync(LOG_PATH, `✗ 拉数异常终止: ${e.message}\n`); } catch (_) {} }
    process.exit(1);
  });
}

module.exports = { fetchPage: null, isDualStable: null, STABLE_WHITELIST: null };
