#!/usr/bin/env node
// =====================================================================
// pull_candidate_hourly.js — 178 缺池 1h 线补拉 → research.db.pool_hourly
//
// 定位：34 号范围清单的「写脚本 + 落库」落地实现（补拉 178 池 1h 线）。
//       对 layer2_candidates.csv 里 protocol IN (uniswap-v3, uniswap-v4) 的池，
//       减去 pool_hourly 已存在的 (chain, canonical_address) → 剩 178 缺池，
//       按 chain×protocol 分 4 组、逐子图拉 The Graph poolHourDatas 小时级实体，
//       每池拉全历史 1h 线（periodStartUnix 升序翻页），UPSERT 落库 pool_hourly。
//
// 与 pull_candidate_daily.js（模板）的 6 处差异（对应 34 号清单）：
//   ① 实体名 poolDayDatas → poolHourDatas（实测：4 个子图均为复数集合字段，V4 并非单数）
//   ② 时间字段 date → periodStartUnix
//   ③ GraphQL 字段加 liquidity
//   ④ 落库表 pool_daily → pool_hourly，主键 (chain, canonical_address, hour)，加 liquidity/dq_flag 列
//   ⑤ 冻结守卫 DS-main:pool_daily → DS-main:pool_hourly
//   ⑥ 名单来源 pool_universe → layer2_candidates.csv 的 178 缺池清单（4 组 chain×protocol 参数化）
//
// 用法：
//   node scripts/pull_candidate_hourly.js --chain eth --protocol uniswap-v3 \
//     --subgraph-id 5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV
//   node scripts/pull_candidate_hourly.js ... --limit 2      # 冒烟：只处理前 2 池
//   node scripts/pull_candidate_hourly.js ... --reset        # 清断点从头拉
//   node scripts/pull_candidate_hourly.js ... --log-every 20 # 每 20 池打一行进度
//
// 免责：只读 The Graph（POST GraphQL）+ 只读 layer2_candidates.csv + 写 pool_hourly。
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
  return {
    chain: get('chain'),
    protocol: get('protocol'),
    subgraphId: get('subgraph-id'),
    entity: get('entity'),                       // 缺省 poolHourDatas（实测 4 子图均为复数）
    poolsFile: get('pools-file'),                 // 缺省 data/layer2_candidates.csv
    state: get('state') || null,
    log: get('log') || null,
    limit: get('limit') != null ? parseInt(get('limit'), 10) : Infinity,
    reset: has('reset'),
    logEvery: get('log-every') != null ? parseInt(get('log-every'), 10) : 20,
    delayMs: get('delay-ms') != null ? parseInt(get('delay-ms'), 10) : 300,
    help: has('help') || has('-h'),
  };
}

// ─── 路径常量 ───
const KEY_PATH = path.join(__dirname, '..', 'secrets', 'thegraph.key');
const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const DEFAULT_POOLS_FILE = path.join(__dirname, '..', 'data', 'layer2_candidates.csv');
const MAX_RETRIES = 6;              // 单请求退避重试上限
const HARD_FAIL_ABORT = 2;          // 连续 2 次退避耗尽 → 熔断停止
const PAGE = 1000;                  // The Graph 单页上限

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
// BigInt 字符串（liquidity）→ 原样 TEXT，禁止 parseFloat（精度丢失）
function str(v) {
  if (v == null || v === '') return null;
  return String(v);
}
// 负 TVL 拦截（v4 子图派生坏 TVL，2026-08-21 CEO 拍板）+ 天文 TVL 拦截（2026-09-02 P3 返工第11项）：
// 负值物理上不可能；天文值（>=1e10 美元，单池 TVL 超全网总市值，必为子图坏价/污染 token 价派生），
// 一律置 NULL 标记缺失（不置 0、不插值），防止污染下游筛选/回测（g6/g7 的 tvl 过滤）。
const TVL_SANITY_MAX = 1e10; // 单池 TVL 合理性上限：$10B（远超全网 DeFi 峰值，超此必假）
function sanitizeTvlUsd(v) {
  const n = num(v);
  if (n == null) return null;
  if (n < 0) return null;              // 负值：物理不可能
  if (n >= TVL_SANITY_MAX) return null; // 天文值：假 TVL 池（子图坏价/污染价派生）
  return n;
}

