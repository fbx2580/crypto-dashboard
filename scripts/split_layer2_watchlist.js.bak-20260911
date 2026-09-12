#!/usr/bin/env node
// split_layer2_watchlist.js — 层2 落地：417 主候选 + 143 bsc-pan 观察名单，回写 pool_universe
// 只动层2 通过的 560 池，不碰其他。可重入（幂等：先校验数量再写库）。
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA, 'research.db');
const CAND = path.join(DATA, 'layer2_candidates.csv');

const FINAL = path.join(DATA, 'layer2_candidates_final.csv');
const WATCH = path.join(DATA, 'layer2_watchlist_txcount.csv');
const REASON = 'G3待补tx_count';

// ─── 读候选清单 ───
const lines = fs.readFileSync(CAND, 'utf8').split('\n').filter((l) => l.trim() !== '');
const header = lines[0];
const cols = header.split(',');
const dataRows = lines.slice(1).map((l) => {
  // 列内无逗号（协议/地址均无逗号），直接 split 即可；仍做保守处理
  const v = l.split(',');
  return { chain: v[0], protocol: v[1], address: v[2], raw: v };
});

const isBscPan = (r) => r.chain === 'bsc' && r.protocol === 'pancakeswap-v3';
const watch = dataRows.filter(isBscPan);
const final = dataRows.filter((r) => !isBscPan(r));

console.log(`读入候选总数: ${dataRows.length}`);
console.log(`bsc/pancakeswap-v3 观察名单: ${watch.length}`);
console.log(`其余主候选: ${final.length}`);
console.log(`合计: ${watch.length + final.length}`);

if (watch.length !== 143) { console.error(`✗ 观察名单数量=${watch.length}，预期 143`); process.exit(2); }
if (final.length !== 417) { console.error(`✗ 主候选数量=${final.length}，预期 417`); process.exit(2); }
if (watch.length + final.length !== 560) { console.error('✗ 合计 != 560'); process.exit(2); }

// ─── 落两份清单（不删原文件）───
// final：与原始候选同列
fs.writeFileSync(FINAL, header + '\n' + final.map((r) => r.raw.join(',')).join('\n') + '\n');
// watch：追加 reason 列
fs.writeFileSync(WATCH, header + ',reason\n' + watch.map((r) => r.raw.join(',') + ',' + REASON).join('\n') + '\n');
console.log(`✓ 已写 ${FINAL}`);
console.log(`✓ 已写 ${WATCH}`);

// ─── 回写 pool_universe（事务，只动这 560 池）───
const db = new Database(DB_PATH);
const updFinal = db.prepare('UPDATE pool_universe SET stage = ? WHERE chain = ? AND canonical_address = ?');
const updWatch = db.prepare('UPDATE pool_universe SET stage = ?, drop_reason = ? WHERE chain = ? AND canonical_address = ?');

const tx = db.transaction(() => {
  let nFinal = 0, nWatch = 0;
  for (const r of final) {
    const res = updFinal.run(2, r.chain, r.address);
    nFinal += res.changes;
  }
  for (const r of watch) {
    const res = updWatch.run('2-watch', REASON, r.chain, r.address);
    nWatch += res.changes;
  }
  return { nFinal, nWatch };
});
const { nFinal, nWatch } = tx();

console.log(`✓ pool_universe 更新：主候选 stage=2 → ${nFinal} 行`);
console.log(`✓ pool_universe 更新：观察名单 stage=2-watch → ${nWatch} 行`);

// ─── 校验：这 560 池的 stage 现状 ───
const chk = db.prepare('SELECT stage, COUNT(*) c FROM pool_universe WHERE stage IN (2, \'2-watch\') GROUP BY stage ORDER BY stage').all();
console.log('校验 pool_universe stage 分布:', JSON.stringify(chk));

db.close();
console.log('完成。');
