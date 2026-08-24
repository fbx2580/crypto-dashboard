#!/usr/bin/env node
// =====================================================================
// backfill-bsc-pcs-v3-gecko.js — 272 池（BSC PancakeSwap V3）Gecko 补 180 天日线
//
// 背景：bsc/pancakeswap-v3 子图已死，pool_daily 数据止于 2025-09-28（缺 ~327 天）。
//       Gecko 免费档 OHLCV/day 只回最近 180 天（实测 181 个日桶，2026-02-22→今）。
//       本脚本逐池拉 Gecko 日线，把可补的 ~180 天 volume_usd 写回 pool_daily。
//
// ⚠️ 字段口径（关键，别污染库）：
//   - Gecko volume = USD 成交额 ✅ 对齐 pool_daily.volume_usd → 只写这一列。
//   - Gecko open/high/low/close = base token 的 USD 价 ❌ 与 pool_daily.close
//     （存 token0Price，token1/token0 比值）语义不符，且无 tvl/fees/tx_count。
//   - 因此：只写 volume_usd；open/high/low/close/tvl_usd/fees_usd/token0_price/
//     token1_price/tx_count 一律置 NULL。严禁把 Gecko USD 价写进 close。
//
// 幂等：UPSERT 联合主键 (chain, canonical_address, date)，重跑覆盖 volume_usd 同值。
// 断点：state 文件记录 last_address，重启从 >last_address 续跑不重不漏。
// 熔断：429/403 退避重试，连续 2 次退避耗尽 → 立即停止（不盲目重试）。
//
// 用法：
//   node scripts/backfill-bsc-pcs-v3-gecko.js --limit 3      # 冒烟：只拉前 3 池
//   node scripts/backfill-bsc-pcs-v3-gecko.js --dry-run      # 只打印计划
//   node scripts/backfill-bsc-pcs-v3-gecko.js --reset        # 清断点从头拉
//   node scripts/backfill-bsc-pcs-v3-gecko.js                # 全量（后台 nohup 跑）
// =====================================================================

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'research.db');
const STATE_PATH = path.join(DATA_DIR, 'backfill_bsc_pcs_v3_gecko_state.json');

const CHAIN = 'bsc';
const PROTOCOL = 'pancakeswap-v3';
const GECKO_NETWORK = 'bsc'; // Gecko 网络名
const MAX_RETRIES = 6;        // 单请求退避重试上限
const HARD_FAIL_ABORT = 2;    // 连续 2 次退避耗尽 → 熔断

// ─── 参数解析 ───
function parseArgs(argv) {
  const args = argv.slice(2);
  const get = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
  const has = (n) => args.includes(`--${n}`);
  const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
  return {
    limit: get('limit') != null ? parseInt(get('limit'), 10) : Infinity,
    sleepMs: get('sleep-ms') != null ? parseInt(get('sleep-ms'), 10) : 8500,
    reset: has('reset'),
    dryRun: has('dry-run'),
    state: get('state') || STATE_PATH,
    logEvery: get('log-every') != null ? parseInt(get('log-every'), 10) : 10,
    help: has('help') || has('-h'),
  };
}

