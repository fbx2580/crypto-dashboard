#!/usr/bin/env node
// =====================================================================
// fix_layer1_boundary.js — P2-B 层1 边界补救
//
// 定位：层1 结构过滤「第一刀」之后的边界补救。只动坏账池，不重拉全量、不重筛全库。
//
// 只处理两类脏 tvl_usd：
//   (a) tvl_usd < 0            （子图价格换算 bug 的负值，4468 个）
//   (b) tvl_usd = 0 且 volume>0（零值但有成交额，6 个）
//   合计 4474 个（其中 2 个已被 fix-pool-usd-v2 打标 gecko，跳过补查，仍参与重新判定）。
//
// 三件事：
//   STEP 1  清掉 13 个「tvl>=1e12 且 status=保留」的天文数字垃圾币
//           → status='剔除', drop_reason='tvl_overflow'（不物理删行）
//   STEP 2  补查 4472 个脏池真实锁仓价（Gecko 逐链 multi 批量接口）
//           → reserve_in_usd 抄回 tvl_usd，打标 pool_usd_price_source
//   STEP 3  按原门槛重新判定这 4474 个池：
//           tvl>=50000 AND volume>=1000 AND 非双稳定币 → '保留'
//           否则 '剔除'（drop_reason = tvl_dust / volume_zero / dual_stable）
//
// 关键实现（沿用 fix-pool-usd-v2.js 的 Gecko multi 批量 + 幂等 + 断点续跑）：
//   - 逐链批量：GET /api/v2/networks/{bsc|eth}/pools/multi/{30地址}
//   - 限流：请求间隔 2s（Gecko 免费档 ~30 req/min 上限）
//   - 断点续跑：跳过已打标 source 的池（LEFT JOIN 过滤）
//   - 假流动性：reserve_in_usd >= 1e12 视为蜜罐假流动性，记 0（防捞回垃圾池）
//
// 用法：
//   node scripts/fix_layer1_boundary.js                 # 全量（后台跑）
//   node scripts/fix_layer1_boundary.js --dry-run       # 只拉不写（演练/校验）
//   node scripts/fix_layer1_boundary.js --limit 100     # 试跑：只补查前 100 个脏池
//   node scripts/fix_layer1_boundary.js --step1-only    # 只做 STEP1（13 垃圾币清理）
//   node scripts/fix_layer1_boundary.js --help
// =====================================================================

const path = require('path');
const fs = require('fs');
const axios = require('axios');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const CHAINS = ['bsc', 'eth'];
const BATCH_SIZE = 30;
const REQUEST_INTERVAL_MS = 8000; // Gecko 免费档真实上限 ~10/min（P2-B3 结论），8s 间隔基本无 429
const MAX_RETRIES = 6;
const HTTP_TIMEOUT_MS = 30000;
const TVL_SANITY_MAX = 1e12; // 天文数字上限（与 fix-pool-usd-v2 一致）
const TVL_DUST = 50000;      // 层1 门槛
const VOL_ZERO = 1000;       // 层1 门槛

// 稳定币白名单（逐链，lower 比对，与 filter_layer1_structure.js 一致）
const STABLE = {
  bsc: [
    '0x55d398326f99059ff775485246999027b3197955', // USDT
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC
    '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
    '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409', // FDUSD
    '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', // DAI
    '0x14016e85a25aeb13065688cafb43044c2ef86784', // TUSD
  ],
  eth: [
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
  ],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const args = argv.slice(2);
  const get = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const has = (n) => args.includes(`--${n}`);
  const limitRaw = get('limit');
  const limit = limitRaw != null ? parseInt(limitRaw, 10) : null;
  return {
    limit: limit != null && Number.isFinite(limit) && limit > 0 ? limit : null,
    dryRun: has('dry-run'),
    step1Only: has('step1-only'),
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
        headers: { 'User-Agent': 'crypto-dashboard-fix/2.0' },
      });
      return res;
    } catch (err) {
      lastErr = err;
      const status = err.response ? err.response.status : 0;
      const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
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
      throw err;
    }
  }
  throw lastErr || new Error('gecko 请求失败（重试耗尽）');
}

