#!/usr/bin/env node
// =====================================================================
// filter_layer1_structure.js — 层1 结构过滤「第一刀」
//
// 定位：P2-B 层1 第一刀。只砍「确定没戏」的池，疑似的一律不砍。
//       只 UPDATE status/drop_reason，绝不物理删除行（可回滚）。
//       不做假量判断（假量留给第二刀，需 Gecko 精细数据）。
//
// 规则（起步阈值，来自 13-全量初筛方案 §3.2，优先级从上到下）：
//   1. tvl_usd  < 50000               → 剔除  drop_reason='tvl_dust'
//   2. volume_usd < 1000              → 剔除  drop_reason='volume_zero'
//   3. 双稳定币（token0/token1 都在逐链白名单，lower 比对）→ 剔除 'dual_stable'
//   4. 池龄 < 7 天（(now-created_at_timestamp)/86400 < 7）→ 观察 'pool_too_young'
//   5. 其余                            → 保留  drop_reason=NULL
//
// 双方案边界：created_at_timestamp 若大量为 NULL/0 → 方案2（不按池龄砍，
//   单独标 created_at_null）。本任务实测 null=0 / 0=0，走方案1。
//
// 备份：先做全量 status/drop_reason 快照到 pool_universe_l1_before 表
//       （带 snapshot_ts），并导出 CSV。
//
// 用法：node scripts/filter_layer1_structure.js [--dry-run]
//   --dry-run  只打印将执行的规则与预期，不写库。
// =====================================================================
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, '..', 'data', 'research.db');
const DRY = process.argv.includes('--dry-run');

// ─── 稳定币白名单（地址小写，逐链） ───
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

const NOW = Math.floor(Date.now() / 1000);
const TVL_DUST = 50000;
const VOL_ZERO = 1000;
const YOUNG_DAYS = 7;
const YOUNG_SECONDS = YOUNG_DAYS * 86400;

const sqlList = (arr) => arr.map((a) => `'${a}'`).join(',');
const dualCond = (chain, list) =>
  `(LOWER(COALESCE(token0,'')) IN (${sqlList(list)}) AND LOWER(COALESCE(token1,'')) IN (${sqlList(list)}))`;

// 双稳定币判定：token0 且 token1 都在「本链」白名单
const dualStableCond = `( (chain='bsc' AND ${dualCond('bsc', STABLE.bsc)}) OR (chain='eth' AND ${dualCond('eth', STABLE.eth)}) )`;

const updateSQL = `
UPDATE pool_universe SET
  status = CASE
    WHEN tvl_usd < ${TVL_DUST} THEN '剔除'
    WHEN volume_usd < ${VOL_ZERO} THEN '剔除'
    WHEN ${dualStableCond} THEN '剔除'
    WHEN (${NOW} - created_at_timestamp) < ${YOUNG_SECONDS} THEN '观察'
    ELSE '保留'
  END,
  drop_reason = CASE
    WHEN tvl_usd < ${TVL_DUST} THEN 'tvl_dust'
    WHEN volume_usd < ${VOL_ZERO} THEN 'volume_zero'
    WHEN ${dualStableCond} THEN 'dual_stable'
    WHEN (${NOW} - created_at_timestamp) < ${YOUNG_SECONDS} THEN 'pool_too_young'
    ELSE NULL
  END
`;

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

const total = db.prepare('SELECT COUNT(*) c FROM pool_universe').get().c;
console.log(`# 层1 结构过滤 — now=${NOW} (${new Date(NOW * 1000).toISOString()})`);
console.log(`总池数: ${total}`);
console.log('');
console.log('规则预览:');
console.log(`  1. tvl_usd < ${TVL_DUST} → 剔除/tvl_dust`);
console.log(`  2. volume_usd < ${VOL_ZERO} → 剔除/volume_zero`);
console.log(`  3. 双稳定币（逐链白名单 lower 比对）→ 剔除/dual_stable`);
console.log(`  4. 池龄 < ${YOUNG_DAYS} 天 → 观察/pool_too_young`);
console.log(`  5. 其余 → 保留`);
console.log('');

if (DRY) {
  console.log('[dry-run] 不写库，只统计当前分布。');
  // 用只读模拟：直接把最终分类算出来（不改行）
  const sim = db.prepare(`
    SELECT status AS s, drop_reason AS d, COUNT(*) c FROM (
      SELECT
        CASE
          WHEN tvl_usd < ${TVL_DUST} THEN '剔除'
          WHEN volume_usd < ${VOL_ZERO} THEN '剔除'
          WHEN ${dualStableCond} THEN '剔除'
          WHEN (${NOW} - created_at_timestamp) < ${YOUNG_SECONDS} THEN '观察'
          ELSE '保留'
        END AS status,
        CASE
          WHEN tvl_usd < ${TVL_DUST} THEN 'tvl_dust'
          WHEN volume_usd < ${VOL_ZERO} THEN 'volume_zero'
          WHEN ${dualStableCond} THEN 'dual_stable'
          WHEN (${NOW} - created_at_timestamp) < ${YOUNG_SECONDS} THEN 'pool_too_young'
          ELSE NULL
        END AS drop_reason
      FROM pool_universe
    ) GROUP BY status, drop_reason ORDER BY c DESC
  `).all();
  for (const r of sim) console.log(`  status=${r.s} | drop_reason=${r.d || '(空)'} | ${r.c}`);
  db.close();
  process.exit(0);
}

