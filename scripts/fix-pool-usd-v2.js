#!/usr/bin/env node
// =====================================================================
// fix-pool-usd-v2.js — P2-B2-2 抄 Gecko 真价（干净版）
//
// 只做一件事：给 pool_universe 里 chain='bsc' AND tx_count>=100 的头部池
//   （共 13,722 个），把 GeckoTerminal 已算好的美元数直接抄回来。
//
// 已砍掉（v1 的废逻辑）：白名单钉价、币安现货、tail 清零 —— 全部删除。
//
// 数据来源与字段（照方案，不锚定稳定币 / 不盯主流币价）：
//   attributes.volume_usd.h24    → 写 pool_universe.volume_usd  （24h 成交美元）
//   attributes.reserve_in_usd    → 写 pool_universe.tvl_usd     （当前锁仓美元）
//   fees_usd 自己算：volume_usd(抄回后) × (CAST(fee_tier AS REAL)/1e6)
//                     fee_tier 为 TEXT（"500"=0.05%）
//
// 关键实现差异（相对 v1 的列表翻页）：
//   Gecko 免费档的 dex 列表接口 /pools?page=N 实际每页只回 20 条、且翻到
//   第 ~11 页就 401（结果窗口 ~400 条），根本够不到 13,722 个池。
//   故改用【DB 驱动 + Gecko 逐池批量接口】：
//     GET /api/v2/networks/bsc/pools/multi/{addr1,addr2,...}  （每批 30 地址）
//   13,722 ÷ 30 ≈ 458 次请求，按 ~30 req/min（间隔 2s，Gecko 免费档限流上限）≈ 15 分钟跑完全量。
//
// 幂等 / 断点续跑：
//   备份 → pool_universe_usd_backup_bad（INSERT OR IGNORE，首次抓原坏价）
//   打标 → pool_usd_price_source（UPSERT，source='gecko'）
//   续跑 → 跳过已打标 source='gecko' 的池（用 LEFT JOIN 过滤），可反复执行。
//
// 用法：
//   node scripts/fix-pool-usd-v2.js              # 全量（后台跑）
//   node scripts/fix-pool-usd-v2.js --limit 100  # 试跑：只处理前 100 个池
//   node scripts/fix-pool-usd-v2.js --dry-run    # 只拉不写（演练/校验）
//   node scripts/fix-pool-usd-v2.js --help
// =====================================================================

const path = require('path');
const fs = require('fs');
const axios = require('axios');
const Database = require('better-sqlite3');

const CHAIN = 'bsc';
const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const GECKO_MULTI_URL = `https://api.geckoterminal.com/api/v2/networks/${CHAIN}/pools/multi/`;

// Gecko multi 接口单次最多 30 个地址
const BATCH_SIZE = 30;
// 限流：GeckoTerminal 免费档 ~30 req/min → 请求间隔 2s（上限，勿再降避免 429）
const REQUEST_INTERVAL_MS = 2000;
const MAX_RETRIES = 6;
const HTTP_TIMEOUT_MS = 30000;
// 漏池留痕：Gecko multi 对未收录地址会静默忽略，把每批没回来的地址追加记到这里
const MISSING_LOG_PATH = path.join(__dirname, 'missing_pools.txt');
// tvl 合理性上限：超过此值视为蜜罐假流动性（Gecko reserve_in_usd 原样抄会引入天文数）
const TVL_SANITY_MAX = 1e12;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 参数解析 ───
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
      throw err;
    }
  }
  throw lastErr || new Error('gecko 请求失败（重试耗尽）');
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

// ─── 建备份表 / 打标表（幂等，schema 与 v1 一致）───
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
用法: node scripts/fix-pool-usd-v2.js [选项]
  （无参数）      全量：处理所有 chain='bsc' AND tx_count>=100 且未打标 gecko 的头部池
  --limit N       试跑：只处理前 N 个（按 tx_count 降序，优先修最脏的池）
  --dry-run       只拉取计算，不写库（演练/校验）
  --help          帮助
