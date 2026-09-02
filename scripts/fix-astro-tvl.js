#!/usr/bin/env node
// =====================================================================
// fix-astro-tvl.js — 天文 TVL 脏值清洗（P3 返工清单第 11 项 · 数据层源头修复）
//
// 背景：P3 第 6 关发现 22 个「假 TVL」BSC 池，tvl_latest 是 2.48e13~2.57e17
//       美元的天文脏值（物理不可能，单池 TVL 超全网总市值），根因在摄入层——
//       The Graph 子图（PancakeSwap-V3 BSC 为主 + 少量 ETH）的 token 美元价被污染，
//       派生出的 tvlUSD 被原样落库（pull_candidate_daily.js / hourly.js 的
//       sanitizeTvlUsd 过去只拦负值、不拦天文值）。
//
// 本脚本做一次存量清洗（一次性，幂等）：
//   把 pool_daily 与 pool_hourly 里 tvl_usd >= 1e10 的天文值置 NULL（诚实标记缺失），
//   不置 0、不插值、不删行、不动 volume/fees/OHLC/其它字段、不碰其它表。
//   与 fix-v4-negative-tvl.js 同一套路：先导出快照 JSON → 置 NULL → dq_check_result 打标 → 验证。
//
// 幂等：只 UPDATE tvl_usd>=1e10 的行，重跑自然命中 0 行；dq_check_result 用固定 dq_run_id。
//
// 用法：
//   node scripts/fix-astro-tvl.js            # 实际执行
//   node scripts/fix-astro-tvl.js --dry-run  # 只统计不写库
// =====================================================================

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'research.db');
const SNAPSHOT_PATH = path.join(DATA_DIR, `astro_tvl_snapshot_v2_${Date.now()}.json`);

const TVL_SANITY_MAX = 1e10;          // 单池 TVL 合理性上限：$10B（超此必假）
const DQ_RUN_ID = 'astro-tvl-cleanup-v2'; // 固定标记，幂等打标

function parseArgs() {
  const args = process.argv.slice(2);
  return { dryRun: args.includes('--dry-run'), help: args.includes('--help') || args.includes('-h') };
}