// ─── 日志：实时落盘 + 镜像 console ───
let LOG_PATH = null;
function log(line) {
  const out = line + '\n';
  if (LOG_PATH) {
    try { fs.appendFileSync(LOG_PATH, out); } catch (e) { /* 忽略 */ }
  }
  process.stdout.write(out);
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help || !opts.chain || !opts.protocol || !opts.subgraphId) {
    console.log(`
用法: node scripts/pull_candidate_hourly.js [选项]
  --chain <bsc|eth>              链标识
  --protocol <uniswap-v3|uniswap-v4>  协议标识
  --subgraph-id <id>             The Graph 子图 ID
  --entity <name>                集合实体名，缺省 poolHourDatas（4 子图均复数）
  --pools-file <path>            名单 CSV，缺省 data/layer2_candidates.csv
  --state <path>                 断点文件，缺省 data/pull_hourly_{chain}_{protocol}_state.json
  --log <path>                   进度日志，缺省 data/pull_hourly_{chain}_{protocol}.log
  --limit N                      只处理前 N 池（冒烟验证）
  --reset                        清空断点，从头拉
  --log-every N                  每 N 池打一行进度，缺省 20
  --delay-ms N                   池间间隔毫秒，缺省 300
  --help                         帮助
`);
    if (!opts.help) {
      console.error('✗ 缺少必需参数（--chain/--protocol/--subgraph-id）');
      process.exit(2);
    }
    return;
  }

  const CHAIN = opts.chain.toLowerCase();
  const PROTOCOL = opts.protocol.toLowerCase();
  const SUBGRAPH_ID = opts.subgraphId;
  const ENTITY = opts.entity || 'poolHourDatas';   // 实测 4 子图集合字段均为复数
  const POOLS_FILE = opts.poolsFile || DEFAULT_POOLS_FILE;
  const STATE_PATH = opts.state || path.join(__dirname, '..', 'data', `pull_hourly_${CHAIN}_${PROTOCOL}_state.json`);
  LOG_PATH = opts.log || path.join(__dirname, '..', 'data', `pull_hourly_${CHAIN}_${PROTOCOL}.log`);

  // 读密钥
  const rawKey = fs.readFileSync(KEY_PATH, 'utf8').trim();
  if (!rawKey) throw new Error('The Graph key 为空：' + KEY_PATH);
  const ENDPOINT = `https://gateway.thegraph.com/api/${rawKey}/subgraphs/id/${SUBGRAPH_ID}`;

  // ─── 带退避的 GraphQL POST（含铁律熔断计数）───
  const limiter = { hardFails: 0 };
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
        limiter.hardFails = 0;
        return body;
      } catch (e) {
        lastErr = e;
        const status = e.response ? e.response.status : 0;
        const retryable = e.__retryable === true;
        if (retryable || status === 429 || status === 403 || status === 500 || status === 502 || status === 503 || status === 504) {
          if (attempt >= MAX_RETRIES) break;
          const retryAfter = parseInt((e.response && e.response.headers && e.response.headers['retry-after']) || '0', 10);
          const wait = retryAfter > 0 ? retryAfter * 1000 : Math.min(60000, 1000 * Math.pow(2, attempt));
          log(`  [retry] ${status || 'bad-indexers'}, attempt ${attempt + 1}/${MAX_RETRIES + 1}, wait ${Math.round(wait)}ms`);
          await sleep(wait + Math.random() * 400);
          continue;
        }
        throw e;
      }
    }
    limiter.hardFails++;
    log(`  ⚠ 退避耗尽：请求失败（status=${lastErr && lastErr.response ? lastErr.response.status : 'bad-indexers'}），连续失败 ${limiter.hardFails}/${HARD_FAIL_ABORT}`);
    if (limiter.hardFails >= HARD_FAIL_ABORT) {
      throw Object.assign(new Error(`连续 ${HARD_FAIL_ABORT} 次限流打回，触发熔断停止（不盲目重试）`), { __abort: true });
    }
    throw lastErr || new Error('The Graph 请求失败（重试耗尽）');
  }

  // ─── 单池全历史 1h 线查询（periodStartUnix_gt 游标升序翻页，直到拉完）───
  async function fetchPoolHourly(poolAddr) {
    const all = [];
    let cursor = null;
    for (;;) {
      const where = cursor == null ? 'pool: $p' : 'pool: $p, periodStartUnix_gt: $cursor';
      const query = `
        query($p: String!, $cursor: Int) {
          ${ENTITY}(where: { ${where} }, orderBy: periodStartUnix, orderDirection: asc, first: ${PAGE}) {
            id periodStartUnix volumeUSD feesUSD tvlUSD txCount
            close open high low token0Price token1Price liquidity
          }
        }`;
      const body = await graphqlPost(query, { p: poolAddr, cursor });
      const arr = (body && body.data && body.data[ENTITY]) || [];
      if (arr.length === 0) break;
      for (const d of arr) all.push(d);
      if (arr.length < PAGE) break;
      const next = arr[arr.length - 1].periodStartUnix;
      if (next == null || next <= cursor) break; // 防死循环
      cursor = next;
    }
    return all;
  }

  // ─── 建库 + UPSERT ───
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  // ─── 冻结守卫：pool_hourly 处于 freeze 态则中止，避免 DO UPDATE 静默覆盖 ───
  {
    let _frozen = null;
    try { _frozen = db.prepare("SELECT checksum, created_at FROM dataset_version WHERE ds_id = ? AND kind = 'freeze'").get('DS-main:pool_hourly'); } catch (_e) {}
    if (_frozen) {
      console.error('🛑 [freeze-guard] pool_hourly 处于冻结态（DS-main:pool_hourly，checksum=' + String(_frozen.checksum).slice(0, 16) + '…）。禁止 UPSERT/DO UPDATE 静默覆盖冻结数据。请先 node scripts/a7b-unfreeze.js --table pool_hourly 解冻。');
      process.exit(3);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS pool_hourly (
      chain TEXT NOT NULL,
      protocol TEXT NOT NULL,
      canonical_address TEXT NOT NULL,
      hour INTEGER NOT NULL,
      open REAL, high REAL, low REAL, close REAL,
      volume_usd REAL, fees_usd REAL, tvl_usd REAL,
      tx_count INTEGER,
      token0_price REAL, token1_price REAL,
      liquidity TEXT,
      ingested_at INTEGER, dq_flag TEXT,
      PRIMARY KEY (chain, canonical_address, hour)
    );
  `);

  const upsert = db.prepare(`
    INSERT INTO pool_hourly (
      chain, protocol, canonical_address, hour,
      open, high, low, close, volume_usd, fees_usd, tvl_usd,
      tx_count, token0_price, token1_price, liquidity, ingested_at, dq_flag
    ) VALUES (
      @chain, @protocol, @canonical_address, @hour,
      @open, @high, @low, @close, @volume_usd, @fees_usd, @tvl_usd,
      @tx_count, @token0_price, @token1_price, @liquidity, @ingested_at, @dq_flag
    )
    ON CONFLICT(chain, canonical_address, hour) DO UPDATE SET
      protocol = excluded.protocol,
      open = excluded.open,
      high = excluded.high,
      low = excluded.low,
      close = excluded.close,
      volume_usd = excluded.volume_usd,
      fees_usd = excluded.fees_usd,
      tvl_usd = excluded.tvl_usd,
      tx_count = excluded.tx_count,
      token0_price = excluded.token0_price,
      token1_price = excluded.token1_price,
      liquidity = excluded.liquidity,
      ingested_at = excluded.ingested_at,
      dq_flag = excluded.dq_flag
  `);

  // ─── 断点 state ───
  function loadState() {
    try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (e) { return null; }
  }
  function saveState(state) {
    state.updated_at = Math.floor(Date.now() / 1000);
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  }

  let state = opts.reset ? null : loadState();
  if (opts.reset && fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH);

  if (state && state.done) {
    log(`✅ 上次已拉完（pools=${state.pools}, hours_written=${state.hours_written}）。如需重拉请 --reset。`);
    db.close();
    return;
  }

  // ─── 名单来源：layer2_candidates.csv 中该 chain×protocol 的池，减去 pool_hourly 已存在 → 缺池 ───
  function readCsvPools(csvPath, chain, protocol) {
    const txt = fs.readFileSync(csvPath, 'utf8');
    const lines = txt.split(/\r?\n/);
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(',');
      if (parts.length < 3) continue;
      if (parts[0].trim().toLowerCase() === chain && parts[1].trim().toLowerCase() === protocol) {
        out.push(parts[2].trim().toLowerCase());
      }
    }
    return out;
  }

  const csvPools = readCsvPools(POOLS_FILE, CHAIN, PROTOCOL);
  const existingSet = new Set(
    db.prepare('SELECT canonical_address FROM pool_hourly WHERE chain = ? AND protocol = ?')
      .all(CHAIN, PROTOCOL)
      .map((r) => r.canonical_address.toLowerCase())
  );
  const candidateRows = csvPools.filter((a) => !existingSet.has(a)).sort();

  const lastAddress = (state && state.last_address) || null;
  const candidates = candidateRows.filter((a) => !lastAddress || a > lastAddress);

  const total = candidateRows.length;
  const alreadyDone = total - candidates.length;
  let pulled = (state && state.pools) || alreadyDone;
  let hoursWritten = (state && state.hours_written) || 0;
  const startPulled = pulled;
  const t0 = Date.now();
  const ingestedAt = Math.floor(Date.now() / 1000);

  log('='.repeat(72));
  log(`📡 ${CHAIN}/${PROTOCOL} 缺池 1h 线拉取 → research.db.pool_hourly`);
  log(`  chain=${CHAIN}  protocol=${PROTOCOL}  subgraph=${SUBGRAPH_ID}  entity=${ENTITY}`);
  log(`  全历史 | 429 指数退避 | UPSERT 幂等 | 断点续跑 | 熔断阈值=${HARD_FAIL_ABORT}`);
  log(`  CSV 本组池数=${csvPools.length} | pool_hourly 已存在=${csvPools.length - total} | 缺池待拉=${total} | 本次待处理=${candidates.length}`);
  log(`  断点续跑起点: ${lastAddress || '(从头)'}`);
  log('='.repeat(72));

  function fmtDur(s) {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return h > 0 ? `${h}h${m}m${ss}s` : m > 0 ? `${m}m${ss}s` : `${ss}s`;
  }

  function progressLine() {
    const elapsed = (Date.now() - t0) / 1000;
    const parts = [`[pool ${pulled}/${total}] 已拉=${pulled}`];
    if (total > 0) {
      const pct = ((pulled / total) * 100).toFixed(2);
      parts.push(`(${pct}%)`);
      const rate = elapsed > 0 ? (pulled - startPulled) / elapsed : 0;
      const remaining = Math.max(0, total - pulled);
      if (rate > 0 && remaining > 0) {
        const etaSec = (remaining / rate) * 1.3;
        const bj = new Date(Date.now() + etaSec * 1000 + 8 * 3600 * 1000);
        const HH = String(bj.getUTCHours()).padStart(2, '0');
        const MM = String(bj.getUTCMinutes()).padStart(2, '0');
        parts.push(`已用时=${fmtDur(elapsed)}`, `预计剩余=${fmtDur(etaSec)}`, `预计结束=${HH}:${MM}(北京)`);
      } else {
        parts.push(`已用时=${fmtDur(elapsed)}`, `预计剩余=完成`);
      }
    }
    return parts.join(' | ');
  }

  let abort = false;
  for (let i = 0; i < candidates.length; i++) {
    if (pulled - startPulled >= opts.limit && Number.isFinite(opts.limit)) {
      log(`  [limit] 达 --limit=${opts.limit}，本次处理到此为止。`);
      break;
    }
    const addr = candidates[i];
    try {
      const hours = await fetchPoolHourly(addr);
      if (hours.length > 0) {
        const writeTx = db.transaction((rows) => {
          for (const d of rows) {
            upsert.run({
              chain: CHAIN,
              protocol: PROTOCOL,
              canonical_address: addr,
              hour: int(d.periodStartUnix),
              open: num(d.open),
              high: num(d.high),
              low: num(d.low),
              close: num(d.close),
              volume_usd: num(d.volumeUSD),
              fees_usd: num(d.feesUSD),
              tvl_usd: sanitizeTvlUsd(d.tvlUSD),
              tx_count: int(d.txCount),
              token0_price: num(d.token0Price),
              token1_price: num(d.token1Price),
              liquidity: str(d.liquidity),
              ingested_at: ingestedAt,
              dq_flag: null,
            });
          }
        });
        writeTx(hours);
        hoursWritten += hours.length;
      }
      pulled++;
      saveState({
        chain: CHAIN,
        protocol: PROTOCOL,
        subgraph_id: SUBGRAPH_ID,
        entity: ENTITY,
        last_address: addr,
        pools: pulled,
        hours_written: hoursWritten,
        done: false,
      });
      if ((pulled - startPulled) % opts.logEvery === 0 || pulled === total) {
        log(`  ${progressLine()}  最近=${addr}(${hours.length}小时)`);
      }
      await sleep(opts.delayMs);
    } catch (e) {
      if (e.__abort) {
        log(`  🛑 熔断：${e.message}`);
        abort = true;
        break;
      }
      log(`  ⚠ 池 ${addr} 拉取失败（已跳过，下次续跑重试）: ${e.message}`);
      pulled++;
      saveState({
        chain: CHAIN,
        protocol: PROTOCOL,
        subgraph_id: SUBGRAPH_ID,
        entity: ENTITY,
        last_address: addr,
        pools: pulled,
        hours_written: hoursWritten,
        done: false,
      });
      await sleep(opts.delayMs);
    }
  }

  if (!abort && pulled >= total) {
    saveState({ chain: CHAIN, protocol: PROTOCOL, subgraph_id: SUBGRAPH_ID, entity: ENTITY, last_address: state && state.last_address || null, pools: pulled, hours_written: hoursWritten, done: true });
  }

  const tablePools = db.prepare(`SELECT COUNT(DISTINCT canonical_address) c FROM pool_hourly WHERE chain=@c AND protocol=@p`).get({ c: CHAIN, p: PROTOCOL }).c;
  const tableRows = db.prepare(`SELECT COUNT(*) c FROM pool_hourly WHERE chain=@c AND protocol=@p`).get({ c: CHAIN, p: PROTOCOL }).c;

  log('\n' + '-'.repeat(72));
  log(`🏁 结束（${abort ? '熔断停止' : pulled >= total ? '全部处理完' : '达 --limit 上限'}）`);
  log(`  缺池总数=${total} | 本次处理=${pulled - startPulled} | 累计已处理=${pulled}`);
  log(`  本组合 pool_hourly 现有池数=${tablePools} | 1h 行数=${tableRows} | 本次新增小时行=${hoursWritten}`);
  log(`  耗时=${fmtDur((Date.now() - t0) / 1000)}`);
  log('-'.repeat(72));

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

module.exports = { fetchPoolHourly: null };
