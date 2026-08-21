#!/usr/bin/env node
// =====================================================================
// rejudge_layer1_boundary.js — P2-B 边界补救收口：重新判定（仅 STEP3）
//
// fix_layer1_boundary.js 的 STEP1（清13垃圾币）、STEP2（补查脏池锁仓价）已完成，
// STEP3「重新判定」因 SQL 别名 bug 崩溃。本脚本只做 STEP3 收口：
//   1) 重建 _boundary_rejudge 临时表（圈定本轮脏池范围）
//   2) dry-run 预览分类
//   3) 写库重新判定（status / drop_reason），不物理删行
//
// 阈值/白名单与 fix_layer1_boundary.js 完全一致。
// =====================================================================

const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const TVL_DUST = 50000;
const VOL_ZERO = 1000;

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

const sqlList = (arr) => arr.map((a) => `'${a.toLowerCase()}'`).join(',');
// 与 fix_layer1_boundary.js 一致：这里用 p 别名（UPDATE 已改为 AS p）
const dualStableCond = `( (p.chain='bsc' AND LOWER(COALESCE(p.token0,'')) IN (${sqlList(STABLE.bsc)}) AND LOWER(COALESCE(p.token1,'')) IN (${sqlList(STABLE.bsc)})) OR (p.chain='eth' AND LOWER(COALESCE(p.token0,'')) IN (${sqlList(STABLE.eth)}) AND LOWER(COALESCE(p.token1,'')) IN (${sqlList(STABLE.eth)})) )`;

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  // ── 重建 _boundary_rejudge 范围 ──
  // 本轮脏池 = STEP0 目标 (tvl<0) ∪ (tvl=0 AND volume>0)，共 4474：
  //   A) 本轮补查并备份的脏池：负值(4468) + 零值有量(4) = 4472
  //      负值池全部在 pool_universe_usd_backup_bad 中留有原负值；
  //      零值有量池在备份表中 tvl_usd=0 且 volume_usd>0（全表仅 4 行，均为本轮）。
  //   B) 已打标跳过补查的脏池(2)：当前 tvl=0 且 volume>0 且已存在于 pool_usd_price_source。
  db.exec(`DROP TABLE IF EXISTS _boundary_rejudge`);
  db.exec(`CREATE TEMP TABLE _boundary_rejudge (chain TEXT, canonical_address TEXT, PRIMARY KEY (chain, canonical_address))`);

  const insA = db.prepare(`
    INSERT OR IGNORE INTO _boundary_rejudge (chain, canonical_address)
    SELECT chain, canonical_address FROM pool_universe_usd_backup_bad
    WHERE tvl_usd < 0 OR (tvl_usd = 0 AND volume_usd > 0)
  `);
  const a = insA.run();

  const insB = db.prepare(`
    INSERT OR IGNORE INTO _boundary_rejudge (chain, canonical_address)
    SELECT p.chain, p.canonical_address
    FROM pool_universe p
    JOIN pool_usd_price_source s ON p.chain = s.chain AND p.canonical_address = s.canonical_address
    WHERE p.tvl_usd = 0 AND p.volume_usd > 0
  `);
  const b = insB.run();

  const scopeTotal = db.prepare('SELECT COUNT(*) c FROM _boundary_rejudge').get().c;
  console.log('='.repeat(72));
  console.log('🔧 重新判定（STEP3 收口）');
  console.log(`  DB=${DB_PATH}`);
  console.log(`  A(本轮备份脏池: 负值+零值有量): ${a.changes}`);
  console.log(`  B(已打标跳过补查的零值有量脏池): ${b.changes}`);
  console.log(`  圈定范围合计: ${scopeTotal} (预期 4474)`);
  console.log(`  模式: ${dryRun ? 'DRY-RUN(不写库)' : 'WRITE'}`);
  console.log('='.repeat(72));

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

  // 预览（dry-run）
  const preview = db.prepare(`
    SELECT
      SUM(CASE WHEN tvl_usd < ${TVL_DUST} THEN 1 ELSE 0 END) AS tvl_dust,
      SUM(CASE WHEN tvl_usd >= ${TVL_DUST} AND volume_usd < ${VOL_ZERO} THEN 1 ELSE 0 END) AS vol_zero,
      SUM(CASE WHEN tvl_usd >= ${TVL_DUST} AND volume_usd >= ${VOL_ZERO} AND ${dualStableCond} THEN 1 ELSE 0 END) AS dual_stable,
      SUM(CASE WHEN tvl_usd >= ${TVL_DUST} AND volume_usd >= ${VOL_ZERO} AND NOT ${dualStableCond} THEN 1 ELSE 0 END) AS recovered
    FROM pool_universe p
    WHERE EXISTS (SELECT 1 FROM _boundary_rejudge t WHERE t.chain = p.chain AND t.canonical_address = p.canonical_address)
  `).get();

  console.log(`  预期 → 捞回(保留): ${preview.recovered} | tvl_dust: ${preview.tvl_dust} | volume_zero: ${preview.vol_zero} | dual_stable: ${preview.dual_stable}`);
  console.log(`  预期合计: ${preview.recovered + preview.tvl_dust + preview.vol_zero + preview.dual_stable}`);

  if (dryRun) {
    console.log('  [dry-run] 未写库');
  } else {
    const info = db.prepare(rejudgeSql).run();
    console.log(`  ✅ 重新判定完成，受影响 ${info.changes} 行`);

    const recoveredNow = db.prepare(`
      SELECT COUNT(*) c FROM pool_universe p
      WHERE p.status='保留' AND EXISTS (
        SELECT 1 FROM _boundary_rejudge t WHERE t.chain=p.chain AND t.canonical_address=p.canonical_address
      )
    `).get().c;
    console.log(`  🎯 捞回真池(status=保留): ${recoveredNow} 个`);
  }

  // ── 最终汇总 ──
  console.log('\n' + '-'.repeat(72));
  console.log('📋 最终汇总');

  // 圈定范围内的 drop_reason 明细（写库后）
  if (!dryRun) {
    const byReason = db.prepare(`
      SELECT COALESCE(drop_reason, '(保留/无reason)') AS reason, COUNT(*) c
      FROM pool_universe p
      WHERE EXISTS (SELECT 1 FROM _boundary_rejudge t WHERE t.chain=p.chain AND t.canonical_address=p.canonical_address)
      GROUP BY drop_reason
    `).all();
    console.log('  圈定范围内 drop_reason 明细:');
    for (const r of byReason) console.log(`    ${r.reason}: ${r.c}`);
  }

  const finalStat = db.prepare(`SELECT status, COUNT(*) c FROM pool_universe GROUP BY status`).all();
  console.log('  最终三分类:');
  let total = 0;
  for (const s of finalStat) { console.log(`    ${s.status}: ${s.c}`); total += s.c; }
  console.log(`    合计: ${total} (应=486394)`);

  const afterTotal = db.prepare('SELECT COUNT(*) c FROM pool_universe').get().c;
  console.log(`  [校验] pool_universe 行数: ${afterTotal} (${afterTotal === 486394 ? '✅ 未物理删行' : '❌ 行数变了'})`);

  const junkLeft = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd >= 1e12 AND status='保留'`).get().c;
  console.log(`  [校验] tvl>=1e12 且保留 残留: ${junkLeft} (${junkLeft === 0 ? '✅ 已清零' : '❌ 仍有残留'})`);

  const negLeft = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE tvl_usd < 0`).get().c;
  console.log(`  [校验] tvl<0 残留: ${negLeft} (${negLeft === 0 ? '✅ 已清零' : '❌ 仍有负值'})`);

  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
}

main();
