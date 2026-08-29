#!/usr/bin/env node
// =====================================================================
// pull_5m_history.js — 559 池 5m K线 全生命周期历史补全 → pool_5m_birdeye.db.pool_5m
//
// 定位：37 号任务「第 1 步（写脚本+试跑）」落地实现。数据源 Birdeye
//       /defi/v3/ohlcv/pair type=5m（小写 m），补全缺口 = [每池补全起点, 现有180天起点]。
//       - eth 补全起点 = 2022-11-18（Birdeye eth 5m 全局保留上限）
//       - bsc 补全起点 = 2023-03-15（Birdeye bsc 5m 上限，且 bsc 池全覆盖到池创建）
//       现有 180 天起点 = 1772244000（2026-02-28 02:00 UTC，实测 pool_5m 全局 MIN(timestamp)）。
//       只写 unix_time < time_to 的蜡烛（严格小于），零重拉、零断档。
//
// 与 pull_candidate_hourly.js 复用同一套框架（429 指数退避 / 断点续跑 / UPSERT 幂等 /
// 连续 2 次熔断自动停 / 实时落盘日志）。差异：数据源从 The Graph 换成 Birdeye REST。
//
// 用法：
//   # 试跑单个指定池（全历史，绕过 CSV，不写 state）
//   node scripts/pull_5m_history.js --chain eth --address 0x1d42064fc4beb5f8aaf85f4617ae8b3b5b8bd801 --track-cu
//   # 正式全量（按 chain 分组，断点续跑）
//   node scripts/pull_5m_history.js --chain eth
//   node scripts/pull_5m_history.js --chain bsc
//   # 冒烟：只处理前 N 池
//   node scripts/pull_5m_history.js --chain eth --limit 2
//   # 清断点从头拉
//   node scripts/pull_5m_history.js --chain eth --reset
//
// 免责：只读 Birdeye（GET）+ 只读 layer2_candidates.csv + 写 pool_5m（UPSERT 幂等）。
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
    chain: get('chain'),                 // eth | bsc（必填）
    address: get('address') || null,     // 试跑单池：指定地址（绕过 CSV/state）
    poolsFile: get('pools-file') || null,
    db: get('db') || null,
    state: get('state') || null,
    log: get('log') || null,
    timeTo: get('time-to') != null ? parseInt(get('time-to'), 10) : TIME_TO_DEFAULT,
    minAgeDays: get('min-age-days') != null ? parseFloat(get('min-age-days')) : 180,
    limit: get('limit') != null ? parseInt(get('limit'), 10) : Infinity,
    reset: has('reset'),
    trackCu: has('track-cu'),
    logEvery: get('log-every') != null ? parseInt(get('log-every'), 10) : 20,
    delayMs: get('delay-ms') != null ? parseInt(get('delay-ms'), 10) : 150,
    help: has('help') || has('-h'),
  };
}

// ─── 常量 ───
const KEY_FILE = '/root/.openclaw/credentials/birdeye.env';
const DEFAULT_POOLS_FILE = path.join(__dirname, '..', 'data', 'layer2_candidates.csv');
const DEFAULT_DB = path.join(__dirname, '..', 'data', 'pool_5m_birdeye.db');
const API = 'https://public-api.birdeye.so/defi/v3/ohlcv/pair';
const CREDITS_API = 'https://public-api.birdeye.so/utils/v1/credits';
const MAX_RETRIES = 6;              // 单请求退避重试上限
const HARD_FAIL_ABORT = 2;          // 连续 2 次退避耗尽 → 熔断停止
const PAGE = 5000;                  // Birdeye V3 单页上限
const TYPE = '5m';                  // 小写 m（大写 5M 报错，见 36 号结论）
const SOURCE = 'birdeye';

// 现有 180 天数据起点（实测 pool_5m 全局 MIN(timestamp)=2026-02-28 02:00 UTC）
const TIME_TO_DEFAULT = 1772244000;

