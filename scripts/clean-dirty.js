#!/usr/bin/env node
// =====================================================================
// clean-dirty.js — 主数据「清脏」脚本（方案 A · CEO 已确认）
//
// 策略：置 NULL 坏的价格列，保住 volume/fees/tvl/tx_count，绝不删行。
// 3 类脏值（探索范围清单 §4.1）：
//   ① close_overflow     全 6 价格列 abs>=1e30 → 逐列置 NULL
//                        （open/high/low/close/token0_price/token1_price）
//                        影响 pool_daily 10,808 + pool_hourly 20,000 行
//   ② close=0 且 volume>0（真坏）→ close/open/low 置 NULL，保留 volume/fees/high
//                        仅 pool_daily 4,995 行（hourly 无此脏值）
//   ③ negative_liquidity  pool_universe CAST(liquidity AS REAL)<0 → 置 NULL（4 行）
//
// 顺序铁律：先清①全价格列，再清②close（②b 与① 有 324 行 high 溢出重叠，
//           ①先把 high 置 NULL，②再把 close/open/low 置 NULL，互不重复/遗漏）。
//
// dq_flag 留痕（contentCols 不含 dq_flag，不影响 checksum）：
//   ① → 'close_overflow_cleaned'
//   ② → 'close_zero_with_volume_cleaned'
//   ③ → pool_universe 无 dq_flag 列，跳过留痕（仅记日志）
//
// 铁律：
//   - 绝不删行、绝不改 volume_usd/fees_usd/tvl_usd/tx_count。
//   - 只改 pool_daily / pool_hourly / pool_universe 三表。
//   - 事务包裹全部 UPDATE；任何一步异常 → ROLLBACK（无半截失败）。
//   - 幂等：重跑时各 UPDATE 命中 0 行（脏值已 NULL 化），安全。
//
// 前置：必须先有清脏前备份（backups/research_preclean_*.db），否则拒绝执行。
//
// 用法：node scripts/clean-dirty.js
// =====================================================================

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const RESEARCH_DB = path.join(DATA_DIR, 'research.db');
const BACKUP_DIR = path.join(__dirname, '..', 'backups');

const THRESHOLD = 1e30;

// ─── 安全前置：清脏前必须已存在备份文件 ───
function assertBackupExists() {
  if (!fs.existsSync(BACKUP_DIR)) {
    console.error('❌ 拒绝执行：backups/ 目录不存在，未发现清脏前备份。请先跑备份（sqlite3 .backup）。');
    process.exit(1);
  }
  const backups = fs.readdirSync(BACKUP_DIR).filter((f) => /^research_preclean_.*\.db$/.test(f));
  if (backups.length === 0) {
    console.error('❌ 拒绝执行：未找到 research_preclean_*.db 备份文件。清脏前必须先备份。');
    process.exit(1);
  }
  console.log(`✅ 备份已确认：${backups.join(', ')}`);
}

// ① close_overflow 的单表 UPDATE（全 6 价格列 CASE 置 NULL + dq_flag 留痕，一次全扫描）
function overflowUpdate(table) {
  return `
    UPDATE ${table}
    SET
      open         = CASE WHEN abs(open)         >= ${THRESHOLD} THEN NULL ELSE open         END,
      high         = CASE WHEN abs(high)         >= ${THRESHOLD} THEN NULL ELSE high         END,
      low          = CASE WHEN abs(low)          >= ${THRESHOLD} THEN NULL ELSE low          END,
      close        = CASE WHEN abs(close)        >= ${THRESHOLD} THEN NULL ELSE close        END,
      token0_price = CASE WHEN abs(token0_price) >= ${THRESHOLD} THEN NULL ELSE token0_price END,
      token1_price = CASE WHEN abs(token1_price) >= ${THRESHOLD} THEN NULL ELSE token1_price END,
      dq_flag      = CASE WHEN dq_flag IS NULL OR dq_flag = ''
                          THEN 'close_overflow_cleaned'
                          ELSE dq_flag || ',close_overflow_cleaned' END
    WHERE abs(open) >= ${THRESHOLD} OR abs(high) >= ${THRESHOLD} OR abs(low) >= ${THRESHOLD}
       OR abs(close) >= ${THRESHOLD} OR abs(token0_price) >= ${THRESHOLD}
       OR abs(token1_price) >= ${THRESHOLD};
  `;
}