function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
function intv(v) {
  if (v == null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

// ─── 日志：实时落盘 + 镜像 console ───
let LOG_PATH = null;
function log(line) {
  const out = line + '\n';
  if (LOG_PATH) { try { fs.appendFileSync(LOG_PATH, out); } catch (e) {} }
  process.stdout.write(out);
}

function fmtDur(s) {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h > 0 ? `${h}h${m}m${ss}s` : m > 0 ? `${m}m${ss}s` : `${ss}s`;
}

// ─── Gecko 单池日线拉取（免费档只回 ~180 天，单页 181 桶 < limit=1000，无需翻页）───
function ohlcvUrl(poolKey) {
  return `https://api.geckoterminal.com/api/v2/networks/${GECKO_NETWORK}/pools/${poolKey}/ohlcv/day`;
}

async function geckoGet(url, params, limiter) {
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.get(url, {
        params,
        timeout: 30000,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      });
      limiter.hardFails = 0; // 成功一次清零连续失败计数
      return res.data;
    } catch (e) {
      lastErr = e;
      const status = e.response ? e.response.status : 0;
      const retryable = status === 429 || status === 403 || status === 502 || status === 503 || status === 504;
      if (retryable) {
        if (attempt >= MAX_RETRIES) break; // 退避耗尽
        const retryAfter = parseInt((e.response && e.response.headers && e.response.headers['retry-after']) || '0', 10);
        const wait = retryAfter > 0 ? retryAfter * 1000 : Math.min(60000, 1000 * Math.pow(2, attempt));
        log(`  [retry] ${status}, attempt ${attempt + 1}/${MAX_RETRIES + 1}, wait ${Math.round(wait)}ms`);
        await sleep(wait + Math.random() * 400);
        continue;
      }
      // 401（免费档越界/需升级）、404（池不存在）等非限流错误：直接抛给上层按池处理
      throw Object.assign(new Error(`${status} ${e.message}`), { __status: status });
    }
  }
  limiter.hardFails++;
  log(`  ⚠ 退避耗尽：status=${lastErr && lastErr.response ? lastErr.response.status : '?'}，连续失败 ${limiter.hardFails}/${HARD_FAIL_ABORT}`);
  if (limiter.hardFails >= HARD_FAIL_ABORT) {
    throw Object.assign(new Error(`连续 ${HARD_FAIL_ABORT} 次限流打回，触发熔断停止`), { __abort: true });
  }
  throw Object.assign(new Error('Gecko 请求失败（重试耗尽）'), { __abort: false });
}