// 各链补全起点（unix 秒）+ Birdeye x-chain 头名
//   实测（36 号）：eth 5m 最早 2022-11-18；bsc 5m 最早 2023-03-15（= 池创建，全覆盖）
const CHAINS = {
  eth: { xChain: 'ethereum', floor: 1668729600 },   // 2022-11-18 00:00:00 UTC
  bsc: { xChain: 'bsc',       floor: 1678838400 },   // 2023-03-15 00:00:00 UTC
};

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
// 负值拦截：价格/成交量物理上不可能为负，置 NULL 标记缺失（不置 0、不插值），防污染下游。
function sanitizeNonNeg(v) {
  const n = num(v);
  if (n != null && n < 0) return null;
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

// ─── 读 Birdeye key ───
function readApiKey() {
  if (process.env.BIRDEYE_API_KEY) return process.env.BIRDEYE_API_KEY.trim();
  const raw = fs.readFileSync(KEY_FILE, 'utf8');
  const m = raw.match(/BIRDEYE_API_KEY\s*=\s*([^\s]+)/);
  if (m) return m[1].trim();
  const bare = raw.trim();
  if (bare) return bare;
  throw new Error('Birdeye key 为空：' + KEY_FILE);
}

// ─── CU 余额查询（--track-cu 用，不带 x-chain 头）───
async function getCredits(apiKey) {
  const res = await axios.get(CREDITS_API, { headers: { 'X-API-KEY': apiKey }, timeout: 30000 });
  const d = res.data && res.data.data;
  if (!d) return null;
  return {
    used: d.usage ? d.usage.total : null,
    remaining: d.remaining ? d.remaining.total : null,
  };
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help || (!opts.chain && !opts.address)) {
    console.log(`
用法: node scripts/pull_5m_history.js [选项]
  --chain <eth|bsc>             链标识（正式全量必填；试跑单池可只给 --address）
  --address <0x...>             试跑单池：指定池地址（绕过 CSV/断点，跑全历史）
  --pools-file <path>           名单 CSV，缺省 data/layer2_candidates.csv
  --db <path>                   落库文件，缺省 data/pool_5m_birdeye.db
  --state <path>                断点文件，缺省 data/pull_5m_history_{chain}_state.json
  --log <path>                  进度日志，缺省 data/pull_5m_history_{chain}.log
  --time-to <unix秒>            补全终点，缺省 1772244000（现有180天起点，2026-02-28 02:00 UTC）
  --min-age-days N              只补池龄>N 天的池（≤180 天无前180天历史），缺省 180
  --limit N                     只处理前 N 池（冒烟验证）
  --reset                       清空断点，从头拉
  --track-cu                    拉取前后各查一次 CU 余额并打印消耗
  --log-every N                 每 N 池打一行进度，缺省 20
  --delay-ms N                  请求间隔毫秒，缺省 150
  --help                        帮助
`);
    if (!opts.help) {
      console.error('✗ 缺少必需参数（--chain 或 --address）');
      process.exit(2);
    }
    return;
  }

  const CHAIN = (opts.chain || '').toLowerCase();
  const cfg = CHAINS[CHAIN];
  if (!cfg) {
    console.error(`✗ 未知 chain "${CHAIN}"（仅支持 eth|bsc）。试跑单池需同时给 --chain。`);
    process.exit(2);
  }
  const X_CHAIN = cfg.xChain;
  const TIME_FROM = cfg.floor;
  const TIME_TO = opts.timeTo;

  const POOLS_FILE = opts.poolsFile || DEFAULT_POOLS_FILE;
  const DB_PATH = opts.db || DEFAULT_DB;
  const STATE_PATH = opts.state || path.join(__dirname, '..', 'data', `pull_5m_history_${CHAIN}_state.json`);
  LOG_PATH = opts.log || path.join(__dirname, '..', 'data', `pull_5m_history_${CHAIN}.log`);

  const API_KEY = readApiKey();
  const ingestedAt = new Date().toISOString();

  // ─── 带退避的 Birdeye GET（含铁律熔断计数）───
  const limiter = { hardFails: 0 };
  async function fetchPage(addr, timeFrom, timeTo) {
    let lastErr = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await axios.get(API, {
          params: { address: addr, type: TYPE, time_from: timeFrom, time_to: timeTo },
          headers: { 'X-API-KEY': API_KEY, 'x-chain': X_CHAIN },
          timeout: 60000,
        });
        const body = res.data;
        if (body && body.success === false) {
          const msg = body.message || '';
          if (/too many requests|rate limit/i.test(msg)) {
            throw Object.assign(new Error('Birdeye rate limit: ' + msg), { status: 429, __retryable: true });
          }
          throw new Error('Birdeye API error: ' + msg);
        }
        limiter.hardFails = 0;
        return (body && body.data && body.data.items) || [];
      } catch (e) {
        lastErr = e;
        const status = e.response ? e.response.status : (e.status || 0);
        const retryable = e.__retryable === true || [429, 403, 500, 502, 503, 504].includes(status);
        if (retryable) {
          if (attempt >= MAX_RETRIES) break;
          const retryAfter = parseInt((e.response && e.response.headers && e.response.headers['retry-after']) || '0', 10);
          const wait = retryAfter > 0 ? retryAfter * 1000 : Math.min(60000, 1000 * Math.pow(2, attempt));
          log(`  [retry] status=${status}, attempt ${attempt + 1}/${MAX_RETRIES + 1}, wait ${Math.round(wait)}ms`);
          await sleep(wait + Math.random() * 300);
          continue;
        }
        throw e;
      }
    }
    limiter.hardFails++;
    const lastStatus = lastErr && (lastErr.response ? lastErr.response.status : (lastErr.status || '?'));
    log(`  ⚠ 退避耗尽：请求失败（status=${lastStatus}），连续失败 ${limiter.hardFails}/${HARD_FAIL_ABORT}`);
    if (limiter.hardFails >= HARD_FAIL_ABORT) {
      throw Object.assign(new Error(`连续 ${HARD_FAIL_ABORT} 次限流打回，触发熔断停止（不盲目重试）`), { __abort: true });
    }
    throw lastErr || new Error('Birdeye 请求失败（重试耗尽）');
  }

  // ─── 单池全历史 5m 查询（time_from 游标升序翻页，直到 time_to）───
  // 只保留 unix_time ∈ [timeFrom, timeTo) 的蜡烛（< timeTo 严格，零重拉已有数据）
  async function fetchPool5mHistory(addr) {
    const all = [];
    let cursor = TIME_FROM;
    for (;;) {
      const items = await fetchPage(addr, cursor, TIME_TO);
      if (items.length === 0) break;
      items.sort((a, b) => (a.unix_time || 0) - (b.unix_time || 0)); // 防御性升序
      for (const it of items) {
        if (it.unix_time == null) continue;
        if (it.unix_time < TIME_FROM) continue;   // 防御：早于补全起点
        if (it.unix_time >= TIME_TO) continue;    // 不重拉现有180天数据（含边界蜡烛）
        all.push(it);
      }
      if (items.length < PAGE) break;             // 不满页 = 已到终点
      const last = items[items.length - 1].unix_time;
      if (last == null || last <= cursor) break;  // 防死循环
      cursor = last + 1;
    }
    return all;
  }

  // ─── 建库 + UPSERT ───
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  // 唯一索引支撑 ON CONFLICT(chain,address,timestamp)。已实测无重复，可安全建。
  db.exec(`
    CREATE TABLE IF NOT EXISTS pool_5m (
      chain TEXT, address TEXT, timestamp INTEGER,
      open REAL, high REAL, low REAL, close REAL,
      volume REAL, v_usd REAL, ingested_at TEXT, source TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_pool_5m_chain_addr_ts ON pool_5m(chain, address, timestamp);
  `);

  const upsert = db.prepare(`
    INSERT INTO pool_5m (chain, address, timestamp, open, high, low, close, volume, v_usd, ingested_at, source)
    VALUES (@chain, @address, @timestamp, @open, @high, @low, @close, @volume, @v_usd, @ingested_at, @source)
    ON CONFLICT(chain, address, timestamp) DO UPDATE SET
      open = excluded.open,
      high = excluded.high,
      low = excluded.low,
      close = excluded.close,
      volume = excluded.volume,
      v_usd = excluded.v_usd,
      ingested_at = excluded.ingested_at,
      source = excluded.source
  `);

  function writeItems(addr, items) {
    let n = 0;
    const writeTx = db.transaction((rows) => {
      for (const it of rows) {
        upsert.run({
          chain: CHAIN,
          address: addr.toLowerCase(),
          timestamp: int(it.unix_time),
          open: sanitizeNonNeg(it.o),
          high: sanitizeNonNeg(it.h),
          low: sanitizeNonNeg(it.l),
          close: sanitizeNonNeg(it.c),
          volume: sanitizeNonNeg(it.v),
          v_usd: sanitizeNonNeg(it.v_usd),
          ingested_at: ingestedAt,
          source: SOURCE,
        });
        n++;
      }
    });
    writeTx(items);
    return n;
  }

  function fmtDur(s) {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return h > 0 ? `${h}h${m}m${ss}s` : m > 0 ? `${m}m${ss}s` : `${ss}s`;
  }

  // ─── 试跑单池模式（--address，绕过 CSV/state）───
  if (opts.address) {
    const addr = opts.address.toLowerCase();
    log('='.repeat(72));
    log(`🔬 试跑单池 5m 历史补全 → pool_5m_birdeye.db.pool_5m`);
    log(`  chain=${CHAIN}(x-chain=${X_CHAIN})  address=${addr}  type=${TYPE}`);
    log(`  time_from=${TIME_FROM}(${new Date(TIME_FROM * 1000).toISOString()})  time_to=${TIME_TO}(${new Date(TIME_TO * 1000).toISOString()})`);
    log('='.repeat(72));

    const cuBefore = opts.trackCu ? await getCredits(API_KEY).catch(() => null) : null;
    const t0 = Date.now();
    const items = await fetchPool5mHistory(addr);
    const written = writeItems(addr, items);
    const cuAfter = opts.trackCu ? await getCredits(API_KEY).catch(() => null) : null;

    const tsList = items.map((it) => it.unix_time).sort((a, b) => a - b);
    const minTs = tsList[0], maxTs = tsList[tsList.length - 1];

    log('-'.repeat(72));
    log(`🏁 试跑结束（address=${addr}）`);
    log(`  拉取根数=${items.length} | 写入=${written} | 最早=${minTs}(${minTs ? new Date(minTs * 1000).toISOString() : '-'}) | 最晚=${maxTs}(${maxTs ? new Date(maxTs * 1000).toISOString() : '-'})`);
    if (cuBefore && cuAfter && cuBefore.remaining != null && cuAfter.remaining != null) {
      log(`  CU：拉前余额=${cuBefore.remaining} → 拉后余额=${cuAfter.remaining} | 本次消耗=${cuBefore.remaining - cuAfter.remaining}`);
    }
    log(`  耗时=${fmtDur((Date.now() - t0) / 1000)}`);
    log('-'.repeat(72));

    db.close();
    return;
  }

  // ─── 正式全量模式（按 chain 遍历 CSV）───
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
    log(`✅ 上次已拉完（pools=${state.pools}, roots_written=${state.roots_written}）。如需重拉请 --reset。`);
    db.close();
    return;
  }

  // ─── 名单：CSV 中本链 + 池龄>minAgeDays 的池（升序，断点游标）───
  function readCsvPools(csvPath, chain, minAgeDays) {
    const txt = fs.readFileSync(csvPath, 'utf8');
    const lines = txt.split(/\r?\n/);
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(',');
      if (parts.length < 4) continue;
      if (parts[0].trim().toLowerCase() !== chain) continue;
      const age = parseFloat(parts[3]);
      if (!Number.isFinite(age) || age <= minAgeDays) continue; // ≤180 天无前180天历史，跳过
      out.push({ address: parts[2].trim().toLowerCase(), age });
    }
    out.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    return out;
  }

  const csvPools = readCsvPools(POOLS_FILE, CHAIN, opts.minAgeDays);
  const lastAddress = (state && state.last_address) || null;
  const candidates = csvPools.filter((p) => !lastAddress || p.address > lastAddress);

  const total = csvPools.length;
  const alreadyDone = total - candidates.length;
  let pulled = (state && state.pools) || alreadyDone;
  let rootsWritten = (state && state.roots_written) || 0;
  const startPulled = pulled;
  const t0 = Date.now();
  const failed = Array.isArray(state && state.failed) ? state.failed : [];

  log('='.repeat(72));
  log(`📡 ${CHAIN} 池 5m 历史补全 → pool_5m_birdeye.db.pool_5m`);
  log(`  chain=${CHAIN}(x-chain=${X_CHAIN})  type=${TYPE}  source=${SOURCE}`);
  log(`  time_from=${TIME_FROM}(${new Date(TIME_FROM * 1000).toISOString()})  time_to=${TIME_TO}(${new Date(TIME_TO * 1000).toISOString()})`);
  log(`  429 指数退避 | UPSERT 幂等 | 断点续跑 | 熔断阈值=${HARD_FAIL_ABORT} | 请求间隔=${opts.delayMs}ms`);
  log(`  CSV 本链池龄>${opts.minAgeDays}天 池数=${total} | 本次待处理=${candidates.length} | 断点起点=${lastAddress || '(从头)'}`);
  log('='.repeat(72));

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
        parts.push(`已用时=${fmtDur(elapsed)}`, `预计剩余=${fmtDur(etaSec)}`);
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
    const p = candidates[i];
    try {
      const items = await fetchPool5mHistory(p.address);
      const written = writeItems(p.address, items);
      rootsWritten += written;
      const tsList = items.map((it) => it.unix_time).sort((a, b) => a - b);
      const minTs = tsList[0];
      pulled++;
      saveState({
        chain: CHAIN, time_from: TIME_FROM, time_to: TIME_TO,
        last_address: p.address, pools: pulled, roots_written: rootsWritten,
        failed, done: false,
      });
      if ((pulled - startPulled) % opts.logEvery === 0 || pulled === total) {
        log(`  ${progressLine()}  最近=${p.address}(age=${p.age.toFixed(1)}d, 拉${items.length}根, 最早=${minTs ? new Date(minTs * 1000).toISOString().slice(0, 10) : '-'})`);
      }
      await sleep(opts.delayMs);
    } catch (e) {
      if (e.__abort) {
        log(`  🛑 熔断：${e.message}`);
        abort = true;
        break;
      }
      log(`  ⚠ 池 ${p.address} 拉取失败（已跳过，下次续跑重试）: ${e.message}`);
      failed.push(p.address);
      pulled++;
      saveState({
        chain: CHAIN, time_from: TIME_FROM, time_to: TIME_TO,
        last_address: p.address, pools: pulled, roots_written: rootsWritten,
        failed, done: false,
      });
      await sleep(opts.delayMs);
    }
  }

  if (!abort && pulled >= total) {
    saveState({ chain: CHAIN, time_from: TIME_FROM, time_to: TIME_TO, last_address: lastAddress || null, pools: pulled, roots_written: rootsWritten, failed, done: true });
  }

  const tablePools = db.prepare(`SELECT COUNT(DISTINCT address) c FROM pool_5m WHERE chain=@c`).get({ c: CHAIN }).c;
  const tableRows = db.prepare(`SELECT COUNT(*) c FROM pool_5m WHERE chain=@c`).get({ c: CHAIN }).c;

  log('\n' + '-'.repeat(72));
  log(`🏁 结束（${abort ? '熔断停止' : pulled >= total ? '全部处理完' : '达 --limit 上限'}）`);
  log(`  本链待补池数=${total} | 本次处理=${pulled - startPulled} | 累计已处理=${pulled} | 失败跳过=${failed.length}`);
  log(`  pool_5m 现有本链池数=${tablePools} | 5m 行数=${tableRows} | 本次新增根数=${rootsWritten}`);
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