`);
    return;
  }

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  ensureTables(db);

  const now = () => Math.floor(Date.now() / 1000);

  // ── 读取待处理头部池（跳过已打标 source='gecko'，支持断点续跑）──
  const headRows = db.prepare(`
    SELECT p.canonical_address, p.fee_tier, p.volume_usd, p.fees_usd, p.tvl_usd, p.tx_count, p.drop_reason
    FROM pool_universe p
    LEFT JOIN pool_usd_price_source s
      ON s.chain = p.chain
     AND s.canonical_address = p.canonical_address
    WHERE p.chain = ?
      AND p.tx_count >= 100
      AND s.canonical_address IS NULL
    ORDER BY p.tx_count DESC
  `).all(CHAIN);

  const totalHead = db.prepare(
    'SELECT COUNT(*) c FROM pool_universe WHERE chain = ? AND tx_count >= 100'
  ).get(CHAIN).c;
  const alreadyDone = db.prepare(
    `SELECT COUNT(*) c FROM pool_universe p
     JOIN pool_usd_price_source s ON s.chain = p.chain AND s.canonical_address = p.canonical_address
     WHERE p.chain = ? AND p.tx_count >= 100`
  ).get(CHAIN).c;

  const rows = opts.limit ? headRows.slice(0, opts.limit) : headRows;
  if (rows.length === 0) {
    console.log('✅ 没有待处理的头部池（可能已全部打标 gecko）。');
    db.close();
    return;
  }

  // fee_tier 映射
  const feeByAddr = new Map(rows.map((r) => [r.canonical_address.toLowerCase(), r.fee_tier]));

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
  const updateRow = db.prepare(
    'UPDATE pool_universe SET volume_usd = ?, fees_usd = ?, tvl_usd = ?, drop_reason = ? WHERE chain = ? AND canonical_address = ?'
  );

  const zeroMissingRow = db.prepare(
    'UPDATE pool_universe SET volume_usd = 0, fees_usd = 0, tvl_usd = 0, drop_reason = ? WHERE chain = ? AND canonical_address = ?'
  );

  const writeOne = db.transaction((addr, volume, tvl, fees, oldVolume, oldFees, oldTvl, dropReason) => {
    if (!opts.dryRun) {
      backupStmt.run(CHAIN, addr, oldVolume, oldFees, oldTvl, now());
      updateRow.run(volume, fees, tvl, dropReason, CHAIN, addr);
      tagStmt.run({
        chain: CHAIN,
        canonical_address: addr,
        volume_src: 'gecko',
        tvl_src: 'gecko',
        fees_src: 'gecko',
        fixed_at: now(),
      });
    }
  });

  // 缺失池（Gecko 未收录）：显式清零三字段 + 打标，堵「只留痕不写库」漏网根因
  const writeMissing = db.transaction((addr) => {
    if (!opts.dryRun) {
      zeroMissingRow.run('Gecko未收录', CHAIN, addr);
      tagStmt.run({
        chain: CHAIN,
        canonical_address: addr,
        volume_src: 'missing',
        tvl_src: 'missing',
        fees_src: 'missing',
        fixed_at: now(),
      });
    }
  });

  const stats = { requests: 0, fetched: 0, written: 0, missing: 0, zeroedMissing: 0, errors: 0 };
  const writtenAddrs = new Set();

  console.log('='.repeat(72));
  console.log('🔧 fix-pool-usd-v2 — P2-B2-2 抄 Gecko 真价（干净版）');
  console.log(`  DB=${DB_PATH}`);
  console.log(`  头部池(tx_count>=100) 总数: ${totalHead} | 已打标(任意来源): ${alreadyDone}`);
  console.log(`  本轮处理: ${rows.length} 个池（按 tx_count 降序）`);
  console.log(`  模式: ${opts.dryRun ? 'DRY-RUN(不写库)' : 'WRITE'}`);
  console.log('='.repeat(72));

  // 分批（每批 BATCH_SIZE 个地址）
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const addrList = batch.map((r) => r.canonical_address).join(',');

    let res;
    try {
      res = await geckoGet(GECKO_MULTI_URL + addrList);
    } catch (err) {
      const status = err.response ? err.response.status : 0;
      stats.errors++;
      process.stderr.write(
        `  ✗ 批[${Math.floor(i / BATCH_SIZE) + 1}] 拉取失败 (status=${status}): ${err.message}\n`
      );
      await sleep(REQUEST_INTERVAL_MS);
      continue;
    }
    stats.requests++;

    const data = (res.data && res.data.data) || [];
    stats.fetched += data.length;

    const found = new Set();
    for (const pool of data) {
      const a = pool.attributes || {};
      const addr = String(a.address || '').toLowerCase();
      if (!addr || !feeByAddr.has(addr)) continue;
      found.add(addr);

      const volume = toNum(a.volume_usd && a.volume_usd.h24) ?? 0;
      const tvlRaw = toNum(a.reserve_in_usd) ?? 0;
      // tvl 合理性校验：> TVL_SANITY_MAX 视为蜜罐假流动性，记 0 并打标 drop_reason
      const tvlIsFake = tvlRaw > TVL_SANITY_MAX;
      const tvl = tvlIsFake ? 0 : tvlRaw;
      const fee = feeRate(feeByAddr.get(addr));
      const fees = volume * fee;

      // 找到该池在本轮 rows 里的原值（用于备份）
      const r = rows.find((x) => x.canonical_address.toLowerCase() === addr);
      if (!r) continue;

      const dropReason = tvlIsFake ? '假流动性' : (r.drop_reason || '');
      writeOne(addr, volume, tvl, fees, r.volume_usd, r.fees_usd, r.tvl_usd, dropReason);
      writtenAddrs.add(addr);
      stats.written++;
    }

    // 本批中 Gecko 没回但我们在等它的池（404/无数据）→ 显式清零三字段 + 打标（堵漏网根因）
    const missingAddrs = batch
      .filter((r) => !found.has(r.canonical_address.toLowerCase()))
      .map((r) => r.canonical_address);
    const missCount = missingAddrs.length;
    stats.missing += missCount;

    if (missingAddrs.length > 0) {
      for (const addr of missingAddrs) {
        writeMissing(addr);
        if (!opts.dryRun) stats.zeroedMissing++;
      }
      // 静默漏池留痕：把没回来的地址追加写文件，避免漏池不知情
      const ts = now();
      const lines = missingAddrs.map((a) => `${ts}\t${a}`).join('\n') + '\n';
      fs.appendFileSync(MISSING_LOG_PATH, lines, 'utf8');
    }

    const done = i + batch.length;
    console.log(
      `  [${Math.min(done, rows.length)}/${rows.length}] 请求${stats.requests} 拉回${data.length} 写${stats.written} 缺${missCount}`
    );

    if (i + BATCH_SIZE < rows.length) await sleep(REQUEST_INTERVAL_MS);
  }

  // ─── 汇总 ───
  const backupCount = db.prepare('SELECT COUNT(*) c FROM pool_universe_usd_backup_bad').get().c;
  const sourceCount = db.prepare('SELECT COUNT(*) c FROM pool_usd_price_source').get().c;

  const maxOfField = (field) => {
    if (!opts.dryRun && writtenAddrs.size > 0) {
      const all = Array.from(writtenAddrs);
      let mx = -Infinity;
      for (let i = 0; i < all.length; i += 900) {
        const b = all.slice(i, i + 900);
        const r = db.prepare(
          `SELECT MAX(${field}) m FROM pool_universe WHERE chain='bsc' AND canonical_address IN (${b.map(() => '?').join(',')})`
        ).get(...b);
        if (r.m != null) mx = Math.max(mx, r.m);
      }
      return mx === -Infinity ? null : mx;
    }
    return null;
  };
  const maxWrittenVolume = maxOfField('volume_usd');
  const maxWrittenTvl = maxOfField('tvl_usd');
  const overallMax = db.prepare("SELECT MAX(volume_usd) m FROM pool_universe WHERE chain='bsc'").get().m;
  const overallMaxTvl = db.prepare("SELECT MAX(tvl_usd) m FROM pool_universe WHERE chain='bsc'").get().m;

  console.log('\n' + '-'.repeat(72));
  console.log('📋 汇总');
  console.log(`  Gecko 请求: ${stats.requests} | 拉回池数: ${stats.fetched} | 请求错误: ${stats.errors}`);
  console.log(`  本轮写入: ${stats.written} | Gecko 缺数据(跳过): ${stats.missing}`);
  if (stats.missing > 0) {
    console.log(`  漏池留痕: ${stats.missing} 个未收录地址已追加 → ${MISSING_LOG_PATH}`);
  }
  console.log(`  备份表总行数: ${backupCount} | 打标表总行数: ${sourceCount}`);
  console.log(`  本轮写入池 max(volume_usd): ${maxWrittenVolume === null ? 'n/a(dry-run)' : maxWrittenVolume}`);
  console.log(`  全表 bsc max(volume_usd): ${overallMax}`);
  console.log(`  本轮写入池 max(tvl_usd): ${maxWrittenTvl === null ? 'n/a(dry-run)' : maxWrittenTvl}`);
  console.log(`  全表 bsc max(tvl_usd): ${overallMaxTvl}`);
  if (maxWrittenVolume != null && maxWrittenVolume >= 1e15) {
    console.log('  ⚠ 仍存在 volume 1e15+ 坏值，需检查！');
  } else if (maxWrittenVolume != null) {
    console.log('  ✅ 本轮写入池 volume 无 1e15+ 天文数字');
  }
  if (maxWrittenTvl != null && maxWrittenTvl >= TVL_SANITY_MAX) {
    console.log(`  ⚠ 仍存在 tvl >= ${TVL_SANITY_MAX} 假流动性，需检查！`);
  } else if (maxWrittenTvl != null) {
    console.log(`  ✅ 本轮写入池 tvl 无 >= ${TVL_SANITY_MAX} 天文数`);
  }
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

module.exports = { main, feeRate };