// 拉取单池日线，返回 [{date, volume_usd}]（只保留 volume，其余字段一律 NULL 由写库时显式置 NULL）
async function fetchPoolDailyGecko(poolKey, limiter) {
  const data = await geckoGet(ohlcvUrl(poolKey), { aggregate: '1', limit: '1000' }, limiter);
  const list = (data && data.data && data.data.attributes && data.data.attributes.ohlcv_list) || [];
  const rows = [];
  for (const item of list || []) {
    const ts = intv(item[0]);
    if (ts == null) continue;
    const vol = num(item[5]);
    rows.push({ date: ts, volume_usd: vol });
  }
  // 免费档返回降序（最新在前），按日期升序统一，便于日志/审计
  rows.sort((a, b) => a.date - b.date);
  return rows;
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help) {
    console.log(`
用法: node scripts/backfill-bsc-pcs-v3-gecko.js [选项]
  --limit N       只处理前 N 池（冒烟验证）
  --dry-run       只打印池清单与计划，不拉取、不写库
  --reset         清空断点从头拉
  --sleep-ms N    每池请求间隔毫秒（缺省 8500，~7 req/min）
  --log-every N   每 N 池打一行进度（缺省 10）
  --help          帮助
`);
    return;
  }

  const statePath = opts.state;
  LOG_PATH = path.join(DATA_DIR, 'backfill_bsc_pcs_v3_gecko.log');

  // 读池清单（只读 pool_universe，status='保留'，按地址升序）
  const rdb = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  let candidateRows;
  try {
    candidateRows = rdb.prepare(`
      SELECT canonical_address, token0_symbol, token1_symbol
      FROM pool_universe
      WHERE chain=? AND protocol=? AND status='保留'
      ORDER BY canonical_address ASC
    `).all(CHAIN, PROTOCOL);
  } finally {
    try { rdb.close(); } catch (e) {}
  }

  const total = candidateRows.length;

  log('='.repeat(72));
  log(`📡 BSC PancakeSwap V3 候选池 Gecko 补日线 → research.db.pool_daily`);
  log(`  chain=${CHAIN}  protocol=${PROTOCOL}  network=${GECKO_NETWORK}`);
  log(`  只写 volume_usd（Gecko USD 成交额）；open/high/low/close/tvl/fees/tx_count 一律 NULL`);
  log(`  候选总数=${total} | 每池 1 请求拉 ~180 天 | 间隔=${opts.sleepMs}ms(~${(60000 / Math.max(opts.sleepMs, 1)).toFixed(1)} req/min) | 熔断=${HARD_FAIL_ABORT} 连败`);
  log('='.repeat(72));

  if (opts.dryRun) {
    candidateRows.slice(0, opts.limit === Infinity ? 10 : opts.limit).forEach((r, i) => {
      log(`  [dry-run] ${i + 1}. ${r.canonical_address}  ${r.token0_symbol}/${r.token1_symbol}`);
    });
    if (total > 10 && opts.limit === Infinity) log(`  ... 共 ${total} 池`);
    log(`\n[dry-run] 未拉取、未写库。`);
    return;
  }

  // 断点续跑
  let state = null;
  if (opts.reset && fs.existsSync(statePath)) fs.unlinkSync(statePath);
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (e) { state = null; }

  if (state && state.done) {
    log(`✅ 上次已补完（pools=${state.pools}, days_written=${state.days_written}）。如需重拉请 --reset。`);
    return;
  }

  const lastAddress = (state && state.last_address) || null;
  const todo = candidateRows.filter((r) => !lastAddress || r.canonical_address > lastAddress);
  const alreadyDone = total - todo.length;

  let donePools = (state && state.pools) || alreadyDone;
  let daysWritten = (state && state.days_written) || 0;
  const startDone = donePools;
  const t0 = Date.now();
  const ingestedAt = Math.floor(Date.now() / 1000);

  const saveState = (extra = {}) => {
    const s = {
      chain: CHAIN, protocol: PROTOCOL, network: GECKO_NETWORK,
      last_address: extra.last_address !== undefined ? extra.last_address : (state && state.last_address) || null,
      pools: extra.pools !== undefined ? extra.pools : donePools,
      days_written: extra.days_written !== undefined ? extra.days_written : daysWritten,
      done: extra.done !== undefined ? extra.done : false,
      updated_at: Math.floor(Date.now() / 1000),
    };
    fs.writeFileSync(statePath, JSON.stringify(s, null, 2));
  };

  // 写库连接 + UPSERT
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  // ─── 冻结守卫（P0-2）：pool_daily 处于 freeze 态则中止，避免 DO UPDATE 静默覆盖 ───
  {
    let _frozen = null;
    try { _frozen = db.prepare("SELECT checksum, created_at FROM dataset_version WHERE ds_id = ? AND kind = 'freeze'").get('DS-main:pool_daily'); } catch (_e) {}
    if (_frozen) {
      console.error('🛑 [freeze-guard] pool_daily 处于冻结态（DS-main:pool_daily，checksum=' + _frozen.checksum.slice(0, 16) + '…）。禁止 UPSERT/DO UPDATE 静默覆盖冻结数据。请先 node scripts/a7b-unfreeze.js --table pool_daily 解冻。');
      process.exit(3);
    }
  }


  // 联合主键 (chain, canonical_address, date)；只写 volume_usd，其余显式 NULL。
  // ON CONFLICT 只更新 volume_usd + ingested_at（不动其它字段，避免污染已有行）。
  const upsert = db.prepare(`
    INSERT INTO pool_daily (
      chain, protocol, canonical_address, date,
      volume_usd, fees_usd, tvl_usd, close, open, high, low,
      token0_price, token1_price, tx_count, ingested_at
    ) VALUES (
      @chain, @protocol, @canonical_address, @date,
      @volume_usd, NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, @ingested_at
    )
    ON CONFLICT(chain, canonical_address, date) DO UPDATE SET
      volume_usd = excluded.volume_usd,
      ingested_at = excluded.ingested_at
  `);

  const limiter = { hardFails: 0 };
  let abort = false;

  for (let i = 0; i < todo.length; i++) {
    if (donePools - startDone >= opts.limit && Number.isFinite(opts.limit)) {
      log(`  [limit] 达 --limit=${opts.limit}，本次处理到此为止。`);
      break;
    }
    const pool = todo[i];
    const addr = pool.canonical_address;
    try {
      const rows = await fetchPoolDailyGecko(addr, limiter);
      if (rows.length > 0) {
        const writeTx = db.transaction((rws) => {
          for (const r of rws) {
            upsert.run({
              chain: CHAIN,
              protocol: PROTOCOL,
              canonical_address: addr,
              date: r.date,
              volume_usd: r.volume_usd,
              ingested_at: ingestedAt,
            });
          }
        });
        writeTx(rows);
        daysWritten += rows.length;
      }
      donePools++;
      saveState({ last_address: addr, pools: donePools, days_written: daysWritten, done: false });

      if ((donePools - startDone) % opts.logEvery === 0 || donePools === total) {
        const elapsed = (Date.now() - t0) / 1000;
        const pct = total > 0 ? ((donePools / total) * 100).toFixed(1) : '0';
        const rate = elapsed > 0 ? (donePools - startDone) / elapsed : 0;
        const remaining = Math.max(0, total - donePools);
        const etaSec = rate > 0 && remaining > 0 ? (remaining / rate) * 1.25 : 0;
        const bj = new Date(Date.now() + etaSec * 1000 + 8 * 3600 * 1000);
        const HH = String(bj.getUTCHours()).padStart(2, '0');
        const MM = String(bj.getUTCMinutes()).padStart(2, '0');
        log(`  [pool ${donePools}/${total}] ${pct}% 已用时=${fmtDur(elapsed)} 预计剩余=${etaSec > 0 ? fmtDur(etaSec) : '完成'} 预计结束=${HH}:${MM}(北京)  最近=${addr.slice(0, 10)}…(${rows.length}天)`);
      }
    } catch (e) {
      if (e.__abort) {
        log(`  🛑 熔断：${e.message}`);
        saveState({ last_address: addr, pools: donePools, days_written: daysWritten, done: false });
        abort = true;
        break;
      }
      // 单池失败（404/401/网络）：记录并跳过，不丢断点，下次续跑重试
      log(`  ⚠ 池 ${addr} 拉取失败（跳过，下次续跑重试）: ${e.message}`);
      donePools++;
      saveState({ last_address: addr, pools: donePools, days_written: daysWritten, done: false });
    }
    // 每池间隔限流（成功或失败都 sleep，避免打爆免费档）
    await sleep(opts.sleepMs);
  }

  if (!abort && donePools >= total) {
    saveState({ last_address: (todo.length > 0 ? todo[todo.length - 1].canonical_address : lastAddress), pools: donePools, days_written: daysWritten, done: true });
  }

  const tPools = db.prepare(`SELECT COUNT(DISTINCT canonical_address) c FROM pool_daily WHERE chain=? AND protocol=?`).get(CHAIN, PROTOCOL).c;
  const tRows = db.prepare(`SELECT COUNT(*) c FROM pool_daily WHERE chain=? AND protocol=?`).get(CHAIN, PROTOCOL).c;

  log('\n' + '-'.repeat(72));
  log(`🏁 结束（${abort ? '熔断停止' : donePools >= total ? '全部处理完' : '达 --limit 上限'}）`);
  log(`  候选总数=${total} | 本次处理=${donePools - startDone} | 累计已处理=${donePools}`);
  log(`  本次新增日线=${daysWritten - (state ? state.days_written : 0)} | 累计写入日线=${daysWritten}`);
  log(`  bsc/pancakeswap-v3 pool_daily 现有池数=${tPools} | 行数=${tRows}`);
  log(`  耗时=${fmtDur((Date.now() - t0) / 1000)}`);
  log('-'.repeat(72));

  db.close();
}

if (require.main === module) {
  const opts = parseArgs(process.argv);
  main(opts).catch((e) => {
    console.error('✗ 补数异常终止:', e.message);
    if (LOG_PATH) { try { fs.appendFileSync(LOG_PATH, `✗ 补数异常终止: ${e.message}\n`); } catch (_) {} }
    process.exit(1);
  });
}

module.exports = { fetchPoolDailyGecko, geckoGet };