function main(opts) {
  if (opts.help) {
    console.log(`
用法: node scripts/fix-astro-tvl.js [--dry-run]

  清洗 pool_daily / pool_hourly 中 tvl_usd >= 1e10 的天文脏值 → NULL。
  --dry-run  只统计不写库、不生成快照
`);
    return;
  }

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  const countSql = (table) => `
    SELECT COUNT(*) AS rows_count, COUNT(DISTINCT canonical_address) AS pools_count
    FROM ${table} WHERE tvl_usd >= ${TVL_SANITY_MAX}
  `;
  const daily = db.prepare(countSql('pool_daily')).get();
  const hourly = db.prepare(countSql('pool_hourly')).get();
  const totalRows = daily.rows_count + hourly.rows_count;
  const totalPools = new Set();
  db.prepare(`SELECT DISTINCT canonical_address FROM pool_daily WHERE tvl_usd >= ${TVL_SANITY_MAX}`).all()
    .forEach((r) => totalPools.add(r.canonical_address));
  db.prepare(`SELECT DISTINCT canonical_address FROM pool_hourly WHERE tvl_usd >= ${TVL_SANITY_MAX}`).all()
    .forEach((r) => totalPools.add(r.canonical_address));

  console.log('='.repeat(72));
  console.log('🧹 天文 TVL 脏值清洗 → research.db.pool_daily + pool_hourly');
  console.log('='.repeat(72));
  console.log(`  阈值: tvl_usd >= ${TVL_SANITY_MAX}（$10B，超此必假）`);
  console.log(`  pool_daily:  ${daily.rows_count} 行 / ${daily.pools_count} 池`);
  console.log(`  pool_hourly: ${hourly.rows_count} 行 / ${hourly.pools_count} 池`);
  console.log(`  合计: ${totalRows} 行 / ${totalPools.size} 池（去重并集）`);
  console.log(`  动作: tvl_usd >= 1e10 → NULL（不置0、不插值、不删行、不动其它字段）`);

  if (opts.dryRun) {
    console.log(`\n[dry-run] 未写库、未生成快照。`);
    db.close();
    return;
  }

  if (totalRows === 0) {
    console.log('\n✅ 当前无天文 TVL（已清洗过或本就无），无需更新。');
  } else {
    // 1) 安全快照：导出将被置 NULL 的行（审计用，写入 data/ JSON，不动 DB 其它表）
    const snapDaily = db.prepare(`
      SELECT 'pool_daily' AS src, chain, protocol, canonical_address, date, tvl_usd, volume_usd, fees_usd, ingested_at
      FROM pool_daily WHERE tvl_usd >= ${TVL_SANITY_MAX}
    `).all();
    const snapHourly = db.prepare(`
      SELECT 'pool_hourly' AS src, chain, protocol, canonical_address, hour, tvl_usd, volume_usd, fees_usd, ingested_at
      FROM pool_hourly WHERE tvl_usd >= ${TVL_SANITY_MAX}
    `).all();
    const snap = snapDaily.concat(snapHourly);
    fs.writeFileSync(
      SNAPSHOT_PATH,
      JSON.stringify({ generated_at: Math.floor(Date.now() / 1000), threshold: TVL_SANITY_MAX, count: snap.length, rows: snap }, null, 2)
    );
    console.log(`  💾 已导出置 NULL 前快照: ${SNAPSHOT_PATH}（${snap.length} 行）`);

    // 2) 置 NULL（事务，两表一起）
    const updDaily = db.prepare(`UPDATE pool_daily SET tvl_usd = NULL WHERE tvl_usd >= ${TVL_SANITY_MAX}`);
    const updHourly = db.prepare(`UPDATE pool_hourly SET tvl_usd = NULL WHERE tvl_usd >= ${TVL_SANITY_MAX}`);
    const tx = db.transaction(() => {
      const d = updDaily.run().changes;
      const h = updHourly.run().changes;
      return { d, h };
    });
    const changed = tx();
    console.log(`  ✅ 已置 NULL: pool_daily ${changed.d} 行 + pool_hourly ${changed.h} 行 = ${changed.d + changed.h} 行`);
  }

  // 3) 打标：dq_check_result（固定 dq_run_id，幂等 UPDATE/INSERT）
  const now = Math.floor(Date.now() / 1000);
  const metric = totalRows;
  const notes = `天文tvl清洗v2：tvl_usd>=1e10 置 NULL；daily=${daily.rows_count}行/${daily.pools_count}池 + hourly=${hourly.rows_count}行/${hourly.pools_count}池（并集 ${totalPools.size} 池，阈值收紧至 $100亿，P3 返工第11项收尾）`;
  const existing = db.prepare(`SELECT dq_id FROM dq_check_result WHERE dq_run_id = ?`).get(DQ_RUN_ID);

  if (existing) {
    db.prepare(`
      UPDATE dq_check_result SET metric_value=@metric_value, checked_at=@checked_at, notes=@notes, status='done'
      WHERE dq_run_id=@dq_run_id
    `).run({ dq_run_id: DQ_RUN_ID, metric_value: metric, checked_at: now, notes });
  } else {
    db.prepare(`
      INSERT INTO dq_check_result (dq_run_id, check_type, table_name, field_name, metric_name, metric_value, status, checked_at, notes)
      VALUES (@dq_run_id, @check_type, @table_name, @field_name, @metric_name, @metric_value, @status, @checked_at, @notes)
    `).run({
      dq_run_id: DQ_RUN_ID, check_type: 'astronomical_tvl_cleanup', table_name: 'pool_daily,pool_hourly',
      field_name: 'tvl_usd', metric_name: 'nulled_rows', metric_value: metric, status: 'done', checked_at: now, notes,
    });
  }
  console.log(`  📝 已写入 dq_check_result 打标（dq_run_id=${DQ_RUN_ID}，metric_value=${metric}）`);

  // 4) 验证
  const afterDaily = db.prepare(`SELECT COUNT(*) c FROM pool_daily WHERE tvl_usd >= ${TVL_SANITY_MAX}`).get().c;
  const afterHourly = db.prepare(`SELECT COUNT(*) c FROM pool_hourly WHERE tvl_usd >= ${TVL_SANITY_MAX}`).get().c;
  console.log('\n' + '-'.repeat(72));
  console.log('🏁 验证结果');
  console.log(`  pool_daily 天文 TVL 剩余 = ${afterDaily}（期望 0）${afterDaily === 0 ? ' ✅' : ' ❌'}`);
  console.log(`  pool_hourly 天文 TVL 剩余 = ${afterHourly}（期望 0）${afterHourly === 0 ? ' ✅' : ' ❌'}`);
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

module.exports = { TVL_SANITY_MAX, DQ_RUN_ID };