function main() {
  assertBackupExists();

  const db = new Database(RESEARCH_DB);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  const t0 = Date.now();
  console.log(`=== clean-dirty 清脏开始 ${new Date().toISOString()} ===`);
  console.log(`db = ${RESEARCH_DB}`);
  console.log(`阈值 = abs(列) >= ${THRESHOLD}\n`);

  let summary = [];

  try {
    db.exec('BEGIN IMMEDIATE;');

    // ─── ① close_overflow：pool_daily 全 6 价格列 ───
    {
      const st = db.prepare(overflowUpdate('pool_daily')).run();
      summary.push({ type: 'close_overflow', table: 'pool_daily', rows: st.changes });
      console.log(`[①] pool_daily close_overflow 置 NULL 价格列 → ${st.changes} 行`);
    }

    // ─── ① close_overflow：pool_hourly 全 6 价格列 ───
    {
      const st = db.prepare(overflowUpdate('pool_hourly')).run();
      summary.push({ type: 'close_overflow', table: 'pool_hourly', rows: st.changes });
      console.log(`[①] pool_hourly close_overflow 置 NULL 价格列 → ${st.changes} 行`);
    }

    // ─── ② close=0 且 volume>0（真坏）：仅 pool_daily ───
    {
      const st = db.prepare(`
        UPDATE pool_daily
        SET
          close   = NULL,
          open    = CASE WHEN open = 0 THEN NULL ELSE open END,
          low     = CASE WHEN low  = 0 THEN NULL ELSE low  END,
          dq_flag = CASE WHEN dq_flag IS NULL OR dq_flag = ''
                         THEN 'close_zero_with_volume_cleaned'
                         ELSE dq_flag || ',close_zero_with_volume_cleaned' END
        WHERE close = 0 AND volume_usd > 0;
      `).run();
      summary.push({ type: 'close_zero_with_volume', table: 'pool_daily', rows: st.changes });
      console.log(`[②] pool_daily close=0 且 volume>0 置 NULL close/open/low → ${st.changes} 行`);
    }

    // ─── ③ negative_liquidity：pool_universe（无 dq_flag 列，跳过留痕） ───
    {
      const st = db.prepare(`
        UPDATE pool_universe
        SET liquidity = NULL
        WHERE CAST(liquidity AS REAL) < 0;
      `).run();
      summary.push({ type: 'negative_liquidity', table: 'pool_universe', rows: st.changes });
      console.log(`[③] pool_universe liquidity<0 置 NULL → ${st.changes} 行（无 dq_flag 列，跳过留痕）`);
    }

    db.exec('COMMIT;');
    console.log('\n✅ 事务 COMMIT 成功');
  } catch (e) {
    console.error('\n❌ 清脏异常，执行 ROLLBACK（无半截失败）：');
    console.error(e);
    try { db.exec('ROLLBACK;'); } catch (_) {}
    db.close();
    process.exit(1);
  }

  // ─── 汇总 ───
  console.log('\n=== 清脏汇总（rows changed） ===');
  let total = 0;
  for (const s of summary) {
    console.log(`  ${s.type.padEnd(24)} ${s.table.padEnd(14)} → ${s.rows} 行`);
    total += s.rows;
  }
  console.log(`  ${'合计 UPDATE 命中'.padEnd(24)}                → ${total} 行`);

  console.log(`\n耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  db.close();
  console.log(`DONE ${new Date().toISOString()}`);
}

main();
