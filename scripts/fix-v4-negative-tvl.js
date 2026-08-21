#!/usr/bin/env node
// =====================================================================
// fix-v4-negative-tvl.js — 63 池（ETH UniV4）负 TVL 置 NULL + 打标
//
// 背景：v4 子图 poolDayDatas.tvlUSD 派生坏，pool_daily 里 eth/uniswap-v4
//       共 5334 行 tvl_usd < 0（63 池）。物理上 TVL 不可能为负，属坏数据。
//       本脚本把这些负值 tvl_usd 置 NULL（诚实标记缺失），不置 0、不插值、
//       不删行、不动 volume/fees/OHLC/其它字段、不碰其它表。
//
// 幂等：只 UPDATE tvl_usd<0 的行，重跑自然命中 0 行；dq_check_result 打标
//       用固定 dq_run_id，重跑 UPDATE 同一条记录，不产生重复。
//
// 用法：
//   node scripts/fix-v4-negative-tvl.js            # 实际执行
//   node scripts/fix-v4-negative-tvl.js --dry-run  # 只统计不写库
// =====================================================================

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'research.db');
const SNAPSHOT_PATH = path.join(DATA_DIR, 'v4_negative_tvl_snapshot.json');

const DQ_RUN_ID = 'v4-negative-tvl-cleanup'; // 固定标记，幂等打标

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    dryRun: args.includes('--dry-run'),
    help: args.includes('--help') || args.includes('-h'),
  };
}

function main(opts) {
  if (opts.help) {
    console.log(`
用法: node scripts/fix-v4-negative-tvl.js [--dry-run]

  --dry-run  只统计负值行数，不写库、不生成快照
`);
    return;
  }

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  const negSql = `
    SELECT COUNT(*) AS rows_count, COUNT(DISTINCT canonical_address) AS pools_count
    FROM pool_daily
    WHERE chain='eth' AND protocol='uniswap-v4' AND tvl_usd < 0
  `;
  const neg = db.prepare(negSql).get();

  console.log('='.repeat(72));
  console.log('🧹 ETH UniV4 负 TVL 清洗 → research.db.pool_daily');
  console.log('='.repeat(72));
  console.log(`  负值行数: ${neg.rows_count} | 涉及池数: ${neg.pools_count}`);
  console.log(`  动作: tvl_usd<0 → NULL（不置0、不插值、不删行、不动其它字段）`);

  if (opts.dryRun) {
    console.log(`\n[dry-run] 未写库、未生成快照。将置 NULL 的行数=${neg.rows_count}`);
    db.close();
    return;
  }

  if (neg.rows_count === 0) {
    console.log('\n✅ 当前无负值 TVL（已清洗过或本就无负值），无需更新。');
    // 仍确保打标记录存在（幂等），metric_value 记为 0
  } else {
    // 1) 安全快照：导出将被置 NULL 的行（仅审计用，写入 data/ 下的 JSON 文件，不动 DB 其它表）
    const snapRows = db.prepare(`
      SELECT chain, protocol, canonical_address, date, tvl_usd, volume_usd, fees_usd, ingested_at
      FROM pool_daily
      WHERE chain='eth' AND protocol='uniswap-v4' AND tvl_usd < 0
    `).all();
    fs.writeFileSync(
      SNAPSHOT_PATH,
      JSON.stringify({ generated_at: Math.floor(Date.now() / 1000), count: snapRows.length, rows: snapRows }, null, 2)
    );
    console.log(`  💾 已导出置 NULL 前快照: ${SNAPSHOT_PATH}（${snapRows.length} 行）`);

    // 2) 置 NULL（事务）
    const upd = db.prepare(`
      UPDATE pool_daily SET tvl_usd = NULL
      WHERE chain='eth' AND protocol='uniswap-v4' AND tvl_usd < 0
    `);
    const changed = upd.run().changes;
    console.log(`  ✅ 已置 NULL: ${changed} 行`);
  }

  // 3) 打标：dq_check_result（固定 dq_run_id，幂等 UPDATE/INSERT）
  const now = Math.floor(Date.now() / 1000);
  const cleaned = neg.rows_count; // 本次命中的负值数（清洗前口径）
  const existing = db.prepare(`SELECT dq_id FROM dq_check_result WHERE dq_run_id = ?`).get(DQ_RUN_ID);

  if (existing) {
    db.prepare(`
      UPDATE dq_check_result SET
        metric_value = @metric_value,
        checked_at = @checked_at,
        notes = @notes,
        status = 'done'
      WHERE dq_run_id = @dq_run_id
    `).run({
      dq_run_id: DQ_RUN_ID,
      metric_value: cleaned,
      checked_at: now,
      notes: `v4负tvl清洗：chain=eth,protocol=uniswap-v4,tvl_usd<0 置 NULL；本次命中 ${cleaned} 行（涉及 ${neg.pools_count} 池）`,
    });
  } else {
    db.prepare(`
      INSERT INTO dq_check_result (
        dq_run_id, check_type, table_name, field_name,
        metric_name, metric_value, status, checked_at, notes
      ) VALUES (
        @dq_run_id, @check_type, @table_name, @field_name,
        @metric_name, @metric_value, @status, @checked_at, @notes
      )
    `).run({
      dq_run_id: DQ_RUN_ID,
      check_type: 'negative_tvl_cleanup',
      table_name: 'pool_daily',
      field_name: 'tvl_usd',
      metric_name: 'nulled_rows',
      metric_value: cleaned,
      status: 'done',
      checked_at: now,
      notes: `v4负tvl清洗：chain=eth,protocol=uniswap-v4,tvl_usd<0 置 NULL；本次命中 ${cleaned} 行（涉及 ${neg.pools_count} 池）`,
    });
  }
  console.log(`  📝 已写入 dq_check_result 打标（dq_run_id=${DQ_RUN_ID}，metric_value=${cleaned}）`);

  // 4) 验证
  const after = db.prepare(`
    SELECT COUNT(*) AS c FROM pool_daily
    WHERE chain='eth' AND protocol='uniswap-v4' AND tvl_usd < 0
  `).get().c;
  const nullCount = db.prepare(`
    SELECT COUNT(*) AS c FROM pool_daily
    WHERE chain='eth' AND protocol='uniswap-v4' AND tvl_usd IS NULL
  `).get().c;

  console.log('\n' + '-'.repeat(72));
  console.log(`🏁 验证结果`);
  console.log(`  负值 TVL 剩余行数 = ${after}（期望 0）${after === 0 ? ' ✅' : ' ❌'}`);
  console.log(`  eth/uniswap-v4 tvl_usd IS NULL 行数 = ${nullCount}`);
  console.log('-'.repeat(72));

  db.close();
}

if (require.main === module) {
  try {
    main(parseArgs());
  } catch (e) {
    console.error('✗ 清洗异常:', e.message);
    process.exit(1);
  }
}

module.exports = { DQ_RUN_ID };