// ─── 备份：快照 status/drop_reason → pool_universe_l1_before ───
const BACKUP_TABLE = 'pool_universe_l1_before';
const snapshotTs = NOW;
console.log(`[备份] 快照当前 status/drop_reason → 表 ${BACKUP_TABLE}`);
db.exec(`DROP TABLE IF EXISTS ${BACKUP_TABLE}`);
db.exec(`
  CREATE TABLE ${BACKUP_TABLE} (
    chain TEXT NOT NULL,
    canonical_address TEXT NOT NULL,
    status TEXT,
    drop_reason TEXT,
    snapshot_ts INTEGER NOT NULL,
    PRIMARY KEY (chain, canonical_address)
  )
`);
const ins = db.prepare(`INSERT INTO ${BACKUP_TABLE} (chain, canonical_address, status, drop_reason, snapshot_ts) VALUES (?,?,?,?,?)`);
const snapRows = db.prepare(`SELECT chain, canonical_address, status, drop_reason FROM pool_universe`).all();
const insTx = db.transaction((rows) => { for (const r of rows) ins.run(r.chain, r.canonical_address, r.status, r.drop_reason, snapshotTs); });
insTx(snapRows);
const bkCount = db.prepare(`SELECT COUNT(*) c FROM ${BACKUP_TABLE}`).get().c;
console.log(`[备份] 已写入 ${bkCount} 行（应与总池数一致）`);

// 导出 CSV
const csvPath = path.join(__dirname, '..', 'data', `pool_universe_l1_before_${snapshotTs}.csv`);
const csvLines = ['chain,canonical_address,status,drop_reason,snapshot_ts'];
for (const r of snapRows) {
  const esc = (v) => { if (v == null) return ''; const s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  csvLines.push([esc(r.chain), esc(r.canonical_address), esc(r.status), esc(r.drop_reason), snapshotTs].join(','));
}
fs.writeFileSync(csvPath, csvLines.join('\n') + '\n');
console.log(`[备份] CSV 已导出: ${csvPath}`);

// ─── 执行标记 ───
console.log('');
console.log('[执行] UPDATE status/drop_reason ...');
const info = db.prepare(updateSQL).run();
console.log(`[执行] 受影响行数: ${info.changes}`);

// ─── 结果统计 ───
console.log('');
console.log('## 结果统计（按 drop_reason）');
const byReason = db.prepare(`SELECT drop_reason AS d, status AS s, COUNT(*) c FROM pool_universe GROUP BY drop_reason, status ORDER BY c DESC`).all();
let retained = 0, dropped = 0, observed = 0;
for (const r of byReason) {
  const label = r.d || '(空)';
  console.log(`  status=${r.s} | drop_reason=${label} | ${r.c}`);
  if (r.s === '保留') retained += r.c;
  else if (r.s === '剔除') dropped += r.c;
  else if (r.s === '观察') observed += r.c;
}
console.log('');
console.log(`## 三分类汇总`);
console.log(`  保留(候选): ${retained}`);
console.log(`  剔除:       ${dropped}`);
console.log(`  观察(池龄<7天): ${observed}`);
console.log(`  合计:       ${retained + dropped + observed} (应=486394，${retained + dropped + observed === 486394 ? '✅ 对得上' : '❌ 对不上！'})`);
console.log('');

console.log('## chain × protocol 分组（保留/剔除/观察）');
const grp = db.prepare(`
  SELECT chain, protocol,
    SUM(CASE WHEN status='保留' THEN 1 ELSE 0 END) AS kept,
    SUM(CASE WHEN status='剔除' THEN 1 ELSE 0 END) AS dropped,
    SUM(CASE WHEN status='观察' THEN 1 ELSE 0 END) AS observed,
    COUNT(*) AS cnt
  FROM pool_universe GROUP BY chain, protocol ORDER BY chain, protocol
`).all();
for (const g of grp) {
  console.log(`  ${g.chain} | ${g.protocol} | 总${g.cnt} | 保留${g.kept} | 剔除${g.dropped} | 观察${g.observed}`);
}
console.log('');

console.log('## 剔除明细 × chain × protocol（每类 drop_reason）');
const grpReason = db.prepare(`
  SELECT chain, protocol, drop_reason, COUNT(*) c
  FROM pool_universe WHERE status='剔除'
  GROUP BY chain, protocol, drop_reason ORDER BY chain, protocol, drop_reason
`).all();
for (const g of grpReason) {
  console.log(`  ${g.chain} | ${g.protocol} | ${g.drop_reason} | ${g.c}`);
}
console.log('');

// 校验：不物理删行
const afterTotal = db.prepare('SELECT COUNT(*) c FROM pool_universe').get().c;
console.log(`[校验] 行数保持: ${afterTotal} (应=486394，${afterTotal === 486394 ? '✅ 未物理删行' : '❌ 行数变了！'})`);

// 双稳定币复核：用白名单在 JS 侧重算一遍，与 SQL 结果对照
const dualCountJs = (() => {
  let n = 0;
  const setB = new Set(STABLE.bsc), setE = new Set(STABLE.eth);
  for (const r of db.prepare(`SELECT chain, token0, token1 FROM pool_universe WHERE status='剔除' AND drop_reason='dual_stable'`).all()) {
    const w = r.chain === 'bsc' ? setB : r.chain === 'eth' ? setE : null;
    if (w && w.has((r.token0 || '').toLowerCase()) && w.has((r.token1 || '').toLowerCase())) n++;
  }
  return n;
})();
const dualSql = db.prepare(`SELECT COUNT(*) c FROM pool_universe WHERE status='剔除' AND drop_reason='dual_stable'`).get().c;
console.log(`[复核] dual_stable 行数 SQL=${dualSql} vs JS白名单复核=${dualCountJs} (${dualSql === dualCountJs ? '✅ 一致' : '⚠️ 不一致'})`);

db.close();
console.log('');
console.log(`完成。备份表: ${BACKUP_TABLE} (snapshot_ts=${snapshotTs}) | CSV: ${csvPath}`);