function toNum(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// ─── 建打标表（幂等，schema 与 fix-pool-usd-v2 一致）───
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

// ─── 双稳定币判定（token0 且 token1 都在本链白名单）───
function isDualStable(chain, token0, token1) {
  const w = STABLE[chain];
  if (!w) return false;
  const s = new Set(w);
  return s.has((token0 || '').toLowerCase()) && s.has((token1 || '').toLowerCase());
}

// ─── 层1 重新判定规则（与 filter_layer1_structure.js 一致，优先级从上到下）───
function rejudge(chain, token0, token1, tvl, volume) {
  if (tvl == null || tvl < TVL_DUST) return { status: '剔除', reason: 'tvl_dust' };
  if (volume == null || volume < VOL_ZERO) return { status: '剔除', reason: 'volume_zero' };
  if (isDualStable(chain, token0, token1)) return { status: '剔除', reason: 'dual_stable' };
  return { status: '保留', reason: null };
}

// ─── 主流程 ───
async function main(opts) {
  if (opts.help) {
    console.log(`
用法: node scripts/fix_layer1_boundary.js [选项]
  （无参数）      全量：STEP1 清 13 垃圾币 + STEP2 补查 4474 脏池 + STEP3 重新判定
  --limit N       试跑：只补查前 N 个脏池（STEP1 仍执行）
  --dry-run       只拉取计算，不写库（STEP1/2/3 均不落库，仅打印预期）
  --step1-only    只做 STEP1（13 垃圾币清理）
  --help          帮助
`);
    return;
  }

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  ensureTables(db);

  const now = () => Math.floor(Date.now() / 1000);

  // ════════════════════════════════════════════════════════════════
  // STEP 0：读取目标集合（负值 + 零值有量）
  // ════════════════════════════════════════════════════════════════
  // 目标集合（幂等）：负值 + 零值有量 + 已由本脚本打过标的池（volume_src IS NULL）。
  // 首次运行靠「负值/零值有量」命中；重跑时 tvl 已修正，靠「volume_src IS NULL」标签识别，避免漏重判。
  const targetRows = db.prepare(`
    SELECT DISTINCT p.chain, p.canonical_address, p.protocol, p.fee_tier, p.token0, p.token1,
           p.volume_usd, p.fees_usd, p.tvl_usd, p.tx_count, p.status, p.drop_reason
    FROM pool_universe p
    LEFT JOIN pool_usd_price_source s ON s.chain = p.chain AND s.canonical_address = p.canonical_address
    WHERE (p.tvl_usd < 0) OR (p.tvl_usd = 0 AND p.volume_usd > 0)
       OR (s.canonical_address IS NOT NULL AND s.volume_src IS NULL)
    ORDER BY p.chain, p.canonical_address
  `).all();

  const alreadyTagged = db.prepare(`
    SELECT chain, canonical_address, tvl_src FROM pool_usd_price_source
  `).all();
  const taggedSet = new Set(alreadyTagged.map((r) => `${r.chain}|${r.canonical_address.toLowerCase()}`));

  const toFetch = targetRows.filter((r) => !taggedSet.has(`${r.chain}|${r.canonical_address.toLowerCase()}`));

  console.log('='.repeat(72));
  console.log('🔧 fix_layer1_boundary — P2-B 层1 边界补救');
  console.log(`  DB=${DB_PATH}`);
  console.log(`  目标脏池总数(负值+零值有量): ${targetRows.length}`);
  console.log(`  其中已打标(跳过补查,仍重新判定): ${targetRows.length - toFetch.length}`);
  console.log(`  本轮补查: ${toFetch.length} 个池`);
  console.log(`  模式: ${opts.dryRun ? 'DRY-RUN(不写库)' : 'WRITE'}`);
  console.log('='.repeat(72));

  // ════════════════════════════════════════════════════════════════
  // STEP 1：清掉 13 个天文数字 tvl(>=1e12) 且 status=保留 的垃圾币
  // ════════════════════════════════════════════════════════════════
  console.log('\n── STEP 1: 清 13 个天文数字垃圾币 ──');
  const junk = db.prepare(`
    SELECT chain, canonical_address, protocol, tvl_usd, volume_usd, token0_symbol, token1_symbol
    FROM pool_universe WHERE tvl_usd >= 1e12 AND status='保留' ORDER BY tvl_usd DESC
  `).all();
  console.log(`  待清理(tvl>=1e12 且 保留): ${junk.length} 个`);
  for (const j of junk) {
    console.log(`    - ${j.chain} | ${j.protocol} | ${j.token0_symbol}/${j.token1_symbol} | tvl=${j.tvl_usd}`);
  }
  if (!opts.dryRun) {
    const info = db.prepare(`
      UPDATE pool_universe SET status='剔除', drop_reason='tvl_overflow'
      WHERE tvl_usd >= 1e12 AND status='保留'
    `).run();
    console.log(`  ✅ 已清理 ${info.changes} 行 → status='剔除', drop_reason='tvl_overflow'`);
  } else {
    console.log('  [dry-run] 未写库（将清理上述行）');
  }

  if (opts.step1Only) {
    const stat = db.prepare(`
      SELECT status, COUNT(*) c FROM pool_universe GROUP BY status
    `).all();
    console.log('\n  当前三分类:');
    for (const s of stat) console.log(`    ${s.status}: ${s.c}`);
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    return;
  }

  // ════════════════════════════════════════════════════════════════
  // STEP 2：补查脏池真实锁仓价（Gecko 逐链 multi 批量）
  // ════════════════════════════════════════════════════════════════
  console.log('\n── STEP 2: 补查脏池真实锁仓价 ──');

  const rows = opts.limit ? toFetch.slice(0, opts.limit) : toFetch;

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
      volume_src = COALESCE(excluded.volume_src, pool_usd_price_source.volume_src),
      tvl_src = excluded.tvl_src,
      fees_src = COALESCE(excluded.fees_src, pool_usd_price_source.fees_src),
      fixed_at = excluded.fixed_at
  `);
  const updateTvl = db.prepare(
    'UPDATE pool_universe SET tvl_usd = ? WHERE chain = ? AND canonical_address = ?'
  );

  // 写一个池：备份原值 → 更新 tvl → 打标
  const writeOne = db.transaction((row, newTvl, tvlSrc) => {
    if (!opts.dryRun) {
      backupStmt.run(row.chain, row.canonical_address, row.volume_usd, row.fees_usd, row.tvl_usd, now());
      updateTvl.run(newTvl, row.chain, row.canonical_address);
      tagStmt.run({
        chain: row.chain,
        canonical_address: row.canonical_address,
        volume_src: null, // 本任务只修 tvl，不动 volume
        tvl_src: tvlSrc,
        fees_src: null,
        fixed_at: now(),
      });
    }
  });

  const stats = {
    requests: 0, fetched: 0,
    fixed: 0,     // Gecko 返回有效 reserve（真价抄回）
    fake: 0,      // reserve >= 1e12 假流动性（记 0）
    noReserve: 0, // Gecko 返回池但 reserve 为 null（记 0）
    missing: 0,   // Gecko 未收录（记 0）
    errors: 0,    // 批量请求失败
  };

  // 按 chain 分组，逐链处理
  const byChain = new Map();
  for (const r of rows) {
    if (!byChain.has(r.chain)) byChain.set(r.chain, []);
    byChain.get(r.chain).push(r);
  }

  let processed = 0;
  for (const chain of CHAINS) {
    const chainRows = byChain.get(chain);
    if (!chainRows || chainRows.length === 0) continue;

    const chainUrl = `https://api.geckoterminal.com/api/v2/networks/${chain}/pools/multi/`;
    console.log(`  [${chain}] 补查 ${chainRows.length} 个池`);

    for (let i = 0; i < chainRows.length; i += BATCH_SIZE) {
      const batch = chainRows.slice(i, i + BATCH_SIZE);
      const addrList = batch.map((r) => r.canonical_address).join(',');

      let res;
      try {
        res = await geckoGet(chainUrl + addrList);
      } catch (err) {
        const status = err.response ? err.response.status : 0;
        stats.errors++;
        process.stderr.write(
          `  ✗ [${chain}] 批[${Math.floor(i / BATCH_SIZE) + 1}] 拉取失败 (status=${status}): ${err.message}\n`
        );
        await sleep(REQUEST_INTERVAL_MS);
        continue;
      }
      stats.requests++;

      const data = (res.data && res.data.data) || [];
      stats.fetched += data.length;

      // 建立 本批返回池 的 address → reserve 映射
      const found = new Map();
      for (const pool of data) {
        const a = pool.attributes || {};
        const addr = String(a.address || '').toLowerCase();
        if (!addr) continue;
        found.set(addr, toNum(a.reserve_in_usd));
      }

      for (const row of batch) {
        const addr = row.canonical_address.toLowerCase();
        if (found.has(addr)) {
          const reserve = found.get(addr);
          if (reserve != null && reserve >= TVL_SANITY_MAX) {
            // 假流动性：记 0（防捞回垃圾池）
            writeOne(row, 0, 'gecko');
            stats.fake++;
          } else if (reserve == null) {
            // Gecko 有池但无 reserve 数据：记 0
            writeOne(row, 0, 'gecko');
            stats.noReserve++;
          } else if (reserve < 0) {
            // 防御：负 reserve 记 0
            writeOne(row, 0, 'gecko');
            stats.noReserve++;
          } else {
            // 真价抄回
            writeOne(row, reserve, 'gecko');
            stats.fixed++;
          }
        } else {
          // Gecko 未收录：记 0 + 打标 missing
          writeOne(row, 0, 'missing');
          stats.missing++;
        }
      }

      processed += batch.length;
      console.log(
        `  [${chain}] ${Math.min(processed, rows.length)}/${rows.length} 请求${stats.requests} 拉回${data.length} 真价${stats.fixed} 假流动性${stats.fake} 无reserve${stats.noReserve} 未收录${stats.missing}`
      );

      if (i + BATCH_SIZE < chainRows.length) await sleep(REQUEST_INTERVAL_MS);
    }
  }

  // ════════════════════════════════════════════════════════════════
  // STEP 3：重新判定（按原门槛捞回真池）
  // ════════════════════════════════════════════════════════════════
  console.log('\n── STEP 3: 重新判定 ──');

  // 重新判定范围：全部目标脏池（含已打标跳过补查的 2 个）。
  // 直接复用 STEP 0 捕获的 targetRows（身份键 chain+canonical_address 不变），
  // 重新判定 SQL 会从 pool_universe 读「补查后」的最新 tvl/volume。
  const finalTarget = targetRows;

  // 用 temp 表做重新判定（显式 SQL，可独立复核）
  db.exec(`DROP TABLE IF EXISTS _boundary_rejudge`);
  db.exec(`CREATE TEMP TABLE _boundary_rejudge (chain TEXT, canonical_address TEXT, PRIMARY KEY(chain, canonical_address))`);
  const insTmp = db.prepare(`INSERT INTO _boundary_rejudge (chain, canonical_address) VALUES (?, ?)`);
  const insTmpTx = db.transaction((rows) => { for (const r of rows) insTmp.run(r.chain, r.canonical_address); });
  insTmpTx(finalTarget);

  const sqlList = (arr) => arr.map((a) => `'${a.toLowerCase()}'`).join(',');
  const dualStableCond = `( (p.chain='bsc' AND LOWER(COALESCE(p.token0,'')) IN (${sqlList(STABLE.bsc)}) AND LOWER(COALESCE(p.token1,'')) IN (${sqlList(STABLE.bsc)})) OR (p.chain='eth' AND LOWER(COALESCE(p.token0,'')) IN (${sqlList(STABLE.eth)}) AND LOWER(COALESCE(p.token1,'')) IN (${sqlList(STABLE.eth)})) )`;

  const rejudgeSql = `
    UPDATE pool_universe AS p SET
      status = CASE
        WHEN tvl_usd < ${TVL_DUST} THEN '剔除'
        WHEN volume_usd < ${VOL_ZERO} THEN '剔除'
        WHEN ${dualStableCond} THEN '剔除'
        ELSE '保留'
      END,
      drop_reason = CASE
        WHEN tvl_usd < ${TVL_DUST} THEN 'tvl_dust'
        WHEN volume_usd < ${VOL_ZERO} THEN 'volume_zero'
        WHEN ${dualStableCond} THEN 'dual_stable'
        ELSE NULL
      END
    WHERE EXISTS (
      SELECT 1 FROM _boundary_rejudge t
      WHERE t.chain = p.chain AND t.canonical_address = p.canonical_address
    )
  `;

  // 先算预期（dry-run 打印）
  const preview = db.prepare(`
    SELECT
      SUM(CASE WHEN tvl_usd < ${TVL_DUST} THEN 1 ELSE 0 END) AS tvl_dust,
      SUM(CASE WHEN tvl_usd >= ${TVL_DUST} AND volume_usd < ${VOL_ZERO} THEN 1 ELSE 0 END) AS vol_zero,
      SUM(CASE WHEN tvl_usd >= ${TVL_DUST} AND volume_usd >= ${VOL_ZERO} AND ${dualStableCond} THEN 1 ELSE 0 END) AS dual_stable,
      SUM(CASE WHEN tvl_usd >= ${TVL_DUST} AND volume_usd >= ${VOL_ZERO} AND NOT ${dualStableCond} THEN 1 ELSE 0 END) AS recovered
    FROM pool_universe p
    WHERE EXISTS (SELECT 1 FROM _boundary_rejudge t WHERE t.chain = p.chain AND t.canonical_address = p.canonical_address)
  `).get();

  console.log(`  重新判定范围: ${finalTarget.length} 个池`);
  console.log(`  预期 → 捞回(保留): ${preview.recovered} | tvl_dust: ${preview.tvl_dust} | volume_zero: ${preview.vol_zero} | dual_stable: ${preview.dual_stable}`);

  if (!opts.dryRun) {
    const info = db.prepare(rejudgeSql).run();
    console.log(`  ✅ 重新判定完成，受影响 ${info.changes} 行`);
    const recoveredNow = db.prepare(`
      SELECT COUNT(*) c FROM pool_universe p
      WHERE p.status='保留' AND EXISTS (
        SELECT 1 FROM _boundary_rejudge t WHERE t.chain=p.chain AND t.canonical_address=p.canonical_address
      )
    `).get().c;
    console.log(`  🎯 捞回真池(status=保留): ${recoveredNow} 个`);
  } else {
    console.log('  [dry-run] 未写库（将按上述预期重新判定）');
  }

  // ════════════════════════════════════════════════════════════════
  // 汇总
  // ════════════════════════════════════════════════════════════════
  console.log('\n' + '-'.repeat(72));
  console.log('📋 汇总');
  console.log(`  STEP2 补查: 请求${stats.requests} | 拉回池数${stats.fetched} | 请求失败${stats.errors}`);
  console.log(`    Gecko 真价抄回: ${stats.fixed}`);
  console.log(`    Gecko 假流动性(记0): ${stats.fake}`);
  console.log(`    Gecko 无reserve(记0): ${stats.noReserve}`);
  console.log(`    Gecko 未收录(记0): ${stats.missing}`);
  console.log(`    Gecko 成功(真价+假流动性+无reserve): ${stats.fixed + stats.fake + stats.noReserve}`);
  console.log(`    Gecko 失败(未收录+请求失败): ${stats.missing + stats.errors}`);

  const tagTotal = db.prepare('SELECT COUNT(*) c FROM pool_usd_price_source').get().c;
  const tagGecko = db.prepare(`SELECT COUNT(*) c FROM pool_usd_price_source WHERE tvl_src='gecko'`).get().c;
  const tagMissing = db.prepare(`SELECT COUNT(*) c FROM pool_usd_price_source WHERE tvl_src='missing'`).get().c;
  console.log(`  打标表 pool_usd_price_source 总行数: ${tagTotal} (tvl_src=gecko: ${tagGecko}, missing: ${tagMissing})`);

  const finalStat = db.prepare(`SELECT status, COUNT(*) c FROM pool_universe GROUP BY status`).all();
  console.log('  最终三分类:');
  let total = 0;
  for (const s of finalStat) { console.log(`    ${s.status}: ${s.c}`); total += s.c; }
  console.log(`    合计: ${total} (应=486394)`);

  // 校验：不物理删行
  const afterTotal = db.prepare('SELECT COUNT(*) c FROM pool_universe').get().c;
  console.log(`  [校验] pool_universe 行数: ${afterTotal} (应=486394, ${afterTotal === 486394 ? '✅ 未物理删行' : '❌ 行数变了'})`);

  // 校验：无残留天文数字保留池
  const junkLeft = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd >= 1e12 AND status='保留'`).get().c;
  console.log(`  [校验] tvl>=1e12 且保留 残留: ${junkLeft} (${junkLeft === 0 ? '✅ 已清零' : '❌ 仍有残留'})`);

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

module.exports = { main, rejudge, isDualStable };
